import { ConfigService } from '@nestjs/config';
import type { CommerceOutcomeOperationResult } from '../../../shared/commerce/commerce-outcome';
import { Injectable, Inject } from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../index';
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { OrderLineItem } from '../../../shared/interfaces/order.interface';
import { VerificationStatus } from '../../../shared/interfaces/verification.interface';
import type {
  ShippingCustomerReply,
  ShippingFailureReason,
  ShippingNotificationStatus,
} from '../../../shared/shipping/shipping-notification.types';
import { DRIZZLE } from '../database.provider';
import { insertOrderOutcomeWebhookEvent } from './outbound-webhook-outbox';
import { queueCustomerCancellationInTx } from './customer-cancellations.repository';
import { AUTO_CANCEL_COMMITTED_STATUSES } from '../../../shared/verification/auto-cancel.policy';
import { openDepositForConfirmInTx } from './verification-deposits.repository';
import type { DepositPlan } from '../../../shared/deposits/deposit-plan';
import {
  verifications,
  verificationMessageDispatches,
  creditReservations,
  orderImportBatches,
  orderImportRows,
  orders,
  verificationShippingNotifications,
  verificationDeposits,
  verificationAutoCancellations,
  webhookEvents,
} from '../schema';
import {
  RETRYABLE_VERIFICATION_REASONS,
  STORE_UNINSTALLED_REASON,
  TERMINAL_STATUSES,
  UNINSTALL_AWAITING_REPLY_STATUSES,
  UNINSTALL_UNSENT_STATUSES,
  WEBHOOK_PROTECTED_STATUSES,
} from '../../../shared/verification/verification-lifecycle';
import {
  NO_REPLY_CANCELLABLE_REASONS,
  NO_REPLY_CANCELLABLE_STATUSES,
  type NeedsActionReason,
  type NeedsActionReasonFilter,
  type VerificationListTab,
} from '../../../shared/verification/verification-needs-action';
import type { OverviewCounts } from '../../../shared/verification/verification-metrics';
import { confirmationRateEligibleSql } from './confirmation-rate.sql';
import { needsActionReasonSql } from './verification-needs-action.sql';
import { SYNTHETIC_TEST_ORDER_ID_PREFIX } from '../../../shared/commerce/synthetic-order';
import {
  classifyDeliveryFailure,
  normalizeDeliveryErrorCode,
} from '../../../shared/verification/delivery-failure.policy';
import { deletedStoreConfirmationsSum } from './deleted-store-totals.sql';

/** Statuses a merchant may confirm by hand: a message went out, no answer yet. */
export const MANUALLY_CONFIRMABLE_STATUSES: VerificationStatus[] = [
  'sent',
  'delivered',
  'read',
  'no_reply',
  'failed',
  // The customer could not get the WhatsApp message; the merchant called them.
  'no_whatsapp',
];

function retryableInitialFailureWhere() {
  return sql`${verifications.status} IN ('failed', 'blocked')
    AND (${verifications.lastSentAt} IS NULL OR EXISTS (
      SELECT 1 FROM ${verificationMessageDispatches} AS dispatch
      JOIN ${creditReservations} AS reservation ON reservation.dispatch_id = dispatch.id AND reservation.org_id = dispatch.org_id
      WHERE dispatch.verification_id = ${verifications.id} AND dispatch.org_id = ${verifications.orgId}
        AND dispatch.kind = 'initial' AND dispatch.accounting_mode = 'prepaid_credit'
        AND dispatch.state = 'accepted' AND dispatch.failed_at IS NOT NULL
        AND reservation.status = 'released'
        AND NOT EXISTS (SELECT 1 FROM ${verificationMessageDispatches} AS newer WHERE newer.verification_id = dispatch.verification_id AND newer.kind = dispatch.kind AND newer.generation > dispatch.generation)
    ))
    AND COALESCE(${verifications.metadata}->>'reason', '') IN (${sql.join(
      RETRYABLE_VERIFICATION_REASONS.map((reason) => sql`${reason}`),
      sql`, `,
    )})`;
}

function capacityRecoveryScope(orgId: string) {
  return and(
    eq(verifications.orgId, orgId),
    eq(orders.isTest, false),
    sql`${orders.externalOrderId} NOT LIKE ${SYNTHETIC_TEST_ORDER_ID_PREFIX + '%'}`,
  );
}

/**
 * Converts a Meta webhook Unix-epoch string (seconds) to an ISO-8601 string.
 * Falls back to the current server time when the input is missing or invalid.
 */
function toIsoTimestamp(epochSeconds?: string): string {
  if (epochSeconds) {
    const ms = Number(epochSeconds) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * SET fields that move a verification to `no_whatsapp` when the provider
 * reports its customer number undeliverable.
 *
 * Each field is a CASE on "nothing was delivered or read yet": a receipt that
 * proves the customer did get a message outranks a late or out-of-order
 * undeliverable report, so such a row keeps its status, its metadata and an
 * empty `no_whatsapp_at`. `no_whatsapp_at` is written once and never moved.
 * The status the row reaches is what the caller reads back to know whether
 * this write made the transition.
 */
export function buildNoWhatsappPayload(
  eventTs: string,
  failureInfo?: { code?: number | string; title?: string },
): Record<string, unknown> {
  const undelivered = sql`(${verifications.deliveredAt} IS NULL AND ${verifications.readAt} IS NULL)`;
  const code = normalizeDeliveryErrorCode(failureInfo?.code);
  const metadataPatch: Record<string, unknown> = {
    ...(code !== null ? { providerErrorCode: code } : {}),
    ...(failureInfo?.title ? { providerErrorTitle: failureInfo.title } : {}),
  };
  return {
    status: sql`CASE WHEN ${undelivered} THEN 'no_whatsapp'::verification_status ELSE ${verifications.status} END`,
    noWhatsappAt: sql`CASE WHEN ${undelivered} THEN COALESCE(${verifications.noWhatsappAt}, ${eventTs}::timestamptz) ELSE ${verifications.noWhatsappAt} END`,
    deliveryErrorCode: sql`CASE WHEN ${undelivered} THEN ${code}::text ELSE ${verifications.deliveryErrorCode} END`,
    // A failure reason left by an earlier send attempt no longer describes
    // the row, and would make it read as a retryable failure.
    metadata: sql`CASE WHEN ${undelivered} THEN (COALESCE(${verifications.metadata}, '{}'::jsonb) - 'reason' - 'kind') || ${JSON.stringify(metadataPatch)}::jsonb ELSE ${verifications.metadata} END`,
  };
}

/**
 * Build the SET payload for a lifecycle-aware status update.
 *
 * Uses COALESCE in SQL so that earlier milestone timestamps are only
 * written when they are still NULL, preserving the original event time.
 * Exported so the dispatch ledger can project a receipt onto a verification
 * inside its own transaction with exactly the same rules.
 */
export function buildVerificationLifecyclePayload(
  status: VerificationStatus,
  eventTs: string,
  now: string,
  failureInfo?: { code?: number | string; title?: string },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    status: status as typeof verifications.$inferSelect.status,
    updatedAt: now,
  };

  switch (status) {
    case 'sent':
      payload.lastSentAt = eventTs;
      payload.attempts = sql`COALESCE(${verifications.attempts}, 0) + 1`;
      break;

    case 'delivered':
      payload.deliveredAt = sql`COALESCE(${verifications.deliveredAt}, ${eventTs})`;
      break;

    case 'read':
      payload.deliveredAt = sql`COALESCE(${verifications.deliveredAt}, ${eventTs})`;
      payload.readAt = sql`COALESCE(${verifications.readAt}, ${eventTs})`;
      break;

    case 'confirmed':
      payload.deliveredAt = sql`COALESCE(${verifications.deliveredAt}, ${eventTs})`;
      payload.readAt = sql`COALESCE(${verifications.readAt}, ${eventTs})`;
      payload.confirmedAt = eventTs;
      break;

    case 'canceled':
      payload.deliveredAt = sql`COALESCE(${verifications.deliveredAt}, ${eventTs})`;
      payload.readAt = sql`COALESCE(${verifications.readAt}, ${eventTs})`;
      payload.canceledAt = eventTs;
      break;

    // The customer confirmed; the order is confirmed only once the deposit
    // is settled, so `confirmed_at` stays empty until then.
    case 'awaiting_deposit':
      payload.deliveredAt = sql`COALESCE(${verifications.deliveredAt}, ${eventTs})`;
      payload.readAt = sql`COALESCE(${verifications.readAt}, ${eventTs})`;
      break;

    case 'no_reply':
      payload.noReplyAt = eventTs;
      break;

    case 'failed': {
      if (classifyDeliveryFailure(failureInfo?.code) === 'no_whatsapp') {
        Object.assign(payload, buildNoWhatsappPayload(eventTs, failureInfo));
        break;
      }
      // Mirrors the reason the prepaid-credit projection already writes
      // (verification-message-dispatches.repository.ts) so both accounting
      // modes land on the same, already-retryable taxonomy entry instead of
      // leaving `metadata.reason` NULL for WhatsApp-reported delivery
      // failures. The provider's own code/title ride along for triage.
      const metadataPatch: Record<string, unknown> = {
        reason: 'provider_delivery_failed',
      };
      if (failureInfo?.code !== undefined) {
        metadataPatch.providerErrorCode = failureInfo.code;
      }
      if (failureInfo?.title) {
        metadataPatch.providerErrorTitle = failureInfo.title;
      }
      payload.metadata = sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify(metadataPatch)}::jsonb`;
      break;
    }

    default:
      break;
  }

  return payload;
}

/** No change request of this verification is open. */
export function noOpenChangeRequest() {
  return sql`NOT EXISTS (
    SELECT 1 FROM verification_change_requests open_change_request
    WHERE open_change_request.verification_id = ${verifications.id}
      AND open_change_request.status = 'open'
  )`;
}

/**
 * A capacity-recovery handoff that never reached the send path: reopened
 * (`capacity_resumed_at`) before `olderThan`, still pending and unsent, no
 * send scheduled after `olderThan`, and no live initial dispatch (the same
 * states as the `dispatch_one_active_generation` index).
 */
function strandedCapacityResume(olderThan: string) {
  return sql`${verifications.status} = 'pending'
    AND ${verifications.lastSentAt} IS NULL
    AND ${verifications.merchantCanceledAt} IS NULL
    AND (${verifications.metadata}->>'capacity_resumed_at')::timestamptz < ${olderThan}::timestamptz
    AND (${verifications.nextRetryAt} IS NULL OR ${verifications.nextRetryAt} < ${olderThan}::timestamptz)
    AND NOT EXISTS (
      SELECT 1 FROM ${verificationMessageDispatches} AS dispatch
      WHERE dispatch.verification_id = ${verifications.id}
        AND dispatch.org_id = ${verifications.orgId}
        AND dispatch.kind = 'initial'
        AND (dispatch.state IN ('ready', 'sending', 'outcome_unknown')
          OR (dispatch.state = 'accepted' AND dispatch.failed_at IS NULL))
    )`;
}

@Injectable()
export class VerificationsRepository {
  constructor(
    @Inject(DRIZZLE) private db: PostgresJsDatabase<typeof schema>,
    private readonly depositConfig?: ConfigService,
  ) {}

  /**
   * Ends a store's open verifications when it uninstalls, so nothing sends
   * for it again, before or after a reinstall. Unsent rows (`pending`,
   * `blocked`) become `failed`; rows awaiting a reply become `expired`. Both
   * carry `store_uninstalled`, which no retry or recovery path reopens.
   * Final rows are untouched, and a second call changes nothing.
   */
  async closeOpenForUninstalledStore(
    orgId: string,
    integrationId: string,
    closedAt = new Date().toISOString(),
  ): Promise<{ failed: number; expired: number }> {
    const unsent = UNINSTALL_UNSENT_STATUSES.map((status) => sql`${status}`);
    const rows = await this.db
      .update(verifications)
      .set({
        status: sql`CASE WHEN ${verifications.status} IN (${sql.join(unsent, sql`, `)})
          THEN 'failed' ELSE 'expired' END::verification_status`,
        nextRetryAt: null,
        metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify(
          {
            reason: STORE_UNINSTALLED_REASON,
            closed_at: closedAt,
          },
        )}::jsonb`,
        updatedAt: closedAt,
      })
      .where(
        and(
          eq(verifications.orgId, orgId),
          inArray(verifications.status, [
            ...UNINSTALL_UNSENT_STATUSES,
            ...UNINSTALL_AWAITING_REPLY_STATUSES,
          ]),
          inArray(
            verifications.orderId,
            this.db
              .select({ id: orders.id })
              .from(orders)
              .where(
                and(
                  eq(orders.orgId, orgId),
                  eq(orders.integrationId, integrationId),
                ),
              ),
          ),
        ),
      )
      .returning({ status: verifications.status });
    return {
      failed: rows.filter((row) => row.status === 'failed').length,
      expired: rows.filter((row) => row.status === 'expired').length,
    };
  }

  async getFunnelCountsByOrgAndPeriod(
    orgId: string,
    startAt: string,
    endAt: string,
  ): Promise<{
    total: number;
    inProgress: number;
    needsAttention: number;
    pending: number;
    failed: number;
    awaitingReply: number;
    confirmed: number;
    canceled: number;
    customerCanceled: number;
    sent: number;
    delivered: number;
    read: number;
    followUpsSent: number;
    confirmationRateSent: number;
    confirmationRateConfirmed: number;
  }> {
    const eligibleForRate = confirmationRateEligibleSql();
    const [row] = await this.db
      .select({
        total: sql<number>`count(*)::int`,
        // Rolled up here so both dashboards read one definition of "still
        // moving" and "needs me", instead of each summing statuses its own way.
        inProgress: sql<number>`count(CASE WHEN ${verifications.status} IN ('pending', 'sent', 'delivered', 'read', 'awaiting_deposit') THEN 1 END)::int`,
        needsAttention: sql<number>`count(CASE WHEN ${verifications.status} IN ('failed', 'expired', 'no_reply', 'no_whatsapp', 'on_hold') THEN 1 END)::int`,
        pending: sql<number>`count(CASE WHEN ${verifications.status} = 'pending' THEN 1 END)::int`,
        failed: sql<number>`count(CASE WHEN ${verifications.status} = 'failed' THEN 1 END)::int`,
        awaitingReply: sql<number>`count(CASE WHEN ${verifications.status} IN ('sent', 'delivered', 'read', 'no_reply') THEN 1 END)::int`,
        sent: sql<number>`count(${verifications.lastSentAt})::int`,
        confirmationRateSent: sql<number>`count(*) FILTER (WHERE ${eligibleForRate})::int`,
        confirmationRateConfirmed: sql<number>`count(*) FILTER (WHERE ${eligibleForRate} AND ${verifications.confirmedAt} IS NOT NULL)::int`,
        delivered: sql<number>`count(${verifications.deliveredAt})::int`,
        read: sql<number>`count(${verifications.readAt})::int`,
        confirmed: sql<number>`count(${verifications.confirmedAt})::int`,
        canceled: sql<number>`count(${verifications.canceledAt})::int`,
        customerCanceled: sql<number>`count(CASE WHEN ${verifications.canceledAt} IS NOT NULL AND (${verifications.cancellationSource} IS NULL OR ${verifications.cancellationSource} = 'customer') THEN 1 END)::int`,
        followUpsSent: sql<number>`COALESCE(sum(${verifications.followUpAttempts}), 0)::int`,
      })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, startAt),
          lt(verifications.createdAt, endAt),
          this.excludesTestOrders(),
        ),
      );

    return {
      total: row?.total ?? 0,
      inProgress: row?.inProgress ?? 0,
      needsAttention: row?.needsAttention ?? 0,
      pending: row?.pending ?? 0,
      failed: row?.failed ?? 0,
      awaitingReply: row?.awaitingReply ?? 0,
      sent: row?.sent ?? 0,
      confirmationRateSent: row?.confirmationRateSent ?? 0,
      confirmationRateConfirmed: row?.confirmationRateConfirmed ?? 0,
      delivered: row?.delivered ?? 0,
      read: row?.read ?? 0,
      confirmed: row?.confirmed ?? 0,
      canceled: row?.canceled ?? 0,
      customerCanceled: row?.customerCanceled ?? 0,
      followUpsSent: row?.followUpsSent ?? 0,
    };
  }

  /**
   * Real confirmations since a point in time, for the business-outcome upgrade
   * prompt ("Akeed confirmed 19 orders worth X"). Test orders never count.
   */
  async getConfirmedTotalsByOrgSince(
    orgId: string,
    startAt: string,
  ): Promise<{ count: number; value: string }> {
    const [row] = await this.db
      .select({
        count: sql<number>`count(*)::int`,
        value: sql<string>`COALESCE(sum(${orders.totalPrice}), 0)::text`,
      })
      .from(verifications)
      .innerJoin(orders, eq(verifications.orderId, orders.id))
      .where(
        and(
          eq(verifications.orgId, orgId),
          eq(orders.isTest, false),
          gte(verifications.confirmedAt, startAt),
        ),
      );
    return { count: row?.count ?? 0, value: row?.value ?? '0' };
  }

  /** Dashboard metrics describe real orders; test sends are not business. */
  private excludesTestOrders() {
    return sql`NOT EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${verifications.orderId} AND ${orders.isTest} = true)`;
  }

  async create(data: typeof verifications.$inferInsert) {
    const [result] = await this.db
      .insert(verifications)
      .values(data)
      .returning();
    return result;
  }

  async createForOrderIfAbsent(data: typeof verifications.$inferInsert) {
    const [created] = await this.db
      .insert(verifications)
      .values(data)
      .onConflictDoNothing({ target: verifications.orderId })
      .returning();
    if (created) return { verification: created, created: true };
    const existing = await this.findByOrderId(data.orderId);
    if (!existing) {
      throw new Error('Verification conflict winner could not be reloaded');
    }
    return { verification: existing, created: false };
  }

  /**
   * With `capacityResume`, the row is marked as handed over by capacity
   * recovery (`capacity_resumed_at`, and the reason it waited for in
   * `blocked_reason`), so a handoff interrupted before the send or the job
   * existed can be found and blocked again (`returnStrandedCapacityResumes`).
   * Any other reopen clears that mark.
   */
  async reopenRetryableInitialFailure(
    id: string,
    orgId: string,
    options: { capacityResume?: boolean } = {},
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const cleared = sql`COALESCE(${verifications.metadata}, '{}'::jsonb) - 'reason' - 'kind' - 'capacity_resumed_at' - 'blocked_reason'`;
    const rows = await this.db
      .update(verifications)
      .set({
        status: 'pending',
        metadata: options.capacityResume
          ? sql`(${cleared}) || jsonb_build_object('capacity_resumed_at', ${now}::text, 'blocked_reason', ${verifications.metadata}->>'reason')`
          : cleared,
        updatedAt: now,
      })
      .where(
        and(
          eq(verifications.id, id),
          eq(verifications.orgId, orgId),
          retryableInitialFailureWhere(),
        ),
      )
      .returning({ id: verifications.id });
    return rows.length === 1;
  }

  async findByOrderId(id: string) {
    return await this.db.query.verifications.findFirst({
      where: eq(verifications.orderId, id),
    });
  }

  async findById(verificationId: string) {
    return await this.db.query.verifications.findFirst({
      where: eq(verifications.id, verificationId),
    });
  }

  /**
   * Find a verification by the provider message id of its most recent outbound
   * message.
   *
   * Used to resolve a customer reply that carries no verification id of its own
   * — a free-text answer — via the `context.id` wamid of the template it
   * replies to.
   */
  async findByWaMessageId(wamid: string) {
    return await this.db.query.verifications.findFirst({
      where: eq(verifications.waMessageId, wamid),
    });
  }

  /** Poll only state, and hydrate a row only once it leaves the watched state. */
  async completedProgress(
    orgId: string,
    ids: string[],
    kind: 'capacity' | 'deposits',
  ) {
    if (!ids.length) return [];
    const changed =
      kind === 'capacity'
        ? sql`${verifications.status} <> 'blocked'`
        : sql`NOT EXISTS (
        SELECT 1 FROM ${verificationDeposits} d
        WHERE d.org_id = ${verifications.orgId} AND d.verification_id = ${verifications.id}
          AND (d.confirmation_cycle = ${verifications.confirmationCycle} OR d.state = 'received')
          AND d.state IN ('received','waived') AND d.store_sync_state = 'pending'
      )`;
    const rows = await this.db
      .select({ id: verifications.id })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          inArray(verifications.id, ids),
          changed,
        ),
      );
    return rows.map((row) => row.id);
  }

  async findByOrg(
    orgId: string,
    statuses?: VerificationStatus[],
    period?: { startAt: string; endAt: string },
    opts?: {
      cursor?: { createdAt: string; id: string };
      limit?: number;
      importBatchId?: string;
    } & VerificationListRefinement,
  ) {
    const limit = opts?.limit ?? 50;

    const conditions = this.buildOrgListConditions(
      orgId,
      statuses,
      period,
      opts?.importBatchId,
      opts,
    );

    if (opts?.verificationIds) {
      conditions.push(inArray(verifications.id, opts.verificationIds));
    }
    if (opts?.cursor) {
      conditions.push(
        or(
          lt(verifications.createdAt, opts.cursor.createdAt),
          and(
            sql`${verifications.createdAt} = ${opts.cursor.createdAt}`,
            lt(verifications.id, opts.cursor.id),
          ),
        ),
      );
    }

    // Check the actual order content in Postgres. A status, permissions or
    // receipt change must still be returned even if the order did not change.
    const known = opts?.knownDetails;
    const version = sql<string>`md5(jsonb_build_array(${orders.id},${orders.lineItems},${orders.shippingAddress})::text)`;
    const reuse =
      known && known !== 'initial'
        ? sql<boolean>`${version} = ANY(string_to_array(${known}, ','))`
        : sql<boolean>`false`;
    const rows = await this.db.query.verifications.findMany({
      columns: {
        id: true,
        orderId: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        metadata: true,
        lastSentAt: true,
        nextRetryAt: true,
        deliveredAt: true,
        readAt: true,
        confirmedAt: true,
        canceledAt: true,
        expiredAt: true,
        noReplyAt: true,
        noWhatsappAt: true,
        followUpAttempts: true,
        followUpSentAt: true,
        autoCancelExcludedAt: true,
        confirmationCycle: true,
        confirmationSource: true,
        cancellationSource: true,
        deliveryErrorCode: true,
        duplicateOfOrderId: true,
      },
      where: and(...conditions),
      ...(opts?.withActionReason
        ? {
            extras: {
              actionReason: needsActionReasonSql(
                Boolean(this.depositConfig),
              ).as('action_reason'),
            },
          }
        : {}),
      with: {
        order: {
          columns: {
            orgId: true,
            integrationId: true,
            externalOrderId: true,
            orderNumber: true,
            customerName: true,
            customerPhone: true,
            totalPrice: true,
            currency: true,
            shippingRegion: true,
            isTest: true,
          },
          extras: {
            lineItems: sql<
              OrderLineItem[] | null
            >`CASE WHEN ${reuse} THEN NULL ELSE ${orders.lineItems} END`.as(
              'detail_lines',
            ),
            shippingAddress: sql<
              string | null
            >`CASE WHEN ${reuse} THEN NULL ELSE ${orders.shippingAddress} END`.as(
              'detail_address',
            ),
            ...(known
              ? {
                  detailsVersion: version.as('details_version'),
                  reuseDetails: reuse.as('reuse_details'),
                }
              : {}),
          },
        },
      },
      orderBy: (verifications, { desc }) => [
        desc(verifications.createdAt),
        desc(verifications.id),
      ],
      limit,
    });
    // Drizzle cannot infer the conditional actionReason extra.
    const result: Array<
      (typeof rows)[number] & { actionReason?: NeedsActionReason | null }
    > = rows;
    return result;
  }

  /**
   * Count the verifications a `findByOrg` call would return, ignoring the
   * cursor.
   *
   * Shares `buildOrgListConditions` with the list query so the total the
   * dashboard shows can never describe a different filter than the rows.
   */
  async countByOrg(
    orgId: string,
    statuses?: VerificationStatus[],
    period?: { startAt: string; endAt: string },
    importBatchId?: string,
    refinement?: VerificationListRefinement,
  ): Promise<number> {
    const [row] = await this.db
      .select({ value: sql<number>`count(*)::int` })
      .from(verifications)
      .where(
        and(
          ...this.buildOrgListConditions(
            orgId,
            statuses,
            period,
            importBatchId,
            refinement,
          ),
        ),
      );

    return row?.value ?? 0;
  }

  /**
   * How many of the period's verifications wait on the merchant for one
   * reason. Null when the reason cannot occur (deposits switched off).
   */
  async countNeedsActionReason(
    orgId: string,
    period: { startAt: string; endAt: string },
    onlyReason: NeedsActionReasonFilter,
  ): Promise<number | null> {
    if (!this.depositConfig) return null;
    const reason = needsActionReasonSql(true);
    const [row] = await this.db
      .select({ value: sql<number>`count(*)::int` })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, period.startAt),
          lt(verifications.createdAt, period.endAt),
          sql`${reason} = ${onlyReason}`,
        ),
      );
    return row?.value ?? 0;
  }

  /**
   * Row counts for every confirmations tab in one scan.
   *
   * Built from the same conditions as the list (search excluded), so each
   * count is exactly the `total_count` that tab's first page would report.
   */
  async countByTab(
    orgId: string,
    period: { startAt: string; endAt: string },
    importBatchId?: string,
  ): Promise<
    Record<Exclude<VerificationListTab, 'all'>, number> & { all: number }
  > {
    const reason = needsActionReasonSql(Boolean(this.depositConfig));
    const [row] = await this.db
      .select({
        all: sql<number>`count(*)::int`,
        needsAction: sql<number>`count(*) FILTER (WHERE ${reason} IS NOT NULL)::int`,
        confirmed: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'confirmed')::int`,
        canceled: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'canceled')::int`,
        failed: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'failed')::int`,
        noWhatsapp: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'no_whatsapp')::int`,
        changeRequested: sql<number>`count(*) FILTER (WHERE ${openChangeRequestSql()})::int`,
      })
      .from(verifications)
      .where(
        and(
          ...this.buildOrgListConditions(
            orgId,
            undefined,
            period,
            importBatchId,
          ),
        ),
      );

    return {
      all: row?.all ?? 0,
      needs_action: row?.needsAction ?? 0,
      confirmed: row?.confirmed ?? 0,
      canceled: row?.canceled ?? 0,
      failed: row?.failed ?? 0,
      no_whatsapp: row?.noWhatsapp ?? 0,
      change_requested: row?.changeRequested ?? 0,
    };
  }

  /**
   * Real orders a customer confirmed on WhatsApp, across every tenant and
   * source. An order counts once, even if it was later canceled.
   */
  async countCustomerConfirmedProductionOrders(): Promise<number> {
    const [row] = await this.db
      .select({
        // Stores whose data was deleted still count.
        count: sql<number>`(count(DISTINCT ${verifications.orderId}) + ${deletedStoreConfirmationsSum})::int`,
      })
      .from(verifications)
      .innerJoin(orders, eq(verifications.orderId, orders.id))
      .where(
        and(
          sql`${verifications.confirmedAt} IS NOT NULL`,
          // NULL is a customer confirmation recorded before the column existed.
          sql`${verifications.confirmationSource} IS DISTINCT FROM 'merchant_manual'`,
          eq(orders.isTest, false),
          sql`${orders.externalOrderId} NOT LIKE ${`${SYNTHETIC_TEST_ORDER_ID_PREFIX}%`}`,
        ),
      );
    return row?.count ?? 0;
  }

  /**
   * Everything the embedded dashboard counts, in one aggregate over the
   * period's real (non-test) verifications.
   *
   * The funnel uses recorded sends. The confirmation KPI uses eligible sends.
   */
  async getOverviewCounts(
    orgId: string,
    period: { startAt: string; endAt: string },
  ): Promise<OverviewCounts & { needsAction: number; savedOrders: number }> {
    const reason = needsActionReasonSql(Boolean(this.depositConfig));
    const eligibleForRate = confirmationRateEligibleSql();
    const wasSent = sql`${verifications.lastSentAt} IS NOT NULL`;
    const customerCanceled = sql`${verifications.canceledAt} IS NOT NULL AND (${verifications.cancellationSource} IS NULL OR ${verifications.cancellationSource} = 'customer')`;
    // Every order canceled through Akeed, whoever decided; an order the
    // merchant canceled in the store itself was not stopped by Akeed.
    const savedByAkeed = sql`${verifications.canceledAt} IS NOT NULL AND ${verifications.cancellationSource} IS DISTINCT FROM 'store'`;
    const [row] = await this.db
      .select({
        sent: sql<number>`count(${verifications.lastSentAt})::int`,
        confirmationRateSent: sql<number>`count(*) FILTER (WHERE ${eligibleForRate})::int`,
        confirmationRateConfirmed: sql<number>`count(*) FILTER (WHERE ${eligibleForRate} AND ${verifications.confirmedAt} IS NOT NULL)::int`,
        delivered: sql<number>`count(*) FILTER (WHERE ${wasSent} AND ${verifications.deliveredAt} IS NOT NULL)::int`,
        read: sql<number>`count(*) FILTER (WHERE ${wasSent} AND ${verifications.readAt} IS NOT NULL)::int`,
        confirmed: sql<number>`count(${verifications.confirmedAt})::int`,
        customerConfirmedAfterSend: sql<number>`count(*) FILTER (WHERE ${wasSent} AND ${verifications.confirmedAt} IS NOT NULL AND ${verifications.confirmationSource} IS DISTINCT FROM 'merchant_manual')::int`,
        manualConfirmed: sql<number>`count(*) FILTER (WHERE ${verifications.confirmedAt} IS NOT NULL AND ${verifications.confirmationSource} = 'merchant_manual')::int`,
        customerCanceled: sql<number>`count(*) FILTER (WHERE ${customerCanceled})::int`,
        customerCanceledAfterSend: sql<number>`count(*) FILTER (WHERE ${wasSent} AND ${customerCanceled})::int`,
        needsAction: sql<number>`count(*) FILTER (WHERE ${reason} IS NOT NULL)::int`,
        savedOrders: sql<number>`count(*) FILTER (WHERE ${savedByAkeed})::int`,
      })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, period.startAt),
          lt(verifications.createdAt, period.endAt),
          this.excludesTestOrders(),
        ),
      );

    return {
      sent: row?.sent ?? 0,
      confirmationRateSent: row?.confirmationRateSent ?? 0,
      confirmationRateConfirmed: row?.confirmationRateConfirmed ?? 0,
      delivered: row?.delivered ?? 0,
      read: row?.read ?? 0,
      confirmed: row?.confirmed ?? 0,
      customerConfirmedAfterSend: row?.customerConfirmedAfterSend ?? 0,
      manualConfirmed: row?.manualConfirmed ?? 0,
      customerCanceled: row?.customerCanceled ?? 0,
      customerCanceledAfterSend: row?.customerCanceledAfterSend ?? 0,
      needsAction: row?.needsAction ?? 0,
      savedOrders: row?.savedOrders ?? 0,
    };
  }

  /**
   * How long customers took to answer, over the period's real orders.
   *
   * Measured from the first message (`last_sent_at` is not moved by a
   * reminder) to the customer's own confirm or cancel; merchant decisions are
   * not replies and are left out.
   */
  async getReplyTiming(
    orgId: string,
    period: { startAt: string; endAt: string },
  ): Promise<{ medianSeconds: number | null; replies: number }> {
    const depositConfirmedAt = this.depositConfig
      ? sql`(SELECT max(d.customer_confirmed_at)
      FROM verification_deposits d WHERE d.verification_id = ${verifications.id}
        AND d.org_id = ${verifications.orgId} AND d.confirmation_cycle = ${verifications.confirmationCycle})`
      : sql`NULL`;
    const repliedAt = sql`COALESCE(${depositConfirmedAt}, ${verifications.confirmedAt}, ${verifications.canceledAt})`;
    const seconds = sql`EXTRACT(EPOCH FROM (${repliedAt} - ${verifications.lastSentAt}))`;
    const [row] = await this.db
      .select({
        medianSeconds: sql<
          number | null
        >`(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${seconds}))::float8`,
        replies: sql<number>`count(*)::int`,
      })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, period.startAt),
          lt(verifications.createdAt, period.endAt),
          sql`${verifications.lastSentAt} IS NOT NULL`,
          sql`${repliedAt} >= ${verifications.lastSentAt}`,
          sql`(
            (${depositConfirmedAt} IS NOT NULL AND ${verifications.confirmationSource} = 'customer')
            OR (${verifications.confirmedAt} IS NOT NULL AND ${verifications.confirmationSource} IS DISTINCT FROM 'merchant_manual')
            OR (${verifications.canceledAt} IS NOT NULL AND (${verifications.cancellationSource} IS NULL OR ${verifications.cancellationSource} = 'customer'))
          )`,
          this.excludesTestOrders(),
        ),
      );

    return {
      medianSeconds:
        row?.medianSeconds === null || row?.medianSeconds === undefined
          ? null
          : Number(row.medianSeconds),
      replies: row?.replies ?? 0,
    };
  }

  /**
   * How each phone's real orders with this org ended, for the customer's
   * track record on the confirmations list. One grouped read for a whole page
   * of rows; a phone with no real orders has no row.
   */
  async getCustomerHistoryByPhones(
    orgId: string,
    phones: string[],
  ): Promise<CustomerHistoryRow[]> {
    if (phones.length === 0) return [];
    return this.db
      .select({
        phone: orders.customerPhone,
        orders: sql<number>`count(*)::int`,
        confirmed: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'confirmed')::int`,
        canceled: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'canceled')::int`,
        noReply: sql<number>`count(*) FILTER (WHERE ${verifications.status} = 'no_reply')::int`,
      })
      .from(orders)
      .innerJoin(
        verifications,
        and(
          eq(verifications.orderId, orders.id),
          eq(verifications.orgId, orders.orgId),
        ),
      )
      .where(
        and(
          eq(orders.orgId, orgId),
          inArray(orders.customerPhone, phones),
          eq(orders.isTest, false),
          sql`${orders.externalOrderId} NOT LIKE 'akeed-test-%'`,
        ),
      )
      .groupBy(orders.customerPhone);
  }

  /**
   * The rows a confirmations export contains, newest first.
   *
   * Filtered by the same conditions as the list, so the file holds what the
   * merchant is looking at. Test orders are left out: the file is handed to a
   * courier. The caller passes `limit + 1` to learn whether the cap was hit.
   */
  async findForExport(
    orgId: string,
    period: { startAt: string; endAt: string },
    refinement: Pick<VerificationListRefinement, 'tab' | 'searchDigits'> & {
      importBatchId?: string;
    },
    limit: number,
  ): Promise<VerificationExportRow[]> {
    return (
      this.db
        .select({
          orderNumber: orders.orderNumber,
          customerName: orders.customerName,
          customerPhone: orders.customerPhone,
          totalPrice: orders.totalPrice,
          currency: orders.currency,
          shippingRegion: orders.shippingRegion,
          shippingAddress: orders.shippingAddress,
          lineItems: orders.lineItems,
          status: verifications.status,
          createdAt: verifications.createdAt,
          confirmedAt: verifications.confirmedAt,
          canceledAt: verifications.canceledAt,
          shippingStatus: verificationShippingNotifications.status,
          shippingReasonCode: verificationShippingNotifications.reasonCode,
          shippingReply: verificationShippingNotifications.customerReply,
          shippingReplyResolvedAt:
            verificationShippingNotifications.needsActionResolvedAt,
        })
        .from(verifications)
        .innerJoin(
          orders,
          and(
            eq(orders.id, verifications.orderId),
            eq(orders.orgId, verifications.orgId),
          ),
        )
        // At most one row: the record is unique per verification and stage.
        .leftJoin(
          verificationShippingNotifications,
          and(
            eq(
              verificationShippingNotifications.verificationId,
              verifications.id,
            ),
            eq(verificationShippingNotifications.orgId, verifications.orgId),
            eq(verificationShippingNotifications.stage, 'shipped'),
          ),
        )
        .where(
          and(
            ...this.buildOrgListConditions(
              orgId,
              undefined,
              period,
              refinement.importBatchId,
              refinement,
            ),
            eq(orders.isTest, false),
            sql`${orders.externalOrderId} NOT LIKE 'akeed-test-%'`,
          ),
        )
        .orderBy(desc(verifications.createdAt), desc(verifications.id))
        .limit(limit)
    );
  }

  /**
   * Value of the period's confirmed real orders, one bucket per currency,
   * largest first. Summed in SQL; amounts come back as exact decimal strings.
   */
  getConfirmedValueByCurrency(
    orgId: string,
    period: { startAt: string; endAt: string },
  ): Promise<Array<{ currency: string; amount: string }>> {
    return this.getValueByCurrency(
      orgId,
      period,
      sql`${verifications.confirmedAt} IS NOT NULL`,
    );
  }

  /**
   * Value of the period's real orders the customer canceled, one bucket per
   * currency, largest first. Same rule as `customerCanceled` in
   * `getOverviewCounts`, so the amount describes the orders the count counts.
   */
  getCanceledValueByCurrency(
    orgId: string,
    period: { startAt: string; endAt: string },
  ): Promise<Array<{ currency: string; amount: string }>> {
    return this.getValueByCurrency(
      orgId,
      period,
      sql`${verifications.canceledAt} IS NOT NULL AND (${verifications.cancellationSource} IS NULL OR ${verifications.cancellationSource} = 'customer')`,
    );
  }

  private async getValueByCurrency(
    orgId: string,
    period: { startAt: string; endAt: string },
    outcome: SQL,
  ): Promise<Array<{ currency: string; amount: string }>> {
    const total = sql<string>`COALESCE(sum(${orders.totalPrice}), 0)`;
    const rows = await this.db
      .select({
        currency: sql<string>`COALESCE(${orders.currency}, '')`,
        amount: sql<string>`${total}::text`,
      })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, period.startAt),
          lt(verifications.createdAt, period.endAt),
          outcome,
          eq(orders.isTest, false),
          sql`${orders.externalOrderId} NOT LIKE 'akeed-test-%'`,
        ),
      )
      .groupBy(sql`COALESCE(${orders.currency}, '')`)
      .orderBy(desc(total));

    return rows.filter((row) => row.currency !== '');
  }

  /** The period's highest-value orders that need the merchant, for the dashboard card. */
  async findNeedsActionTop(
    orgId: string,
    period: { startAt: string; endAt: string },
    limit: number,
    onlyReason?: NeedsActionReasonFilter,
  ): Promise<NeedsActionRow[]> {
    const reason = needsActionReasonSql(Boolean(this.depositConfig));
    return this.db
      .select({
        id: verifications.id,
        orderId: verifications.orderId,
        status: verifications.status,
        actionReason: reason,
        metadata: verifications.metadata,
        duplicateOfOrderId: verifications.duplicateOfOrderId,
        createdAt: verifications.createdAt,
        updatedAt: verifications.updatedAt,
        lastSentAt: verifications.lastSentAt,
        deliveredAt: verifications.deliveredAt,
        readAt: verifications.readAt,
        followUpSentAt: verifications.followUpSentAt,
        noReplyAt: verifications.noReplyAt,
        noWhatsappAt: verifications.noWhatsappAt,
        order: {
          orgId: orders.orgId,
          integrationId: orders.integrationId,
          externalOrderId: orders.externalOrderId,
          orderNumber: orders.orderNumber,
          customerName: orders.customerName,
          customerPhone: orders.customerPhone,
          totalPrice: orders.totalPrice,
          currency: orders.currency,
          isTest: orders.isTest,
        },
      })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          eq(verifications.orgId, orgId),
          gte(verifications.createdAt, period.startAt),
          lt(verifications.createdAt, period.endAt),
          onlyReason
            ? sql`${reason} = ${onlyReason}`
            : sql`${reason} IS NOT NULL`,
        ),
      )
      .orderBy(
        sql`${orders.totalPrice} DESC NULLS LAST`,
        desc(verifications.createdAt),
        desc(verifications.id),
      )
      .limit(limit);
  }

  /**
   * Org + date-range + status filter shared by the list and count queries.
   *
   * The tab and search predicates live here too, rather than in `findByOrg`:
   * both the row query and `countByOrg` read this list, so a filter added here
   * keeps `total_count` describing the same set as the rows it is reported
   * alongside.
   */
  private buildOrgListConditions(
    orgId: string,
    statuses?: VerificationStatus[],
    period?: { startAt: string; endAt: string },
    importBatchId?: string,
    refinement?: VerificationListRefinement,
  ) {
    return [
      eq(verifications.orgId, orgId),
      importBatchId
        ? importBatchRowExists(orgId, importBatchId, verifications.orderId)
        : undefined,
      period ? gte(verifications.createdAt, period.startAt) : undefined,
      period ? lt(verifications.createdAt, period.endAt) : undefined,
      statuses && statuses.length > 0
        ? inArray(verifications.status, statuses)
        : undefined,
      refinement?.tab
        ? tabCondition(refinement.tab, Boolean(this.depositConfig))
        : undefined,
      refinement?.searchDigits
        ? orderSearchCondition(orgId, refinement.searchDigits)
        : undefined,
      refinement?.reason
        ? sql`${needsActionReasonSql(Boolean(this.depositConfig))} = ${refinement.reason}`
        : undefined,
    ].filter(Boolean);
  }

  /**
   * Update a verification by its primary key.
   *
   * - Sets the lifecycle timestamp column that corresponds to the target status.
   * - Backfills earlier milestone timestamps when a later milestone arrives
   *   (e.g. `read` implies `delivered`; `confirmed`/`canceled` imply both).
   * - Refuses to overwrite terminal statuses (`confirmed` / `canceled`).
   * - Writes `last_sent_at` and increments `attempts` when status is `sent`.
   * - Allows customer button replies (confirmed/canceled) to override `no_reply`.
   * - Accepts optional extra fields to merge into the SET payload.
   */
  async updateStatus(
    id: string,
    status: VerificationStatus,
    waMessageId?: string,
    eventTimestamp?: string,
    extraUpdates?: Record<string, unknown>,
    failureInfo?: { code?: number | string; title?: string },
    expectedConfirmationCycle?: number,
    /**
     * A customer's Confirm on an order that asks for a deposit: the order
     * moves to `awaiting_deposit` and the deposit record is opened in the
     * same transaction. Used only when it was computed for the expected cycle.
     */
    deposit?: DepositPlan,
    trustedCustomerCancellation = false,
  ) {
    const now = new Date().toISOString();
    const eventTs = toIsoTimestamp(eventTimestamp);
    const depositPlan =
      deposit &&
      status === 'confirmed' &&
      extraUpdates?.confirmationSource === 'customer' &&
      expectedConfirmationCycle !== undefined &&
      deposit.confirmationCycle === expectedConfirmationCycle &&
      deposit.verificationId === id
        ? deposit
        : undefined;

    const setPayload = buildVerificationLifecyclePayload(
      depositPlan ? 'awaiting_deposit' : status,
      eventTs,
      now,
      failureInfo,
    );
    if (waMessageId !== undefined) {
      setPayload.waMessageId = waMessageId;
    }
    if (extraUpdates) {
      Object.assign(setPayload, extraUpdates);
    }

    // For confirmed/canceled (customer replies), also allow overriding
    // no_reply and no_whatsapp: the customer answered after all.
    const isCustomerReply = status === 'confirmed' || status === 'canceled';
    const customerActionEventId =
      typeof extraUpdates?.customerActionEventId === 'string'
        ? extraUpdates.customerActionEventId
        : '';
    const blockedStatuses = isCustomerReply
      ? TERMINAL_STATUSES
      : WEBHOOK_PROTECTED_STATUSES;

    // A customer's own answer writes its outbound webhook event in the same
    // transaction. Every other status write keeps its single statement.
    const customerAnswer =
      (status === 'confirmed' &&
        extraUpdates?.confirmationSource === 'customer') ||
      (status === 'canceled' &&
        extraUpdates?.cancellationSource === 'customer');
    if (customerAnswer) {
      return await this.db.transaction(async (tx) => {
        if (trustedCustomerCancellation && status === 'canceled') {
          await tx
            .select({ id: verifications.id })
            .from(verifications)
            .where(eq(verifications.id, id))
            .for('update');
          const [automatic] = await tx
            .select({ status: verificationAutoCancellations.status })
            .from(verificationAutoCancellations)
            .where(eq(verificationAutoCancellations.verificationId, id));
          if (
            automatic &&
            (AUTO_CANCEL_COMMITTED_STATUSES as readonly string[]).includes(
              automatic.status,
            )
          )
            return [];
        }
        const rows = await this.statusUpdate(
          tx,
          id,
          status,
          setPayload,
          blockedStatuses,
          eventTs,
          customerActionEventId,
          isCustomerReply,
          expectedConfirmationCycle,
        );
        // A deposit order is not confirmed yet: no outcome event until the
        // deposit flow confirms it.
        if (rows.length > 0 && depositPlan)
          await openDepositForConfirmInTx(tx, depositPlan, eventTs);
        else if (rows.length > 0)
          await insertOrderOutcomeWebhookEvent(tx, {
            verificationId: id,
            intent: status,
          });
        if (rows[0] && trustedCustomerCancellation && status === 'canceled')
          await queueCustomerCancellationInTx(tx, rows[0]);
        return rows;
      });
    }
    return await this.statusUpdate(
      this.db,
      id,
      status,
      setPayload,
      blockedStatuses,
      eventTs,
      customerActionEventId,
      isCustomerReply,
      expectedConfirmationCycle,
    );
  }

  private statusUpdate(
    db: Pick<PostgresJsDatabase<typeof schema>, 'update'>,
    id: string,
    status: VerificationStatus,
    setPayload: Record<string, unknown>,
    blockedStatuses: VerificationStatus[],
    eventTs: string,
    customerActionEventId: string,
    isCustomerReply: boolean,
    expectedConfirmationCycle?: number,
  ) {
    return db
      .update(verifications)
      .set(setPayload)
      .where(
        and(
          eq(verifications.id, id),
          notInArray(verifications.status, blockedStatuses),
          ...(expectedConfirmationCycle !== undefined
            ? [eq(verifications.confirmationCycle, expectedConfirmationCycle)]
            : []),
          ...(expectedConfirmationCycle !== undefined && isCustomerReply
            ? [
                sql`(${verifications.customerActionAt} IS NULL OR ${eventTs}::timestamptz > ${verifications.customerActionAt} OR (${eventTs}::timestamptz = ${verifications.customerActionAt} AND ${customerActionEventId}::text COLLATE "C" > COALESCE(${verifications.customerActionEventId}, '') COLLATE "C"))`,
              ]
            : []),
          // An open change request keeps the order awaiting the merchant. The
          // check is part of the write, so an escalation queued before the
          // request, or racing it, cannot move the order to no reply.
          status === 'no_reply' ? noOpenChangeRequest() : undefined,
          isCustomerReply || status === 'no_reply'
            ? isNull(verifications.customerOrderEditClaimId)
            : undefined,
        ),
      )
      .returning();
  }

  /**
   * Update a verification by its WhatsApp message id (wamid).
   *
   * Same lifecycle-aware semantics as `updateStatus`, but uses
   * WEBHOOK_PROTECTED_STATUSES to additionally block late delivery/read/failed
   * events from overwriting a no_reply escalation.
   */
  async updateStatusByWamid(
    wamid: string,
    status: VerificationStatus,
    eventTimestamp?: string,
    failureInfo?: { code?: number | string; title?: string },
  ) {
    const now = new Date().toISOString();
    const eventTs = toIsoTimestamp(eventTimestamp);

    const setPayload = buildVerificationLifecyclePayload(
      status,
      eventTs,
      now,
      failureInfo,
    );

    return await this.db
      .update(verifications)
      .set(setPayload)
      .where(
        and(
          eq(verifications.waMessageId, wamid),
          notInArray(verifications.status, WEBHOOK_PROTECTED_STATUSES),
        ),
      )
      .returning();
  }

  /**
   * Mark a follow-up WhatsApp message as sent.
   *
   * - Updates `followUpSentAt` to the current time.
   * - Increments `followUpAttempts` (preserving the existing count).
   * - Replaces `waMessageId` with the latest follow-up wamid (so subsequent
   *   delivery/read webhooks update this verification record).
   * - Refuses to overwrite terminal statuses (confirmed/canceled).
   */
  async markFollowUpSent(id: string, waMessageId: string) {
    const now = new Date().toISOString();
    return await this.db
      .update(verifications)
      .set({
        followUpSentAt: now,
        followUpAttempts: sql`COALESCE(${verifications.followUpAttempts}, 0) + 1`,
        waMessageId,
        updatedAt: now,
      })
      .where(
        and(
          eq(verifications.id, id),
          notInArray(verifications.status, TERMINAL_STATUSES),
        ),
      )
      .returning();
  }

  /**
   * Merge additional keys into the JSONB `metadata` column without dropping
   * existing keys. Performed in-database so concurrent updates do not clobber
   * each other.
   */
  async mergeMetadata(id: string, patch: Record<string, unknown>) {
    return await this.db
      .update(verifications)
      .set({
        metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(verifications.id, id))
      .returning();
  }

  /** Remove keys from the JSONB `metadata` column, in-database. */
  async removeMetadataKeys(id: string, keys: string[]) {
    if (keys.length === 0) return [];
    return await this.db
      .update(verifications)
      .set({
        metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) - ARRAY[${sql.join(
          keys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[]`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(verifications.id, id))
      .returning({ id: verifications.id });
  }

  /** Why one verification needs the merchant right now, or null. */
  async findNeedsActionReason(
    verificationId: string,
    orgId: string,
  ): Promise<NeedsActionReason | null> {
    const [row] = await this.db
      .select({ reason: needsActionReasonSql(Boolean(this.depositConfig)) })
      .from(verifications)
      .where(
        and(
          eq(verifications.id, verificationId),
          eq(verifications.orgId, orgId),
        ),
      )
      .limit(1);
    return row?.reason ?? null;
  }

  /**
   * Atomically mark an unanswered verification as merchant-canceled.
   *
   * The WHERE clause guards on `id + orgId` and on the row still needing the
   * merchant for a no-reply reason (the same rule the dashboard shows), so
   * concurrent calls, customer replies, or a row not yet overdue cause zero
   * rows affected.
   *
   * Returns the updated row, or null if no row matched.
   */
  async markMerchantNoReplyCanceled(
    verificationId: string,
    orgId: string,
    canceledAt: string,
    operation?: CommerceOutcomeOperationResult,
  ) {
    const now = new Date().toISOString();
    const [result] = await this.db
      .update(verifications)
      .set({
        status: 'canceled',
        canceledAt,
        merchantCanceledAt: canceledAt,
        // Read from the row being canceled, inside the guarded update, so the
        // source cannot disagree with the status the merchant acted on.
        cancellationSource: sql`CASE WHEN ${verifications.status} = 'no_whatsapp' THEN 'merchant_no_whatsapp' WHEN ${verifications.status} = 'on_hold' THEN 'merchant_duplicate' ELSE 'merchant_no_reply' END`,
        ...(operation
          ? {
              metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify({ commerceCancellation: operation })}::jsonb`,
            }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(verifications.id, verificationId),
          eq(verifications.orgId, orgId),
          inArray(verifications.status, [...NO_REPLY_CANCELLABLE_STATUSES]),
          inArray(needsActionReasonSql(Boolean(this.depositConfig)), [
            ...NO_REPLY_CANCELLABLE_REASONS,
          ]),
        ),
      )
      .returning();
    return result ?? null;
  }

  /**
   * The merchant chose to send an order held as a possible duplicate: it
   * moves to `pending`, unsent, for the normal send path. Guarded on the
   * status, so of two clicks only one reopens it. Returns false when the row
   * was no longer held.
   */
  async releaseHeld(
    verificationId: string,
    orgId: string,
    releasedBy: string,
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const rows = await this.db
      .update(verifications)
      .set({
        status: 'pending',
        metadata: sql`(COALESCE(${verifications.metadata}, '{}'::jsonb) - 'reason') || ${JSON.stringify({ hold_released_at: now, hold_released_by: releasedBy })}::jsonb`,
        updatedAt: now,
      })
      .where(
        and(
          eq(verifications.id, verificationId),
          eq(verifications.orgId, orgId),
          eq(verifications.status, 'on_hold'),
        ),
      )
      .returning({ id: verifications.id });
    return rows.length > 0;
  }

  /**
   * Puts a released order back on hold when handing it to the send path
   * failed, so the merchant can send it again. Only while it is still
   * `pending` and nothing was sent.
   */
  async returnToHold(verificationId: string, orgId: string): Promise<boolean> {
    const rows = await this.db
      .update(verifications)
      .set({
        status: 'on_hold',
        metadata: sql`(COALESCE(${verifications.metadata}, '{}'::jsonb) - 'hold_released_at' - 'hold_released_by') || jsonb_build_object('reason', 'possible_duplicate')`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(verifications.id, verificationId),
          eq(verifications.orgId, orgId),
          eq(verifications.status, 'pending'),
          isNull(verifications.lastSentAt),
          isNotNull(verifications.duplicateOfOrderId),
        ),
      )
      .returning({ id: verifications.id });
    return rows.length > 0;
  }

  /**
   * Atomically record a merchant's manual confirmation.
   *
   * Guards on `id + orgId + status` so a customer reply or a cancellation that
   * lands first wins and this affects zero rows. An order with an open change
   * request is confirmed through the change request instead, which closes it
   * in the same transaction; here it matches no row. Delivered/read are left as
   * WhatsApp reported them: the merchant confirming is not a read receipt.
   *
   * Returns the updated row, or null if no row matched.
   */
  async markMerchantConfirmed(
    verificationId: string,
    orgId: string,
    confirmedBy: string,
  ) {
    const now = new Date().toISOString();
    const [result] = await this.db
      .update(verifications)
      .set({
        status: 'confirmed',
        confirmedAt: now,
        confirmationSource: 'merchant_manual',
        metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify({ manualConfirmedBy: confirmedBy })}::jsonb`,
        updatedAt: now,
      })
      .where(
        and(
          eq(verifications.id, verificationId),
          eq(verifications.orgId, orgId),
          inArray(verifications.status, MANUALLY_CONFIRMABLE_STATUSES),
          noOpenChangeRequest(),
          isNull(verifications.customerOrderEditClaimId),
        ),
      )
      .returning();
    return result ?? null;
  }

  /**
   * Find a verification by its primary key, scoped to an organization.
   */
  async findByIdForOrg(verificationId: string, orgId: string) {
    return await this.db.query.verifications.findFirst({
      where: and(
        eq(verifications.id, verificationId),
        eq(verifications.orgId, orgId),
      ),
    });
  }

  /**
   * Update a verification by its primary key, scoped to an organization.
   *
   * When the payload changes `status`, the terminal guard applies: a customer
   * who already confirmed or canceled cannot be walked backwards by a late
   * send-failure projection. Metadata-only updates are unaffected.
   */
  /** The org's orders waiting for sending capacity, test orders excluded. */
  async countBlocked(orgId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          eq(verifications.status, 'blocked'),
          eq(verifications.orgId, orgId),
          eq(orders.isTest, false),
        ),
      );
    return row?.count ?? 0;
  }

  /**
   * A held order on this org's current source that the worker can reopen.
   * With `explicitOnly`, only orders a merchant explicitly sent count: with
   * auto-confirm off, the worker leaves automatic orders waiting.
   */
  async hasRecoverableBlockedOrder(
    orgId: string,
    integrationId: string,
    cutoff: string,
    options: { explicitOnly?: boolean } = {},
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: verifications.id })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          capacityRecoveryScope(orgId),
          eq(verifications.status, 'blocked'),
          eq(orders.integrationId, integrationId),
          gte(orders.createdAt, cutoff),
          retryableInitialFailureWhere(),
          options.explicitOnly
            ? sql`${verifications.metadata}->>'explicit_initial_send' = 'true'`
            : undefined,
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /**
   * Orgs with at least one blocked order, or a capacity handoff stranded
   * since before `strandedBefore`, for the recovery sweep.
   */
  async listOrgsWithBlocked(
    limit: number,
    strandedBefore?: string,
  ): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ orgId: verifications.orgId })
      .from(verifications)
      .where(
        strandedBefore
          ? or(
              eq(verifications.status, 'blocked'),
              strandedCapacityResume(strandedBefore),
            )
          : eq(verifications.status, 'blocked'),
      )
      .limit(limit);
    return rows.map((row) => row.orgId);
  }

  /**
   * Blocks again the orders capacity recovery reopened but never handed to
   * the send path: still `pending` and unsent, with no live initial dispatch
   * and no send scheduled after `olderThan`, and reopened before it. That is
   * a run that crashed or threw between the reopen and the send or enqueue.
   * Recovery then treats them like any other blocked order. With
   * `verificationId`, only that order. Returns how many were blocked.
   */
  async returnStrandedCapacityResumes(params: {
    orgId: string;
    olderThan: string;
    verificationId?: string;
  }): Promise<number> {
    const rows = await this.db
      .update(verifications)
      .set({
        status: 'blocked',
        metadata: sql`(COALESCE(${verifications.metadata}, '{}'::jsonb) - 'capacity_resumed_at' - 'blocked_reason') || jsonb_build_object('reason', COALESCE(${verifications.metadata}->>'blocked_reason', 'plan_limit_reached'), 'kind', 'initial')`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(verifications.orgId, params.orgId),
          params.verificationId
            ? eq(verifications.id, params.verificationId)
            : undefined,
          strandedCapacityResume(params.olderThan),
        ),
      )
      .returning({ id: verifications.id });
    return rows.length;
  }

  /**
   * The org's orders recovery may send, oldest first: every `blocked` row, and
   * the `failed` rows from before that status existed whose reason is a
   * capacity one and that never reached the provider. Test orders are never
   * resent.
   */
  async listCapacityRecoveryCandidates(params: {
    orgId: string;
    reasons: readonly string[];
    legacyFailedSince: string;
    limit: number;
    /** Only rows after this one, in the same order. */
    after?: { createdAt: string; id: string };
  }) {
    const reasonList = sql.join(
      params.reasons.map((reason) => sql`${reason}`),
      sql`, `,
    );
    return this.db
      .select({
        verificationId: verifications.id,
        orgId: verifications.orgId,
        createdAt: verifications.createdAt,
        status: verifications.status,
        reason: sql<string | null>`${verifications.metadata}->>'reason'`,
        orderId: orders.id,
        integrationId: orders.integrationId,
        orderCreatedAt: orders.createdAt,
      })
      .from(verifications)
      .innerJoin(
        orders,
        and(
          eq(orders.id, verifications.orderId),
          eq(orders.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          capacityRecoveryScope(params.orgId),
          params.after
            ? sql`(${verifications.createdAt}, ${verifications.id}) > (${params.after.createdAt}::timestamptz, ${params.after.id}::uuid)`
            : undefined,
          or(
            eq(verifications.status, 'blocked'),
            and(
              eq(verifications.status, 'failed'),
              sql`${verifications.lastSentAt} IS NULL`,
              sql`${verifications.metadata}->>'reason' IN (${reasonList})`,
              gte(verifications.createdAt, params.legacyFailedSince),
            ),
          ),
        ),
      )
      .orderBy(verifications.createdAt, verifications.id)
      .limit(params.limit);
  }

  /**
   * Moves a blocked order that recovery will not send to `failed`, keeping
   * the capacity reason it waited for. Guarded on the row still being
   * unsent and blocked (or a legacy capacity failure), so a concurrent send
   * or a merchant's own answer is never overwritten.
   */
  async markCapacityBlockUnsent(params: {
    verificationId: string;
    orgId: string;
    reason: string;
    blockedReason: string | null;
  }): Promise<boolean> {
    const rows = await this.db
      .update(verifications)
      .set({
        status: 'failed',
        metadata: sql`COALESCE(${verifications.metadata}, '{}'::jsonb) || ${JSON.stringify(
          {
            reason: params.reason,
            kind: 'initial',
            blocked_reason: params.blockedReason,
          },
        )}::jsonb`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(verifications.id, params.verificationId),
          eq(verifications.orgId, params.orgId),
          inArray(verifications.status, ['blocked', 'failed']),
          sql`${verifications.lastSentAt} IS NULL`,
          sql`${verifications.merchantCanceledAt} IS NULL`,
        ),
      )
      .returning({ id: verifications.id });
    return rows.length === 1;
  }

  async updateByIdForOrg(
    verificationId: string,
    orgId: string,
    updates: Partial<typeof verifications.$inferInsert>,
  ) {
    const conditions = [
      eq(verifications.id, verificationId),
      eq(verifications.orgId, orgId),
    ];
    if (updates.status !== undefined) {
      conditions.push(notInArray(verifications.status, TERMINAL_STATUSES));
    }

    const [result] = await this.db
      .update(verifications)
      .set({
        ...updates,
        updatedAt: new Date().toISOString(),
      })
      .where(and(...conditions))
      .returning();
    return result;
  }

  /**
   * Imported orders that have no verification yet, as list rows.
   *
   * A held order has no verification -- commit deliberately creates none --
   * so it is invisible to `findByOrg`. The dashboard still has to show it,
   * because the merchant has orders waiting on a decision only they can make,
   * and once the import sends, each order's place in line (`stage`):
   * waiting for the start, queued behind the paced release, or released and
   * on its way to the worker that creates its verification.
   * Kept as its own query rather than a UNION inside `findByOrg` so the
   * verification list query stays a single-table read; the
   * service merges the two sorted streams.
   */
  async findHeldByOrg(
    orgId: string,
    period?: { startAt: string; endAt: string },
    opts?: {
      cursor?: { createdAt: string; id: string };
      limit?: number;
      importBatchId?: string;
    },
  ): Promise<HeldOrderListRow[]> {
    const conditions = this.buildHeldListConditions(
      orgId,
      period,
      opts?.importBatchId,
    );
    if (opts?.cursor) {
      conditions.push(
        or(
          lt(orders.createdAt, opts.cursor.createdAt),
          and(
            sql`${orders.createdAt} = ${opts.cursor.createdAt}`,
            lt(orders.id, opts.cursor.id),
          ),
        ),
      );
    }
    return this.db
      .select({
        id: orders.id,
        orderId: orders.id,
        createdAt: orders.createdAt,
        orderNumber: orders.orderNumber,
        customerName: orders.customerName,
        customerPhone: orders.customerPhone,
        totalPrice: orders.totalPrice,
        currency: orders.currency,
        isTest: orders.isTest,
        orgId: orders.orgId,
        integrationId: orders.integrationId,
        externalOrderId: orders.externalOrderId,
        stage: preVerificationStage(orgId),
        lineItems: orders.lineItems,
        shippingRegion: orders.shippingRegion,
        shippingAddress: orders.shippingAddress,
      })
      .from(orders)
      .innerJoin(webhookEvents, eq(webhookEvents.orderId, orders.id))
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(opts?.limit ?? 50);
  }

  /** The held rows a `findHeldByOrg` call would return, ignoring the cursor. */
  async countHeldByOrg(
    orgId: string,
    period?: { startAt: string; endAt: string },
    importBatchId?: string,
  ): Promise<number> {
    const [row] = await this.db
      .select({ value: sql<number>`count(*)::int` })
      .from(orders)
      .innerJoin(webhookEvents, eq(webhookEvents.orderId, orders.id))
      .where(
        and(...this.buildHeldListConditions(orgId, period, importBatchId)),
      );
    return row?.value ?? 0;
  }

  /**
   * Org + date-range + batch filter shared by the held list and count queries,
   * for the same reason `buildOrgListConditions` is shared.
   */
  private buildHeldListConditions(
    orgId: string,
    period?: { startAt: string; endAt: string },
    importBatchId?: string,
  ) {
    return [
      eq(orders.orgId, orgId),
      or(
        eq(webhookEvents.holdState, 'held'),
        // Released and not yet processed: the worker has not created its
        // verification. A failed event is not "on its way"; it is left out.
        and(
          eq(webhookEvents.holdState, 'released'),
          inArray(webhookEvents.status, ['pending', 'processing']),
        ),
      ),
      // Once the verification exists the order belongs to the ordinary list;
      // this guard also keeps a row from appearing twice during the handover.
      sql`NOT EXISTS (SELECT 1 FROM ${verifications} v WHERE v.order_id = ${orders.id})`,
      period ? gte(orders.createdAt, period.startAt) : undefined,
      period ? lt(orders.createdAt, period.endAt) : undefined,
      importBatchId ? importBatchRowExists(orgId, importBatchId) : undefined,
    ].filter(Boolean);
  }
}

/** Tab and search narrowing for the confirmations list. */
export interface VerificationListRefinement {
  knownDetails?: string;
  verificationIds?: string[];
  tab?: VerificationListTab;
  /** Digits only; matched within the order number or phone number. */
  searchDigits?: string;
  /** Adds each row's `actionReason`. */
  withActionReason?: boolean;
  /** Only rows waiting on the merchant for this reason. */
  reason?: NeedsActionReasonFilter;
}

/** How one phone's real orders with an org ended. */
export interface CustomerHistoryRow {
  phone: string;
  orders: number;
  confirmed: number;
  canceled: number;
  noReply: number;
}

/** One line of the confirmations export. */
export interface VerificationExportRow {
  orderNumber: string | null;
  customerName: string | null;
  customerPhone: string;
  totalPrice: string | null;
  currency: string | null;
  shippingRegion: string | null;
  shippingAddress: string | null;
  lineItems: OrderLineItem[] | null;
  status: VerificationStatus | null;
  createdAt: string | null;
  confirmedAt: string | null;
  canceledAt: string | null;
  /** The Shipped message, when the order has one. */
  shippingStatus: ShippingNotificationStatus | null;
  shippingReasonCode: ShippingFailureReason | null;
  shippingReply: ShippingCustomerReply | null;
  shippingReplyResolvedAt: string | null;
}

/** A row of the dashboard's needs-action card. */
export interface NeedsActionRow {
  id: string;
  orderId: string;
  status: VerificationStatus;
  actionReason: NeedsActionReason | null;
  metadata: unknown;
  duplicateOfOrderId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  lastSentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  followUpSentAt: string | null;
  noReplyAt: string | null;
  noWhatsappAt: string | null;
  order: {
    orgId: string;
    integrationId: string;
    externalOrderId: string;
    orderNumber: string | null;
    customerName: string | null;
    customerPhone: string;
    totalPrice: string | null;
    currency: string | null;
    isTest: boolean;
  };
}

/**
 * The verification has an open change request. Its own tenant only: the
 * request carries the verification's organization. Raw names for the inner
 * table, so a relational query cannot re-alias them.
 */
function openChangeRequestSql() {
  return sql`EXISTS (
    SELECT 1 FROM verification_change_requests ocr
    WHERE ocr.verification_id = ${verifications.id}
      AND ocr.org_id = ${verifications.orgId}
      AND ocr.status = 'open'
  )`;
}

function tabCondition(tab: VerificationListTab, includeDeposits: boolean) {
  switch (tab) {
    case 'needs_action':
      return sql`${needsActionReasonSql(includeDeposits)} IS NOT NULL`;
    case 'change_requested':
      return openChangeRequestSql();
    case 'confirmed':
    case 'canceled':
    case 'failed':
    case 'no_whatsapp':
      return eq(verifications.status, tab);
    case 'all':
      return undefined;
  }
}

/**
 * Order number or phone (any run of digits), within one org.
 *
 * The digits are bound as a parameter; LIKE wildcards cannot reach the query
 * because the caller has already reduced the input to 0-9.
 */
function orderSearchCondition(orgId: string, digits: string) {
  return sql`EXISTS (
    SELECT 1 FROM ${orders} o
    WHERE o.id = ${verifications.orderId}
      AND o.org_id = ${orgId}
      AND (
        regexp_replace(o.order_number, '\\D', '', 'g') LIKE ${`%${digits}%`}
        OR regexp_replace(o.customer_phone, '\\D', '', 'g') LIKE ${`%${digits}%`}
      )
  )`;
}

/** Where an imported order without a verification stands. */
export type PreVerificationStage = 'awaiting_start' | 'queued' | 'sending';

/**
 * `sending` once released; `queued` while held by a batch that is already
 * releasing (or paused mid-release); otherwise waiting on the merchant's start.
 */
function preVerificationStage(orgId: string) {
  return sql<PreVerificationStage>`CASE
    WHEN ${webhookEvents.holdState} = 'released' THEN 'sending'
    WHEN EXISTS (
      SELECT 1 FROM ${orderImportBatches} b
      WHERE b.id = ${webhookEvents.holdGroupId}
        AND b.org_id = ${orgId}
        AND b.status IN ('releasing', 'paused')
    ) THEN 'queued'
    ELSE 'awaiting_start'
  END`;
}

/** An imported order without a verification, projected as a list row. */
export interface HeldOrderListRow {
  id: string;
  orderId: string;
  createdAt: string | null;
  orderNumber: string | null;
  customerName: string | null;
  customerPhone: string;
  totalPrice: string | null;
  currency: string | null;
  lineItems: OrderLineItem[] | null;
  shippingRegion: string | null;
  shippingAddress: string | null;
  isTest: boolean;
  orgId: string;
  integrationId: string;
  externalOrderId: string;
  stage: PreVerificationStage;
}

/**
 * Restricts a list to the orders one import batch created.
 *
 * `order_import_rows` is the authoritative link (an order carries the batch id
 * only in `raw_payload`), and it is scoped by `org_id` in its own right, so a
 * batch id from another tenant matches nothing rather than leaking a row.
 */
function importBatchRowExists(
  orgId: string,
  batchId: string,
  orderIdColumn: typeof orders.id | typeof verifications.orderId = orders.id,
) {
  return sql`EXISTS (
    SELECT 1 FROM ${orderImportRows} r
    WHERE r.order_id = ${orderIdColumn}
      AND r.batch_id = ${batchId}
      AND r.org_id = ${orgId}
  )`;
}
