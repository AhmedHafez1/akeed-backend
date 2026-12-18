import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type {
  DepositAction,
  DepositReceiptState,
} from '../../../shared/deposits/deposit-handoff';
import { withSerializableRetry } from '../../../shared/database/serializable-retry';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  integrations,
  integrationDepositSettings,
  verificationAutoCancellationEvents,
  orders,
  verificationDeposits,
  verificationMessageDispatches,
  verifications,
} from '../schema';
import { depositSettingsFromRow } from './deposit-settings.repository';
import type {
  Transaction,
  VerificationDepositRecord,
} from './verification-deposits.repository';

import type { DepositReplyPurpose } from '../../../shared/messaging/message-texts.types';

type DepositReplyEvent = {
  id: string;
  org_id: string;
  deposit_id: string;
  purpose: DepositReplyPurpose;
  replied_at: string | Date;
  from_receipt: boolean;
};

export type DepositListRecord = VerificationDepositRecord & {
  receiptState: DepositReceiptState | null;
};

export interface DepositActionInput {
  action: DepositAction;
  expectedRevision: number;
  idempotencyKey: string;
}

@Injectable()
export class DepositWorkflowRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async current(orgId: string, verificationId: string) {
    const [row] = await this.currentQuery(this.db, orgId, [
      verificationId,
    ]).limit(1);
    return row;
  }

  async forList(orgId: string, verificationIds: string[]) {
    if (!verificationIds.length) return new Map<string, DepositListRecord>();
    const rows = await this.currentQuery(this.db, orgId, verificationIds);
    if (!rows.length) return new Map<string, DepositListRecord>();
    const ids = sql.join(
      rows.map(({ deposit }) => sql`${deposit.id}::uuid`),
      sql`, `,
    );
    const latest = await this.db.execute<{
      deposit_id: string;
      state: DepositReceiptState;
    }>(sql`
      SELECT DISTINCT ON (r.deposit_id) r.deposit_id,
        CASE WHEN r.expires_at <= now() AND r.state <> 'redacted' THEN 'expired' ELSE r.state END AS state
      FROM verification_deposit_receipts r WHERE r.org_id = ${orgId} AND r.deposit_id IN (${ids})
      ORDER BY r.deposit_id, r.received_at DESC, r.id DESC
    `);
    const stateOf = new Map(
      latest.map((receipt) => [receipt.deposit_id, receipt.state]),
    );
    return new Map(
      rows.map(({ id, deposit }) => [
        id,
        { ...deposit, receiptState: stateOf.get(deposit.id) ?? null },
      ]),
    );
  }

  private currentQuery(
    db: DrizzleDB | Transaction,
    orgId: string,
    ids: string[],
  ) {
    return db
      .selectDistinctOn([verifications.id], {
        id: verifications.id,
        deposit: verificationDeposits,
      })
      .from(verifications)
      .innerJoin(
        verificationDeposits,
        and(
          eq(verificationDeposits.verificationId, verifications.id),
          eq(verificationDeposits.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          eq(verifications.orgId, orgId),
          inArray(verifications.id, ids),
          sql`(${verificationDeposits.confirmationCycle} = ${verifications.confirmationCycle}
          OR ${verificationDeposits.state} = 'received')`,
        ),
      )
      .orderBy(
        verifications.id,
        sql`(${verificationDeposits.state} = 'received') DESC`,
        desc(verificationDeposits.confirmationCycle),
      );
  }

  async context(orgId: string, depositId: string) {
    const [row] = await this.db
      .select({
        deposit: verificationDeposits,
        orderId: orders.externalOrderId,
        verificationStatus: verifications.status,
        cycle: verifications.confirmationCycle,
        settings: integrationDepositSettings,
        active: integrations.isActive,
        senderPhone: verificationMessageDispatches.senderPhoneNumberId,
        senderConnection: verificationMessageDispatches.senderConnectionId,
        senderGeneration:
          verificationMessageDispatches.senderConnectionGeneration,
        delivered: sql<boolean>`coalesce((${verificationMessageDispatches.deliveredAt} IS NOT NULL
        OR ${verificationMessageDispatches.readAt} IS NOT NULL), false)`,
      })
      .from(verificationDeposits)
      .innerJoin(
        verifications,
        and(
          eq(verifications.id, verificationDeposits.verificationId),
          eq(verifications.orgId, verificationDeposits.orgId),
        ),
      )
      .innerJoin(
        orders,
        and(
          eq(orders.id, verificationDeposits.orderId),
          eq(orders.orgId, verificationDeposits.orgId),
        ),
      )
      .innerJoin(
        integrations,
        and(
          eq(integrations.id, verificationDeposits.integrationId),
          eq(integrations.orgId, verificationDeposits.orgId),
        ),
      )
      .leftJoin(
        integrationDepositSettings,
        and(
          eq(integrationDepositSettings.integrationId, integrations.id),
          eq(integrationDepositSettings.orgId, integrations.orgId),
        ),
      )
      .leftJoin(
        verificationMessageDispatches,
        and(
          eq(
            verificationMessageDispatches.id,
            verificationDeposits.requestDispatchId,
          ),
          eq(verificationMessageDispatches.orgId, verificationDeposits.orgId),
        ),
      )
      .where(
        and(
          eq(verificationDeposits.id, depositId),
          eq(verificationDeposits.orgId, orgId),
        ),
      );
    return row
      ? { ...row, options: depositSettingsFromRow(row.settings) }
      : undefined;
  }

  async decide(
    orgId: string,
    verificationId: string,
    actor: string,
    input: DepositActionInput,
    patch: (deposit: VerificationDepositRecord) => DepositPatch | null,
  ): Promise<'applied' | 'replayed' | 'missing' | 'conflict'> {
    return withSerializableRetry(() =>
      this.db.transaction(async (tx) => {
        const [verification] = await tx
          .select({ status: verifications.status })
          .from(verifications)
          .where(
            and(
              eq(verifications.id, verificationId),
              eq(verifications.orgId, orgId),
            ),
          )
          .for('update');
        if (!verification) return 'missing';
        const [found] = await this.currentQuery(tx, orgId, [
          verificationId,
        ]).limit(1);
        if (!found) return 'missing';
        const [deposit] = await tx
          .select()
          .from(verificationDeposits)
          .where(
            and(
              eq(verificationDeposits.id, found.deposit.id),
              eq(verificationDeposits.orgId, orgId),
            ),
          )
          .for('update');
        if (!deposit) return 'missing';
        const [prior] = await tx.execute<{
          action: string;
          actor_id: string;
          expected_revision: number;
        }>(sql`
        SELECT action, actor_id, expected_revision FROM verification_deposit_actions
        WHERE org_id = ${orgId} AND deposit_id = ${deposit.id} AND idempotency_key = ${input.idempotencyKey}
      `);
        if (prior)
          return prior.action === input.action &&
            prior.actor_id === actor &&
            prior.expected_revision === input.expectedRevision
            ? 'replayed'
            : 'conflict';
        if (deposit.revision !== input.expectedRevision) return 'conflict';
        if (
          verification.status === 'canceled' &&
          input.action !== 'mark_refund_reviewed'
        )
          return 'conflict';
        const values = patch(deposit);
        if (!values) return 'conflict';

        await tx
          .update(verificationDeposits)
          .set({
            ...values,
            revision: deposit.revision + 1,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(verificationDeposits.id, deposit.id),
              eq(verificationDeposits.orgId, orgId),
            ),
          );
        await tx.execute(sql`
        INSERT INTO verification_deposit_actions
          (org_id, deposit_id, idempotency_key, action, actor_id, expected_revision, balance, reply_pending)
        VALUES (${orgId}, ${deposit.id}, ${input.idempotencyKey}, ${input.action}, ${actor},
          ${input.expectedRevision}, ${input.action === 'confirm_handoff' ? JSON.stringify(deposit.balance) : null}::jsonb,
          ${input.action === 'received' || input.action === 'reject'})
      `);
        return 'applied';
      }),
    );
  }

  async update(
    row: VerificationDepositRecord,
    values: DepositPatch,
    bumpRevision = false,
  ) {
    const result = await this.db
      .update(verificationDeposits)
      .set({
        ...values,
        updatedAt: sql`now()`,
        ...(bumpRevision ? { revision: row.revision + 1 } : {}),
      })
      .where(
        and(
          eq(verificationDeposits.id, row.id),
          eq(verificationDeposits.orgId, row.orgId),
          eq(verificationDeposits.revision, row.revision),
        ),
      )
      .returning();
    return result[0];
  }

  async fenceCancellation(row: VerificationDepositRecord) {
    return this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          status: verifications.status,
          cycle: verifications.confirmationCycle,
        })
        .from(verifications)
        .where(
          and(
            eq(verifications.id, row.verificationId),
            eq(verifications.orgId, row.orgId),
          ),
        )
        .for('update');
      if (
        current?.status !== 'awaiting_deposit' ||
        current.cycle !== row.confirmationCycle
      )
        return undefined;
      const [claimed] = await tx
        .update(verificationDeposits)
        .set({
          cancelOperationId: 'unknown',
          revision: row.revision + 1,
        })
        .where(
          and(
            eq(verificationDeposits.id, row.id),
            eq(verificationDeposits.orgId, row.orgId),
            eq(verificationDeposits.revision, row.revision),
            sql`${verificationDeposits.cancelOperationId} IS NULL AND ${verificationDeposits.cancelClaimedAt} IS NOT NULL`,
            sql`NOT EXISTS (SELECT 1 FROM verification_deposit_receipts r WHERE r.deposit_id = ${row.id}
        AND r.org_id = ${row.orgId} AND r.state = 'pending')`,
            row.cancelSource === 'automatic'
              ? sql`${verificationDeposits.state} = 'requested'
        AND ${verificationDeposits.dueAt} <= now()
        AND ${verificationDeposits.lastReceiptAt} IS NULL
        AND ${verificationDeposits.cancelSource} = 'automatic'
        AND EXISTS (SELECT 1 FROM integrations i
          WHERE i.id = ${row.integrationId} AND i.org_id = ${row.orgId} AND i.is_active)
        AND EXISTS (SELECT 1 FROM integration_deposit_settings s
          WHERE s.integration_id = ${row.integrationId} AND s.org_id = ${row.orgId}
            AND s.auto_cancel_unpaid AND s.auto_cancel_revision = ${row.autoCancelRevision}
            FOR SHARE)
        AND EXISTS (SELECT 1 FROM verification_message_dispatches m
          WHERE m.id = ${row.requestDispatchId} AND m.org_id = ${row.orgId}
            AND m.verification_id = ${row.verificationId} AND m.integration_id = ${row.integrationId}
            AND m.kind = 'deposit_request' AND (m.delivered_at IS NOT NULL OR m.read_at IS NOT NULL))`
              : undefined,
          ),
        )
        .returning();
      if (claimed?.cancelSource === 'automatic')
        await tx.insert(verificationAutoCancellationEvents).values({
          orgId: claimed.orgId,
          verificationId: claimed.verificationId,
          event: 'dispatch_started',
          detail: { source: 'deposit_overdue', depositId: claimed.id },
        });
      return claimed;
    });
  }

  async claimSynchronization(orgId: string, depositId: string) {
    const [lease] = await this.db
      .update(verificationDeposits)
      .set({ syncLeaseUntil: sql`now() + interval '5 minutes'` })
      .where(
        and(
          eq(verificationDeposits.id, depositId),
          eq(verificationDeposits.orgId, orgId),
          sql`(${verificationDeposits.syncLeaseUntil} IS NULL OR ${verificationDeposits.syncLeaseUntil} <= now())`,
        ),
      )
      .returning({ until: verificationDeposits.syncLeaseUntil });
    return lease?.until;
  }

  async releaseSynchronization(
    orgId: string,
    depositId: string,
    until: string,
  ) {
    await this.db
      .update(verificationDeposits)
      .set({ syncLeaseUntil: null })
      .where(
        and(
          eq(verificationDeposits.id, depositId),
          eq(verificationDeposits.orgId, orgId),
          eq(verificationDeposits.syncLeaseUntil, until),
        ),
      );
  }

  async finishSynchronization(row: VerificationDepositRecord) {
    await this.db
      .update(verificationDeposits)
      .set({
        storeSyncState: 'synced',
        nextSyncAt: null,
        syncAttempts: 0,
      })
      .where(
        and(
          eq(verificationDeposits.id, row.id),
          eq(verificationDeposits.orgId, row.orgId),
          eq(verificationDeposits.revision, row.revision),
          eq(verificationDeposits.remoteRevision, row.remoteRevision),
        ),
      );
  }

  async reconcileRequestDelivery() {
    await this.db.execute(sql`UPDATE verification_deposits d
      SET state = 'requested', request_dispatch_id = vm.id, reason_code = NULL,
        requested_at = coalesce(vm.accepted_at, vm.delivered_at, vm.read_at),
        due_at = coalesce(vm.accepted_at, vm.delivered_at, vm.read_at) + make_interval(hours => d.overdue_hours),
        revision = d.revision + 1, updated_at = now()
      FROM verification_service_messages s, verification_message_dispatches vm, verifications v
      WHERE d.state IN ('pending', 'request_failed') AND s.kind = 'deposit_request'
        AND s.verification_id = d.verification_id AND s.org_id = d.org_id AND s.confirmation_cycle = d.confirmation_cycle
        AND vm.id = s.dispatch_id AND vm.org_id = d.org_id AND vm.verification_id = d.verification_id
        AND v.id = d.verification_id AND v.org_id = d.org_id AND v.status = 'awaiting_deposit'
        AND v.confirmation_cycle = d.confirmation_cycle AND (vm.delivered_at IS NOT NULL OR vm.read_at IS NOT NULL)`);
    await this.db.execute(sql`UPDATE verification_deposits d
      SET state = 'request_failed', reason_code = 'send_failed', due_at = NULL, overdue_at = NULL,
        desired_store_tag = 'waiting_for_deposit', store_sync_state = 'pending', next_sync_at = now(),
        revision = d.revision + 1, updated_at = now()
      FROM verification_message_dispatches vm
      WHERE d.state = 'requested' AND d.last_receipt_at IS NULL AND d.cancel_claimed_at IS NULL
        AND vm.id = d.request_dispatch_id AND vm.org_id = d.org_id
        AND vm.failed_at IS NOT NULL AND vm.delivered_at IS NULL AND vm.read_at IS NULL`);
  }

  /** Only the operator dry run and explicit recovery use this check.
   * Normal sweeps never revisit deadlines already marked overdue. */
  async recoveryCandidate(
    orgId: string,
    id: string,
    revision: number,
    lease?: string,
  ) {
    const rows = await this.db.execute(sql`
      SELECT d.id FROM verification_deposits d WHERE d.org_id=${orgId} AND d.id=${id} AND d.revision=${revision}
      AND d.overdue_at IS NOT NULL AND d.cancel_source IS NULL AND d.state='requested' AND d.due_at <= now()
      AND d.last_receipt_at IS NULL AND d.canceled_at IS NULL
      AND d.cancel_claimed_at IS NULL AND d.cancel_operation_id IS NULL
      AND (d.sync_lease_until IS NULL OR d.sync_lease_until <= now() OR d.sync_lease_until = ${lease ?? null}::timestamptz)
      AND EXISTS (SELECT 1 FROM verifications v
        JOIN orders o ON o.id=v.order_id AND o.org_id=v.org_id
        JOIN integrations i ON i.id=o.integration_id AND i.org_id=o.org_id AND i.is_active
        JOIN integration_deposit_settings s ON s.integration_id=i.id AND s.org_id=i.org_id
        JOIN verification_message_dispatches m ON m.verification_id=v.id AND m.org_id=v.org_id AND m.integration_id=i.id
        WHERE v.id=d.verification_id AND v.org_id=d.org_id AND v.status='awaiting_deposit'
        AND v.confirmation_cycle=d.confirmation_cycle AND o.id=d.order_id AND i.id=d.integration_id
        AND m.id=d.request_dispatch_id AND m.kind='deposit_request'
        AND (m.delivered_at IS NOT NULL OR m.read_at IS NOT NULL)
        AND s.auto_cancel_unpaid AND s.auto_cancel_revision=d.auto_cancel_revision)
      AND NOT EXISTS (SELECT 1 FROM verification_deposit_receipts r WHERE r.org_id=d.org_id AND r.deposit_id=d.id)
      AND NOT EXISTS (SELECT 1 FROM verification_auto_cancellation_events e WHERE e.org_id=d.org_id
        AND e.verification_id=d.verification_id AND e.event='dispatch_started' AND e.detail->>'depositId'=d.id::text)`);
    return rows.length === 1;
  }

  /** One snapshot for the two read-only sweep checks, after reconciliation. */
  async maintenanceSnapshot() {
    // Store payment and fulfillment are checked live by the worker, never inferred here.
    const [{ work, ...counts }] = await this.db.execute<{
      work: Array<{ id: string; org_id: string }>;
      eligible: number;
      unclaimed: number;
      stuck: number;
      disabled: number;
      awaiting: number;
    }>(sql`
      WITH waiting AS (
        SELECT d.due_at, d.cancel_claimed_at, s.enabled,
          d.state='requested' AND d.due_at <= now() AND d.last_receipt_at IS NULL
          AND s.auto_cancel_unpaid AND s.auto_cancel_revision=d.auto_cancel_revision
          AND (m.delivered_at IS NOT NULL OR m.read_at IS NOT NULL) AS candidate
        FROM verification_deposits d
        JOIN verifications v ON v.id=d.verification_id AND v.org_id=d.org_id
          AND v.confirmation_cycle=d.confirmation_cycle AND v.status='awaiting_deposit'
        JOIN integrations i ON i.id=d.integration_id AND i.org_id=d.org_id AND i.is_active
        JOIN integration_deposit_settings s ON s.integration_id=i.id AND s.org_id=i.org_id
        LEFT JOIN verification_message_dispatches m ON m.id=d.request_dispatch_id AND m.org_id=d.org_id
        WHERE d.canceled_at IS NULL
      )
      SELECT count(*)::int AS awaiting, count(*) FILTER (WHERE NOT enabled)::int AS disabled,
        count(*) FILTER (WHERE candidate)::int AS eligible,
        count(*) FILTER (WHERE candidate AND cancel_claimed_at IS NULL)::int AS unclaimed,
        count(*) FILTER (WHERE candidate AND due_at < now()-interval '15 minutes')::int AS stuck,
        (SELECT coalesce(json_agg(due), '[]'::json) FROM (
          SELECT d.id, d.org_id FROM verification_deposits d
          JOIN integrations i ON i.id = d.integration_id AND i.org_id = d.org_id AND i.is_active
          WHERE (d.sync_lease_until IS NULL OR d.sync_lease_until <= now())
            AND ((d.store_sync_state = 'pending' AND (d.next_sync_at IS NULL OR d.next_sync_at <= now()))
            OR (d.due_at <= now() AND d.overdue_at IS NULL AND d.state IN ('requested','receipt_rejected')))
          ORDER BY d.updated_at LIMIT 100
        ) due) AS work
      FROM waiting
    `);
    return { work, counts };
  }

  async markOrderChanged(
    orgId: string,
    integrationId: string,
    externalOrderId: string,
  ): Promise<string[]> {
    const updated = await this.db.execute<{ id: string }>(sql`
      UPDATE verification_deposits d SET store_sync_state = 'pending', next_sync_at = now(), sync_attempts = 0,
        remote_revision = d.remote_revision + 1
      FROM orders o, verifications v
      WHERE o.id = d.order_id AND o.org_id = d.org_id AND o.external_order_id = ${externalOrderId}
        AND d.org_id = ${orgId} AND d.integration_id = ${integrationId}
        AND v.id = d.verification_id AND v.org_id = d.org_id
        AND (v.confirmation_cycle = d.confirmation_cycle OR d.state = 'received')
        AND d.state <> 'voided'
      RETURNING d.id
    `);
    return updated.map((row) => row.id);
  }

  /** Where one deposit's store sync stands, read after a pass ends. */
  async syncState(orgId: string, depositId: string) {
    const [row] = await this.db
      .select({
        state: verificationDeposits.state,
        storeSyncState: verificationDeposits.storeSyncState,
        nextSyncAt: verificationDeposits.nextSyncAt,
        syncAttempts: verificationDeposits.syncAttempts,
        handoffState: verificationDeposits.handoffState,
        decidedAt: verificationDeposits.decidedAt,
        integrationId: verificationDeposits.integrationId,
        verificationId: verificationDeposits.verificationId,
        verificationStatus: verifications.status,
      })
      .from(verificationDeposits)
      .innerJoin(
        verifications,
        and(
          eq(verifications.id, verificationDeposits.verificationId),
          eq(verifications.orgId, verificationDeposits.orgId),
        ),
      )
      .where(
        and(
          eq(verificationDeposits.id, depositId),
          eq(verificationDeposits.orgId, orgId),
        ),
      );
    return row;
  }

  async setVerification(
    row: VerificationDepositRecord,
    status: 'confirmed' | 'awaiting_deposit' | 'canceled',
  ) {
    return this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          cycle: verifications.confirmationCycle,
          status: verifications.status,
        })
        .from(verifications)
        .where(
          and(
            eq(verifications.id, row.verificationId),
            eq(verifications.orgId, row.orgId),
          ),
        )
        .for('update');
      if (
        !target ||
        target.status === 'canceled' ||
        (status === 'confirmed' &&
          target.status !== 'awaiting_deposit' &&
          target.status !== 'confirmed') ||
        (target.cycle !== row.confirmationCycle && row.state !== 'received')
      )
        return false;
      const [current] = await tx
        .select()
        .from(verificationDeposits)
        .where(
          and(
            eq(verificationDeposits.id, row.id),
            eq(verificationDeposits.orgId, row.orgId),
          ),
        )
        .for('update');
      if (
        !current ||
        current.revision !== row.revision ||
        (status === 'confirmed' &&
          current.remoteRevision !== row.remoteRevision)
      )
        return false;
      await tx
        .update(verifications)
        .set({
          status,
          updatedAt: sql`now()`,
          ...(status === 'confirmed'
            ? {
                confirmedAt: sql`coalesce(${verifications.confirmedAt}, now())`,
              }
            : { confirmedAt: null }),
          ...(status === 'canceled'
            ? {
                canceledAt: sql`coalesce(${verifications.canceledAt}, now())`,
                metadata: sql`coalesce(${verifications.metadata}, '{}'::jsonb) || '{"commerceCancellation":{"status":"applied"}}'::jsonb`,
                cancellationSource:
                  row.cancelSource === 'automatic'
                    ? 'automatic_deposit_overdue'
                    : row.cancelSource === 'merchant'
                      ? 'merchant_deposit_overdue'
                      : 'store',
                ...(row.cancelSource === 'merchant'
                  ? { merchantCanceledAt: sql`now()` }
                  : {}),
              }
            : {}),
        })
        .where(
          and(
            eq(verifications.id, row.verificationId),
            eq(verifications.orgId, row.orgId),
          ),
        );
      if (status === 'canceled' && row.cancelSource === 'automatic')
        await tx.insert(verificationAutoCancellationEvents).values({
          orgId: row.orgId,
          verificationId: row.verificationId,
          event: 'succeeded',
          detail: { source: 'deposit_overdue', depositId: row.id },
        });
      return true;
    });
  }

  async repliesDue() {
    return this.db.execute<DepositReplyEvent>(sql`
      SELECT e.id, e.org_id, e.deposit_id, e.purpose, e.from_receipt,
        greatest(e.customer_at, d.customer_confirmed_at, d.last_receipt_at,
          (SELECT max(m.received_at) FROM customer_messages m
           WHERE m.org_id = d.org_id AND m.verification_id = d.verification_id
             AND m.redacted_at IS NULL AND m.connection_id IS NOT DISTINCT FROM vm.sender_connection_id)) AS replied_at
      FROM (
        SELECT r.id, r.org_id, r.deposit_id, r.received_at AS customer_at,
          'deposit_receipt_ack' AS purpose, true AS from_receipt, r.created_at
          FROM verification_deposit_receipts r WHERE r.ack_pending AND r.state = 'saved' AND r.expires_at > now()
        UNION ALL
        SELECT a.id, a.org_id, a.deposit_id, NULL, CASE WHEN a.action = 'received' THEN 'deposit_confirmed'
          ELSE 'deposit_receipt_rejected' END, false, a.created_at
          FROM verification_deposit_actions a WHERE a.reply_pending
      ) e JOIN verification_deposits d ON d.id = e.deposit_id AND d.org_id = e.org_id
        JOIN integrations i ON i.id = d.integration_id AND i.org_id = d.org_id AND i.is_active
        LEFT JOIN verification_message_dispatches vm ON vm.id = d.request_dispatch_id AND vm.org_id = d.org_id
      ORDER BY e.created_at LIMIT 50
    `);
  }

  async finishReply(event: DepositReplyEvent, outcome: string) {
    await this.db.transaction(async (tx) => {
      if (event.from_receipt) {
        await tx.execute(sql`UPDATE verification_deposit_receipts SET ack_pending = false
          WHERE id = ${event.id} AND org_id = ${event.org_id}`);
        return;
      }
      await tx.execute(sql`UPDATE verification_deposit_actions SET reply_pending = false
        WHERE id = ${event.id} AND org_id = ${event.org_id}`);
      await tx.execute(sql`UPDATE verification_deposits SET last_outbound_reply = ${outcome}
        WHERE id = ${event.deposit_id} AND org_id = ${event.org_id}
          AND NOT EXISTS (SELECT 1 FROM verification_deposit_actions newer
          JOIN verification_deposit_actions original ON original.id = ${event.id}
          WHERE newer.deposit_id = original.deposit_id AND newer.org_id = original.org_id
            AND newer.action IN ('received','reject','waive') AND newer.created_at > original.created_at)`);
    });
  }

  async counts(orgId: string, since: string, until: string) {
    const [counts] = await this.db.execute<{
      requested: number;
      receipt_received: number;
      marked_received: number;
    }>(sql`
      SELECT count(*) FILTER (WHERE requested_at >= ${since}::timestamptz AND requested_at < ${until}::timestamptz)::int AS requested,
        count(*) FILTER (WHERE first_receipt_at >= ${since}::timestamptz AND first_receipt_at < ${until}::timestamptz)::int AS receipt_received,
        count(*) FILTER (WHERE state = 'received' AND decided_at >= ${since}::timestamptz AND decided_at < ${until}::timestamptz)::int AS marked_received
      FROM verification_deposits WHERE org_id = ${orgId}
    `);
    return counts;
  }
}

export type DepositPatch = {
  [Key in keyof typeof verificationDeposits.$inferInsert]?:
    | (typeof verificationDeposits.$inferInsert)[Key]
    | SQL;
};
