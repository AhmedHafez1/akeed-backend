import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  integrations,
  orders,
  verificationMessageDispatches as dispatches,
  verificationOrderEditAttempts as attempts,
  verificationOrderEditLinks as links,
  verifications,
} from '../schema';
import {
  ORDER_EDIT_AWAITING_REPLY,
  ORDER_EDIT_LINK_LIFETIME_MS,
} from '../../../modules/change-requests/customer-order-edit-access';
import { customerRecipientHash } from '../../../shared/messaging/change-request-messaging';
import { isSyntheticOrder } from '../../../shared/commerce/synthetic-order';
import {
  buildVerificationLifecyclePayload,
  noOpenChangeRequest,
} from './verifications.repository';
import { insertOrderOutcomeWebhookEvent } from './outbound-webhook-outbox';
import { queueCustomerCancellationInTx } from './customer-cancellations.repository';

type Attempt = typeof attempts.$inferSelect;
type Context = NonNullable<
  Awaited<ReturnType<CustomerOrderEditorRepository['findLink']>>
>;
type Transaction = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

function sameVerification(orgId: string, verificationId: string) {
  return and(
    eq(verifications.orgId, orgId),
    eq(verifications.id, verificationId),
  );
}

function contextFor(db: DrizzleDB | Transaction) {
  return db
    .select({
      verification: verifications,
      source: dispatches,
      order: orders,
      store: integrations,
    })
    .from(dispatches)
    .innerJoin(verifications, sameVerificationForDispatch())
    .innerJoin(
      orders,
      and(
        eq(orders.id, verifications.orderId),
        eq(orders.orgId, dispatches.orgId),
      ),
    )
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, dispatches.integrationId),
        eq(integrations.id, orders.integrationId),
        eq(integrations.orgId, dispatches.orgId),
      ),
    );
}

function sameVerificationForDispatch() {
  return and(
    eq(verifications.id, dispatches.verificationId),
    eq(verifications.orgId, dispatches.orgId),
  );
}

function sameLink() {
  return and(
    eq(links.sourceDispatchId, dispatches.id),
    eq(links.verificationId, dispatches.verificationId),
    eq(links.orgId, dispatches.orgId),
  );
}

export function canEditCustomerOrder(context: Omit<Context, 'link'>): boolean {
  const { verification, source, order, store } = context;
  return (
    store.platformType === 'shopify' &&
    store.isActive === true &&
    store.changeRequestsEnabled &&
    store.automaticOrderEditsEnabled &&
    !verification.merchantCanceledAt &&
    ORDER_EDIT_AWAITING_REPLY.some(
      (status) => status === verification.status,
    ) &&
    source.confirmationCycle === verification.confirmationCycle &&
    source.state === 'accepted' &&
    (source.kind === 'initial' || source.kind === 'follow_up') &&
    source.changeRequestButtons &&
    source.recipientHash === customerRecipientHash(order.customerPhone) &&
    !isSyntheticOrder(order)
  );
}

@Injectable()
export class CustomerOrderEditorRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async sourceContext(orgId: string, dispatchId: string) {
    const [context] = await contextFor(this.db).where(
      and(eq(dispatches.id, dispatchId), eq(dispatches.orgId, orgId)),
    );
    return context ?? null;
  }

  async issue(params: {
    orgId: string;
    dispatchId: string;
    eventId: string;
    now: Date;
  }) {
    return this.db.transaction(async (tx) => {
      const [context] = await contextFor(tx)
        .where(
          and(
            eq(dispatches.id, params.dispatchId),
            eq(dispatches.orgId, params.orgId),
          ),
        )
        .for('update', { of: verifications });
      if (
        !context ||
        !canEditCustomerOrder(context) ||
        context.verification.customerOrderEditClaimId
      )
        return null;
      const [link] = await tx
        .insert(links)
        .values({
          orgId: params.orgId,
          verificationId: context.verification.id,
          sourceDispatchId: params.dispatchId,
          sourceEventId: params.eventId,
          expiresAt: new Date(
            params.now.getTime() + ORDER_EDIT_LINK_LIFETIME_MS,
          ).toISOString(),
        })
        .onConflictDoNothing({ target: [links.orgId, links.sourceEventId] })
        .returning();
      return link ? { ...context, link } : null;
    });
  }

  async findLink(id: string) {
    const [context] = await contextFor(this.db)
      .innerJoin(links, sameLink())
      .where(eq(links.id, id));
    if (!context) return null;
    const [link] = await this.db
      .select()
      .from(links)
      .where(
        and(eq(links.id, id), eq(links.orgId, context.verification.orgId)),
      );
    return link ? { ...context, link } : null;
  }

  async pendingLinks(now: Date) {
    return this.db
      .select({ id: links.id })
      .from(links)
      .where(
        and(
          isNull(links.sendStartedAt),
          sql`${links.expiresAt} > ${now.toISOString()}`,
        ),
      )
      .orderBy(links.expiresAt)
      .limit(25);
  }

  async startSend(link: Context['link']) {
    const [started] = await this.db
      .update(links)
      .set({ sendStartedAt: new Date().toISOString() })
      .where(
        and(
          eq(links.id, link.id),
          eq(links.orgId, link.orgId),
          isNull(links.sendStartedAt),
          sql`${links.expiresAt} > now()`,
        ),
      )
      .returning({ id: links.id });
    return Boolean(started);
  }

  async attemptFor(context: Context, submissionId: string) {
    const [attempt] = await this.db
      .select()
      .from(attempts)
      .where(
        and(
          eq(attempts.orgId, context.link.orgId),
          eq(attempts.verificationId, context.verification.id),
          eq(attempts.cycle, context.source.confirmationCycle),
          eq(attempts.submissionId, submissionId),
        ),
      );
    return attempt ?? null;
  }

  async refreshAttempt(attempt: Attempt) {
    const [current] = await this.db
      .select()
      .from(attempts)
      .where(
        and(eq(attempts.id, attempt.id), eq(attempts.orgId, attempt.orgId)),
      );
    return current ?? attempt;
  }

  async claim(context: Context, submissionId: string): Promise<Attempt | null> {
    return this.db.transaction(async (tx) => {
      const [current] = await contextFor(tx)
        .innerJoin(links, sameLink())
        .where(
          and(
            eq(links.id, context.link.id),
            eq(links.orgId, context.link.orgId),
            sql`${links.expiresAt} > now()`,
            isNull(verifications.customerOrderEditClaimId),
            noOpenChangeRequest(),
          ),
        )
        .for('update', { of: verifications });
      if (!current || !canEditCustomerOrder(current)) return null;
      const [attempt] = await tx
        .insert(attempts)
        .values({
          orgId: context.link.orgId,
          verificationId: current.verification.id,
          cycle: current.verification.confirmationCycle,
          submissionId,
          state: 'preparing',
        })
        .onConflictDoNothing()
        .returning();
      if (!attempt) return null;
      await tx
        .update(verifications)
        .set({ customerOrderEditClaimId: attempt.id })
        .where(sameVerification(attempt.orgId, attempt.verificationId));
      return attempt;
    });
  }

  async markSubmitted(attempt: Attempt, encryptedTarget: string) {
    const [updated] = await this.db
      .update(attempts)
      .set({
        state: 'submitted',
        encryptedTarget,
        submittedAt: new Date().toISOString(),
      })
      .where(and(eq(attempts.id, attempt.id), eq(attempts.state, 'preparing')))
      .returning();
    return updated ?? null;
  }

  async finish(
    attempt: Attempt,
    outcome: 'confirmed' | 'failed',
    failureCode?: string,
  ) {
    return this.db.transaction(async (tx) => {
      const [verification] = await tx
        .select()
        .from(verifications)
        .where(
          and(
            sameVerification(attempt.orgId, attempt.verificationId),
            eq(verifications.customerOrderEditClaimId, attempt.id),
            eq(verifications.confirmationCycle, attempt.cycle),
          ),
        )
        .for('update');
      if (!verification) return false;
      const [updated] = await tx
        .update(attempts)
        .set({
          state: outcome,
          encryptedTarget: null,
          failureCode: failureCode ?? null,
        })
        .where(
          and(eq(attempts.id, attempt.id), eq(attempts.state, attempt.state)),
        )
        .returning({ id: attempts.id });
      if (!updated) return false;
      const now = new Date().toISOString();
      await tx
        .update(verifications)
        .set({
          customerOrderEditClaimId: null,
          ...(outcome === 'confirmed'
            ? {
                ...buildVerificationLifecyclePayload('confirmed', now, now),
                confirmationSource: 'customer',
                customerActionAt: now,
                customerActionEventId: attempt.id,
              }
            : {}),
        })
        .where(sameVerification(attempt.orgId, attempt.verificationId));
      if (outcome === 'confirmed')
        await insertOrderOutcomeWebhookEvent(tx, {
          verificationId: attempt.verificationId,
          intent: 'confirmed',
        });
      return true;
    });
  }

  async cancel(context: Context) {
    return this.db.transaction(async (tx) => {
      const [current] = await contextFor(tx)
        .innerJoin(links, sameLink())
        .where(
          and(
            eq(links.id, context.link.id),
            eq(links.orgId, context.link.orgId),
            sql`${links.expiresAt} > now()`,
            isNull(verifications.customerOrderEditClaimId),
            noOpenChangeRequest(),
          ),
        )
        .for('update', { of: verifications });
      if (!current || !canEditCustomerOrder(current)) return false;
      const now = new Date().toISOString();
      await tx
        .update(verifications)
        .set({
          ...buildVerificationLifecyclePayload('canceled', now, now),
          cancellationSource: 'customer',
          customerActionAt: now,
          customerActionEventId: context.link.id,
        })
        .where(sameVerification(context.link.orgId, current.verification.id));
      await insertOrderOutcomeWebhookEvent(tx, {
        verificationId: current.verification.id,
        intent: 'canceled',
      });
      await queueCustomerCancellationInTx(tx, current.verification);
      return true;
    });
  }

  async recoverable(now: Date) {
    return this.db
      .select()
      .from(attempts)
      .where(
        or(
          and(
            eq(attempts.state, 'submitted'),
            sql`COALESCE(${attempts.checkedAt}, ${attempts.submittedAt}) < ${new Date(now.getTime() - 60_000).toISOString()}`,
          ),
          and(
            eq(attempts.state, 'preparing'),
            lt(
              attempts.createdAt,
              new Date(now.getTime() - 5 * 60_000).toISOString(),
            ),
          ),
        ),
      )
      .orderBy(sql`COALESCE(${attempts.checkedAt}, ${attempts.createdAt})`)
      .limit(25);
  }

  async markChecked(attempt: Attempt, now: Date) {
    await this.db
      .update(attempts)
      .set({ checkedAt: now.toISOString() })
      .where(
        and(
          eq(attempts.id, attempt.id),
          eq(attempts.orgId, attempt.orgId),
          eq(attempts.state, 'submitted'),
        ),
      );
  }

  async confirmationsToFinalize() {
    return this.db
      .select()
      .from(attempts)
      .where(and(eq(attempts.state, 'confirmed'), isNull(attempts.finalizedAt)))
      .orderBy(attempts.createdAt)
      .limit(25);
  }

  async markConfirmedFinalized(attempt: Attempt) {
    await this.db
      .update(attempts)
      .set({ finalizedAt: new Date().toISOString() })
      .where(
        and(eq(attempts.id, attempt.id), eq(attempts.orgId, attempt.orgId)),
      );
  }

  async cancellationsToFinalize() {
    return this.db
      .select({
        id: links.id,
        orgId: links.orgId,
        verificationId: links.verificationId,
      })
      .from(links)
      .innerJoin(
        verifications,
        and(
          eq(verifications.id, links.verificationId),
          eq(verifications.orgId, links.orgId),
          eq(verifications.status, 'canceled'),
          sql`${verifications.customerActionEventId} = ${links.id}::text`,
        ),
      )
      .where(isNull(links.cancellationFinalizedAt))
      .limit(25);
  }

  async markCanceledFinalized(link: Pick<Context['link'], 'id' | 'orgId'>) {
    await this.db
      .update(links)
      .set({ cancellationFinalizedAt: new Date().toISOString() })
      .where(and(eq(links.id, link.id), eq(links.orgId, link.orgId)));
  }

  async sourceForAttempt(attempt: Attempt) {
    const [source] = await this.db
      .select({
        connection: integrations,
        externalOrderId: orders.externalOrderId,
      })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .innerJoin(
        integrations,
        and(
          eq(integrations.id, orders.integrationId),
          eq(integrations.orgId, orders.orgId),
        ),
      )
      .where(
        and(
          sameVerification(attempt.orgId, attempt.verificationId),
          eq(verifications.customerOrderEditClaimId, attempt.id),
        ),
      );
    return source ?? null;
  }

  async pruneExpired(now: Date) {
    // Retain the inbound event identity beyond Meta's retry window.
    await this.db
      .delete(links)
      .where(
        lt(
          links.expiresAt,
          new Date(now.getTime() - 8 * 86_400_000).toISOString(),
        ),
      );
  }
}
