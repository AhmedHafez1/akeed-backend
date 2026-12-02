import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { outboundWebhookEndpoints, outboundWebhookEvents } from '../schema';
import { OUTBOUND_WEBHOOK_LEASE_MS } from '../../../shared/outbound-webhooks/outbound-webhook-delivery.policy';

export type OutboundWebhookEndpointRow =
  typeof outboundWebhookEndpoints.$inferSelect;
export type OutboundWebhookEventRow = typeof outboundWebhookEvents.$inferSelect;

export interface SaveEndpointInput {
  orgId: string;
  url: string;
  enabled: boolean;
  events: string[];
}

export interface NewSecret {
  encrypted: string;
  last4: string;
}

/** The outcome of one attempt, as the processor settles it. */
export type SettleInput =
  | { state: 'delivered'; statusCode: number }
  | {
      state: 'pending';
      statusCode: number | null;
      errorCode: string;
      delayMs: number;
    }
  | {
      state: 'failed' | 'skipped';
      statusCode: number | null;
      errorCode: string;
    };

/**
 * Endpoint settings and the outbound event outbox. Every read and write a
 * merchant request can reach is scoped by `orgId`; the processor's claim is
 * the only cross-tenant read and returns rows it then handles by their own
 * `orgId`.
 */
@Injectable()
export class OutboundWebhooksRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findEndpoint(
    orgId: string,
  ): Promise<OutboundWebhookEndpointRow | null> {
    const [row] = await this.db
      .select()
      .from(outboundWebhookEndpoints)
      .where(eq(outboundWebhookEndpoints.orgId, orgId));
    return row ?? null;
  }

  /** Creates the endpoint with its first secret; null if one already exists. */
  async createEndpoint(
    input: SaveEndpointInput,
    secret: NewSecret,
  ): Promise<OutboundWebhookEndpointRow | null> {
    const [row] = await this.db
      .insert(outboundWebhookEndpoints)
      .values({
        orgId: input.orgId,
        url: input.url,
        enabled: input.enabled,
        events: input.events,
        signingSecretEncrypted: secret.encrypted,
        secretLast4: secret.last4,
      })
      .onConflictDoNothing({ target: outboundWebhookEndpoints.orgId })
      .returning();
    return row ?? null;
  }

  async updateEndpoint(
    input: SaveEndpointInput,
  ): Promise<OutboundWebhookEndpointRow | null> {
    const [row] = await this.db
      .update(outboundWebhookEndpoints)
      .set({
        url: input.url,
        enabled: input.enabled,
        events: input.events,
        updatedAt: sql`now()`,
      })
      .where(eq(outboundWebhookEndpoints.orgId, input.orgId))
      .returning();
    return row ?? null;
  }

  /**
   * Replaces the secret. The one being replaced stays valid for `graceMs`
   * so receivers that have not switched yet still verify.
   */
  async rotateSecret(
    orgId: string,
    secret: NewSecret,
    graceMs: number,
  ): Promise<OutboundWebhookEndpointRow | null> {
    const [row] = await this.db
      .update(outboundWebhookEndpoints)
      .set({
        previousSecretEncrypted: sql`${outboundWebhookEndpoints.signingSecretEncrypted}`,
        previousSecretExpiresAt: sql`now() + make_interval(secs => ${graceMs / 1000})`,
        signingSecretEncrypted: secret.encrypted,
        secretLast4: secret.last4,
        secretRotatedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(outboundWebhookEndpoints.orgId, orgId))
      .returning();
    return row ?? null;
  }

  /** Removes the endpoint; its events go with it (cascade). */
  async deleteEndpoint(orgId: string): Promise<boolean> {
    const rows = await this.db
      .delete(outboundWebhookEndpoints)
      .where(eq(outboundWebhookEndpoints.orgId, orgId))
      .returning({ id: outboundWebhookEndpoints.id });
    return rows.length > 0;
  }

  async listRecentEvents(
    orgId: string,
    limit: number,
  ): Promise<OutboundWebhookEventRow[]> {
    return this.db
      .select()
      .from(outboundWebhookEvents)
      .where(eq(outboundWebhookEvents.orgId, orgId))
      .orderBy(desc(outboundWebhookEvents.createdAt))
      .limit(limit);
  }

  /** A test event, recorded already claimed so the sweep never sends it. */
  async insertTestEvent(input: {
    id: string;
    orgId: string;
    endpointId: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    await this.db.insert(outboundWebhookEvents).values({
      id: input.id,
      orgId: input.orgId,
      endpointId: input.endpointId,
      type: 'webhook.test',
      payload: input.payload,
      state: 'delivering',
      attempts: 1,
      nextAttemptAt: null,
      leaseUntil: sql`now() + make_interval(secs => ${OUTBOUND_WEBHOOK_LEASE_MS / 1000})`,
      lastAttemptAt: sql`now()`,
    });
  }

  /**
   * Claims due events for delivery. `SKIP LOCKED` keeps two workers off the
   * same row, the lease frees a row whose worker died, and the attempt is
   * counted at the claim so a crash mid-send still uses one up.
   */
  async claimDue(limit: number): Promise<OutboundWebhookEventRow[]> {
    const leaseSeconds = OUTBOUND_WEBHOOK_LEASE_MS / 1000;
    const rows = await this.db.execute<{ id: string }>(sql`
      UPDATE outbound_webhook_events AS e
      SET state = 'delivering',
          lease_until = now() + make_interval(secs => ${leaseSeconds}),
          attempts = e.attempts + 1,
          last_attempt_at = now()
      WHERE e.id IN (
        SELECT id FROM outbound_webhook_events
        WHERE (state = 'pending' AND next_attempt_at <= now())
           OR (state = 'delivering' AND lease_until < now() AND type <> 'webhook.test')
        ORDER BY next_attempt_at ASC NULLS FIRST
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING e.id
    `);
    const ids = Array.from(rows, (row) => row.id);
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(outboundWebhookEvents)
      .where(inArray(outboundWebhookEvents.id, ids));
  }

  /** Records an attempt's outcome, only while this worker holds the claim. */
  async settle(
    event: { id: string; orgId: string; attempts: number },
    outcome: SettleInput,
  ): Promise<boolean> {
    const base = {
      leaseUntil: null,
      lastStatusCode: outcome.statusCode,
    };
    const set =
      outcome.state === 'delivered'
        ? {
            ...base,
            state: 'delivered',
            lastErrorCode: null,
            nextAttemptAt: null,
            deliveredAt: sql`now()`,
          }
        : outcome.state === 'pending'
          ? {
              ...base,
              state: 'pending',
              lastErrorCode: outcome.errorCode,
              nextAttemptAt: sql`now() + make_interval(secs => ${outcome.delayMs / 1000})`,
            }
          : {
              ...base,
              state: outcome.state,
              lastErrorCode: outcome.errorCode,
              nextAttemptAt: null,
            };
    const rows = await this.db
      .update(outboundWebhookEvents)
      .set(set)
      .where(
        and(
          eq(outboundWebhookEvents.id, event.id),
          eq(outboundWebhookEvents.orgId, event.orgId),
          eq(outboundWebhookEvents.state, 'delivering'),
          eq(outboundWebhookEvents.attempts, event.attempts),
        ),
      )
      .returning({ id: outboundWebhookEvents.id });
    return rows.length > 0;
  }

  /**
   * Deletes events created before the cutoff, a batch at a time. Any state:
   * an event expires after a day, so nothing this old is still deliverable.
   */
  async purgeOlderThan(days: number, batch = 1000): Promise<number> {
    const rows = await this.db.execute<{ id: string }>(sql`
      DELETE FROM outbound_webhook_events
      WHERE id IN (
        SELECT id FROM outbound_webhook_events
        WHERE created_at < now() - make_interval(days => ${days})
        LIMIT ${batch}
      )
      RETURNING id
    `);
    return Array.from(rows).length;
  }
}
