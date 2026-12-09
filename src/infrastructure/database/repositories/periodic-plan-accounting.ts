import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { CreditTransaction } from '../credit-transaction';
import {
  integrationMonthlyUsage,
  integrations,
  shopifyOverageAuthorizations,
  shopifyOverageCharges,
} from '../schema';
import type {
  EntitlementSnapshot,
  EntitlementIdentity,
} from '../../../shared/billing/entitlement';
import {
  decidePeriodicCharge,
  type ChargeRule,
  type SenderKind,
} from '../../../shared/billing/own-number-billing.policy';
import { decideShippingCharge } from '../../../shared/billing/shipping-charge.policy';
import { resolveAllowanceCountry } from '../../../shared/billing/basic-allowance-countries';
import {
  decideOverageCharge,
  overageReportKey,
  overageReversalKey,
  overageStoreState,
  type OverageRefusal,
} from '../../../shared/billing/overage.policy';
import {
  getShopifyOverageConfig,
  isShopifyOverageOpenFor,
} from '../../../shared/config/shopify-overage.config';
import type { DispatchRecord } from './verification-message-dispatches.repository';

type RecordedBilling = Pick<
  DispatchRecord,
  'id' | 'integrationId' | 'usagePeriodStart' | 'billingPool' | 'billingCost'
>;

type IntegrationRecord = typeof integrations.$inferSelect;
type UsageRecord = typeof integrationMonthlyUsage.$inferSelect;

/**
 * The usage column and amount a dispatch moved. A row claimed before billing
 * was recorded took one message from the Akeed pool.
 */
function recordedUsage(dispatch: RecordedBilling) {
  return dispatch.billingPool === 'own_number'
    ? {
        column: integrationMonthlyUsage.ownNumberConsumed,
        field: 'ownNumberConsumed' as const,
        cost: dispatch.billingCost ?? 0,
      }
    : {
        column: integrationMonthlyUsage.consumedCount,
        field: 'consumedCount' as const,
        cost: dispatch.billingCost ?? 1,
      };
}

/**
 * A whole number of messages as a literal, so the statement for an Akeed-number
 * send reads exactly as it always has (`+ 1`, `- 1`).
 */
function units(cost: number) {
  if (!Number.isSafeInteger(cost) || cost < 0)
    throw new Error('Usage cost must be a non-negative integer');
  return sql.raw(String(cost));
}

/** A send this close to the end of the Shopify cycle is reported early. */
const CYCLE_END_MARGIN_MS = 15 * 60_000;

/**
 * When a settled extra message is reported: after the delay, so a late
 * failure usually arrives first, but before the store's Shopify cycle ends,
 * because Shopify bills an event only inside the cycle it belongs to.
 */
export function overageReportDueAt(
  sentAt: string,
  delayMs: number,
  cycleEndAt: string | null | undefined,
): string {
  const due = new Date(sentAt).getTime() + delayMs;
  const cycleEnd = cycleEndAt ? new Date(cycleEndAt).getTime() : NaN;
  if (!Number.isFinite(cycleEnd) || cycleEnd <= new Date(sentAt).getTime())
    return new Date(due).toISOString();
  return new Date(
    Math.max(
      new Date(sentAt).getTime(),
      Math.min(due, cycleEnd - CYCLE_END_MARGIN_MS),
    ),
  ).toISOString();
}

@Injectable()
export class PeriodicPlanAccounting {
  constructor(@Optional() private readonly config?: ConfigService) {}

  async reserve(
    tx: CreditTransaction,
    params: EntitlementIdentity & {
      integrationId: string;
      senderKind?: SenderKind;
      chargeRule?: ChargeRule;
      /** The dispatch kind; a shipping message keeps the D3 reserve. */
      kind?: string;
      /**
       * The dispatch being charged and its locked integration row. Both are
       * needed before an Akeed-number send past the allowance can become a
       * Shopify extra message; without them the limit applies as before.
       */
      dispatchId?: string;
      store?: IntegrationRecord;
    },
    entitlement: EntitlementSnapshot,
    now: string,
  ) {
    await tx
      .insert(integrationMonthlyUsage)
      .values({
        orgId: params.orgId,
        integrationId: params.integrationId,
        periodStart: entitlement.periodStart,
        includedLimit: entitlement.includedLimit,
      })
      .onConflictDoNothing();
    const [usage] = await tx
      .select()
      .from(integrationMonthlyUsage)
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, params.integrationId),
          eq(integrationMonthlyUsage.periodStart, entitlement.periodStart),
        ),
      )
      .for('update');
    if (!usage) throw new Error('Usage row missing after reservation upsert');
    const sender = params.senderKind ?? 'akeed_system';
    const rule = params.chargeRule ?? 'standard';
    const ownLimit = entitlement.ownNumberIncludedLimit;
    const snapshot = {
      akeedUsed: usage.consumedCount,
      akeedLimit: entitlement.includedLimit,
      ownUsed: usage.ownNumberConsumed,
      ownLimit,
    };
    if (params.kind === 'shipping_shipped') {
      // Shipping uses the same pools as confirmations, decided under the same
      // usage-row lock as the charge. A refusal is not a blocked
      // confirmation, so the blocked count is left alone.
      const shipping = decideShippingCharge({
        sender,
        chargeRule: rule,
        snapshot,
      });
      if (!shipping.allowed) {
        const overage = await this.reserveOverage(
          tx,
          params,
          usage,
          entitlement,
          now,
        );
        if (overage.allowed) return overage;
        return {
          allowed: false as const,
          reason: shipping.reason,
          overageRefusal: overage.reason,
          consumedCount: usage.consumedCount,
          includedLimit: entitlement.includedLimit,
        };
      }
      return this.charge(tx, usage, shipping, sender, rule, entitlement, now);
    }
    // A fallback is an Akeed-number send: the rule only changes how usage
    // is reported below.
    const charge = decidePeriodicCharge({ sender, snapshot });
    if (!charge.allowed) {
      const overage = await this.reserveOverage(
        tx,
        params,
        usage,
        entitlement,
        now,
      );
      if (overage.allowed) return overage;
      await tx
        .update(integrationMonthlyUsage)
        .set({
          blockedCount: sql`${integrationMonthlyUsage.blockedCount} + 1`,
          includedLimit: entitlement.includedLimit,
          updatedAt: now,
        })
        .where(eq(integrationMonthlyUsage.id, usage.id));
      return {
        allowed: false as const,
        reason: charge.reason,
        overageRefusal: overage.reason,
        consumedCount: usage.consumedCount,
        includedLimit: entitlement.includedLimit,
      };
    }
    return this.charge(tx, usage, charge, sender, rule, entitlement, now);
  }

  /**
   * One Shopify extra message, once the Akeed-number allowance is used up.
   * Runs under the period's usage-row lock, so the cap check and the counter
   * update cannot interleave with another send. Messages from the merchant's
   * own number never become extra messages; a fallback through Akeed's number
   * can. A refusal leaves the limit behaviour exactly as it was.
   */
  private async reserveOverage(
    tx: CreditTransaction,
    params: {
      orgId: string;
      integrationId: string;
      senderKind?: SenderKind;
      chargeRule?: ChargeRule;
      dispatchId?: string;
      store?: IntegrationRecord;
    },
    usage: UsageRecord,
    entitlement: EntitlementSnapshot,
    now: string,
  ): Promise<
    | {
        allowed: true;
        pool: 'overage';
        cost: 1;
        consumedBefore: number;
        consumedAfter: number;
        includedLimit: number;
      }
    | { allowed: false; reason: OverageRefusal | 'own_number' }
  > {
    const sender = params.senderKind ?? 'akeed_system';
    if (sender === 'merchant_own' && params.chargeRule !== 'fallback')
      return { allowed: false, reason: 'own_number' };
    const store = params.store;
    const available =
      !!store &&
      !!params.dispatchId &&
      store.id === params.integrationId &&
      isShopifyOverageOpenFor(
        getShopifyOverageConfig(this.config),
        store.platformStoreUrl,
      );
    if (!available || !store || !params.dispatchId)
      return { allowed: false, reason: 'unavailable' };
    const [authorization] = await tx
      .select({
        status: shopifyOverageAuthorizations.status,
        capMicros: shopifyOverageAuthorizations.capMicros,
        consentedRateMicros: shopifyOverageAuthorizations.consentedRateMicros,
      })
      .from(shopifyOverageAuthorizations)
      .where(
        and(
          eq(shopifyOverageAuthorizations.integrationId, params.integrationId),
          eq(shopifyOverageAuthorizations.orgId, params.orgId),
        ),
      )
      .for('share');
    const state = overageStoreState(
      store,
      authorization ?? null,
      new Date(now),
    );
    const decision = decideOverageCharge({
      planId: entitlement.planId,
      country: resolveAllowanceCountry(store),
      available: true,
      ...state,
      periodOverageMicros: usage.overageMicros,
    });
    if (!decision.allowed) return decision;
    const chargeId = randomUUID();
    await tx.insert(shopifyOverageCharges).values({
      id: chargeId,
      orgId: params.orgId,
      integrationId: params.integrationId,
      dispatchId: params.dispatchId,
      periodStart: entitlement.periodStart,
      planId: entitlement.planId ?? '',
      rateMicros: decision.rateMicros,
      amountMicros: decision.rateMicros,
      reportKey: overageReportKey(chargeId),
      reversalKey: overageReversalKey(chargeId),
      reservedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await tx
      .update(integrationMonthlyUsage)
      .set({
        overageConsumed: sql`${integrationMonthlyUsage.overageConsumed} + 1`,
        overageMicros: sql`${integrationMonthlyUsage.overageMicros} + ${decision.rateMicros}`,
        includedLimit: entitlement.includedLimit,
        updatedAt: now,
      })
      .where(eq(integrationMonthlyUsage.id, usage.id));
    return {
      allowed: true,
      pool: 'overage',
      cost: 1,
      consumedBefore: usage.consumedCount,
      consumedAfter: usage.consumedCount,
      includedLimit: entitlement.includedLimit,
    };
  }

  private async charge(
    tx: CreditTransaction,
    usage: UsageRecord,
    charge: { pool: 'akeed' | 'own_number'; cost: number },
    sender: SenderKind,
    rule: ChargeRule,
    entitlement: EntitlementSnapshot,
    now: string,
  ) {
    const ownLimit = entitlement.ownNumberIncludedLimit;
    const own = charge.pool === 'own_number';
    await tx
      .update(integrationMonthlyUsage)
      .set({
        ...(own
          ? {
              ownNumberConsumed: sql`${integrationMonthlyUsage.ownNumberConsumed} + ${units(charge.cost)}`,
            }
          : {
              consumedCount: sql`${integrationMonthlyUsage.consumedCount} + ${units(charge.cost)}`,
            }),
        includedLimit: entitlement.includedLimit,
        updatedAt: now,
      })
      .where(eq(integrationMonthlyUsage.id, usage.id));
    // Akeed-number sends report the Akeed pool, exactly as before. Anything
    // that involves the merchant's number reports both pools together.
    const combined = sender === 'merchant_own' || rule === 'fallback';
    const before = combined
      ? usage.consumedCount + usage.ownNumberConsumed
      : usage.consumedCount;
    return {
      allowed: true as const,
      pool: charge.pool,
      cost: charge.cost,
      consumedBefore: before,
      consumedAfter: before + charge.cost,
      includedLimit: combined
        ? entitlement.includedLimit + ownLimit
        : entitlement.includedLimit,
    };
  }

  /**
   * Marks the dispatch's reserved extra message as owed once Meta accepted the
   * send, and schedules its report to Shopify. A no-op for every other pool
   * and for a charge that is already settled, so a repeated acceptance is safe.
   */
  async settle(
    tx: CreditTransaction,
    dispatch: Pick<DispatchRecord, 'id' | 'integrationId' | 'billingPool'>,
    sentAt: string,
  ): Promise<void> {
    if (dispatch.billingPool !== 'overage') return;
    const reportDueAt = await this.reportDueAt(
      tx,
      dispatch.integrationId,
      sentAt,
    );
    await tx
      .update(shopifyOverageCharges)
      .set({
        status: 'settled',
        settledAt: sentAt,
        reportStatus: 'pending',
        reportDueAt,
        updatedAt: sentAt,
      })
      .where(
        and(
          eq(shopifyOverageCharges.dispatchId, dispatch.id),
          eq(shopifyOverageCharges.status, 'reserved'),
        ),
      );
  }

  private async reportDueAt(
    tx: CreditTransaction,
    integrationId: string,
    at: string,
  ): Promise<string> {
    const [store] = await tx
      .select({ cycleEndAt: integrations.shopifyHostedCycleEndAt })
      .from(integrations)
      .where(eq(integrations.id, integrationId));
    return overageReportDueAt(
      at,
      getShopifyOverageConfig(this.config).reportDelayMs,
      store?.cycleEndAt,
    );
  }

  async release(
    tx: CreditTransaction,
    dispatch: RecordedBilling & Pick<DispatchRecord, 'usageReserved'>,
    occurredAt: string,
  ): Promise<void> {
    if (!dispatch.usageReserved || !dispatch.usagePeriodStart) return;
    if (dispatch.billingPool === 'overage')
      return this.releaseOverage(tx, dispatch, occurredAt);
    const usage = recordedUsage(dispatch);
    const released = await tx
      .update(integrationMonthlyUsage)
      .set({
        [usage.field]: sql`GREATEST(${usage.column} - ${units(usage.cost)}, 0)`,
        updatedAt: occurredAt,
      })
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, dispatch.integrationId),
          eq(integrationMonthlyUsage.periodStart, dispatch.usagePeriodStart),
        ),
      )
      .returning({ id: integrationMonthlyUsage.id });
    if (released.length === 0) {
      throw new Error('Usage row missing while refunding failed dispatch');
    }
  }

  /**
   * Returns an extra message the send did not deliver. A charge that was
   * already reported to Shopify gets a reversal queued; one that was not is
   * simply never reported.
   */
  private async releaseOverage(
    tx: CreditTransaction,
    dispatch: RecordedBilling,
    occurredAt: string,
  ): Promise<void> {
    const [charge] = await tx
      .select()
      .from(shopifyOverageCharges)
      .where(
        and(
          eq(shopifyOverageCharges.dispatchId, dispatch.id),
          sql`${shopifyOverageCharges.status} IN ('reserved', 'settled')`,
        ),
      )
      .for('update');
    if (!charge)
      throw new Error('Extra-message charge missing while refunding dispatch');
    // A report that was attempted may have reached Shopify even without an
    // answer, so it is reversed too; the reversal re-sends the original
    // first, which Shopify ignores if it already has it.
    const reported =
      charge.reportStatus === 'reported' ||
      (charge.reportStatus === 'pending' && charge.reportAttempts > 0);
    await tx
      .update(shopifyOverageCharges)
      .set({
        status: 'released',
        releasedAt: occurredAt,
        releaseReason: 'send_failed',
        reportStatus: reported ? 'reversal_pending' : 'not_due',
        reportDueAt: reported ? occurredAt : null,
        updatedAt: occurredAt,
      })
      .where(eq(shopifyOverageCharges.id, charge.id));
    const released = await tx
      .update(integrationMonthlyUsage)
      .set({
        overageConsumed: sql`GREATEST(${integrationMonthlyUsage.overageConsumed} - 1, 0)`,
        overageMicros: sql`GREATEST(${integrationMonthlyUsage.overageMicros} - ${charge.amountMicros}, 0)`,
        updatedAt: occurredAt,
      })
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, dispatch.integrationId),
          eq(integrationMonthlyUsage.periodStart, dispatch.usagePeriodStart!),
        ),
      )
      .returning({ id: integrationMonthlyUsage.id });
    if (released.length === 0)
      throw new Error('Usage row missing while refunding failed dispatch');
  }

  async restore(
    tx: CreditTransaction,
    dispatch: RecordedBilling,
    occurredAt: string,
  ): Promise<void> {
    if (dispatch.billingPool === 'overage')
      return this.restoreOverage(tx, dispatch, occurredAt);
    const usage = recordedUsage(dispatch);
    const restored = await tx
      .update(integrationMonthlyUsage)
      .set({
        [usage.field]: sql`${usage.column} + ${units(usage.cost)}`,
        updatedAt: occurredAt,
      })
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, dispatch.integrationId),
          eq(integrationMonthlyUsage.periodStart, dispatch.usagePeriodStart!),
        ),
      )
      .returning({ id: integrationMonthlyUsage.id });
    if (restored.length === 0) {
      throw new Error('Usage row missing while restoring accepted dispatch');
    }
  }

  /**
   * A send refunded as unknown turned out to be accepted: the message was
   * delivered, so it is owed again on the terms of the released charge. The
   * cap is not checked; the message already went out.
   */
  private async restoreOverage(
    tx: CreditTransaction,
    dispatch: RecordedBilling,
    occurredAt: string,
  ): Promise<void> {
    const [previous] = await tx
      .select()
      .from(shopifyOverageCharges)
      .where(eq(shopifyOverageCharges.dispatchId, dispatch.id))
      .orderBy(desc(shopifyOverageCharges.createdAt))
      .limit(1);
    if (!previous)
      throw new Error('Extra-message charge missing while restoring dispatch');
    if (previous.status !== 'released') return;
    const chargeId = randomUUID();
    await tx.insert(shopifyOverageCharges).values({
      id: chargeId,
      orgId: previous.orgId,
      integrationId: previous.integrationId,
      dispatchId: previous.dispatchId,
      periodStart: previous.periodStart,
      planId: previous.planId,
      rateMicros: previous.rateMicros,
      amountMicros: previous.amountMicros,
      destinationCountry: previous.destinationCountry,
      status: 'settled',
      settledAt: occurredAt,
      reportStatus: 'pending',
      reportDueAt: await this.reportDueAt(
        tx,
        previous.integrationId,
        occurredAt,
      ),
      reportKey: overageReportKey(chargeId),
      reversalKey: overageReversalKey(chargeId),
      reservedAt: occurredAt,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    });
    const restored = await tx
      .update(integrationMonthlyUsage)
      .set({
        overageConsumed: sql`${integrationMonthlyUsage.overageConsumed} + 1`,
        overageMicros: sql`${integrationMonthlyUsage.overageMicros} + ${previous.amountMicros}`,
        updatedAt: occurredAt,
      })
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, dispatch.integrationId),
          eq(integrationMonthlyUsage.periodStart, dispatch.usagePeriodStart!),
        ),
      )
      .returning({ id: integrationMonthlyUsage.id });
    if (restored.length === 0)
      throw new Error('Usage row missing while restoring accepted dispatch');
  }
}
