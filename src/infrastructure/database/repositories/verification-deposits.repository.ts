import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  integrationDepositSettings,
  integrations,
  orders,
  verificationDeposits,
  verifications,
} from '../schema';
import {
  UNPAID_DEPOSIT_STATES,
  type DepositRequestFailure,
  type DepositSettings,
  type DepositVoidReason,
} from '../../../shared/deposits/deposit.types';
import type {
  DepositOpenResult,
  DepositPlan,
} from '../../../shared/deposits/deposit-plan';
import { depositSettingsFromRow } from './deposit-settings.repository';

export type Transaction = Parameters<
  Parameters<DrizzleDB['transaction']>[0]
>[0];

export type VerificationDepositRecord =
  typeof verificationDeposits.$inferSelect;

/** Everything a Confirm needs to decide on a deposit, read in one query. */
export interface DepositConfirmFacts {
  orgId: string;
  integrationId: string;
  verificationId: string;
  orderId: string;
  confirmationCycle: number;
  status: string;
  merchantCanceled: boolean;
  isTestOrder: boolean;
  orderPaid: boolean;
  orderTotal: string | null;
  orderCurrency: string | null;
  store: {
    platformType: string;
    isActive: boolean;
    allowanceCountryCode: string | null;
    merchantWhatsappPhone: string | null;
    countryCode: string | null;
    billingPlanId: string | null;
    legacyPlanFeatures: string[];
  };
  settings: DepositSettings;
}

/**
 * Opens this cycle's deposit inside the answer's transaction. A deposit
 * already received for the order carries forward and nothing is asked
 * again; an unpaid one of an earlier cycle is voided and kept.
 */
export async function openDepositForConfirmInTx(
  tx: Transaction,
  plan: DepositPlan,
  customerConfirmedAt: string,
): Promise<DepositOpenResult> {
  const existing = await tx
    .select()
    .from(verificationDeposits)
    .where(
      and(
        eq(verificationDeposits.verificationId, plan.verificationId),
        eq(verificationDeposits.orgId, plan.orgId),
      ),
    )
    .orderBy(asc(verificationDeposits.confirmationCycle))
    .for('update');
  const received = existing.find((row) => row.state === 'received');
  if (received) {
    await tx
      .update(verificationDeposits)
      .set({
        storeSyncState: 'pending',
        nextSyncAt: sql`now()`,
        syncAttempts: 0,
      })
      .where(
        and(
          eq(verificationDeposits.id, received.id),
          eq(verificationDeposits.orgId, plan.orgId),
        ),
      );
    return { outcome: 'carried', depositId: received.id };
  }
  const current = existing.find(
    (row) => row.confirmationCycle === plan.confirmationCycle,
  );
  if (current) return { outcome: 'exists', depositId: current.id };
  await voidUnpaidDepositsInTx(tx, {
    orgId: plan.orgId,
    verificationId: plan.verificationId,
    reason: 'new_confirmation',
  });
  const [created] = await tx
    .insert(verificationDeposits)
    .values({
      orgId: plan.orgId,
      integrationId: plan.integrationId,
      verificationId: plan.verificationId,
      orderId: plan.orderId,
      confirmationCycle: plan.confirmationCycle,
      state: 'pending',
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      orderTotalMinor: plan.orderTotalMinor,
      amountType: plan.amountType,
      amountValue: plan.amountValue,
      overdueHours: plan.overdueHours,
      autoCancelRevision: sql`(SELECT auto_cancel_revision FROM integration_deposit_settings WHERE org_id = ${plan.orgId} AND integration_id = ${plan.integrationId} AND auto_cancel_unpaid)`,
      customerConfirmedAt,
      desiredStoreTag: 'waiting_for_deposit',
      storeSyncState: 'pending',
    })
    .returning({ id: verificationDeposits.id });
  return { outcome: 'opened', depositId: created.id };
}

/**
 * Voids every unpaid deposit of a verification, keeping the rows. Called by
 * a new confirmation and by a cancellation of the order.
 */
export async function voidUnpaidDepositsInTx(
  tx: Transaction,
  input: {
    orgId: string;
    verificationId: string;
    reason: DepositVoidReason;
  },
): Promise<number> {
  const rows = await tx
    .update(verificationDeposits)
    .set({
      state: 'voided',
      reasonCode: null,
      voidedAt: sql`now()`,
      voidReason: input.reason,
      desiredStoreTag: null,
      storeSyncState: 'pending',
      nextSyncAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(verificationDeposits.orgId, input.orgId),
        eq(verificationDeposits.verificationId, input.verificationId),
        inArray(verificationDeposits.state, [...UNPAID_DEPOSIT_STATES]),
      ),
    )
    .returning({ id: verificationDeposits.id });
  return rows.length;
}

/**
 * Deposit records. Every read and write is scoped to the organization; the
 * transaction helpers run inside a customer answer's transaction, which has
 * already locked the verification.
 */
@Injectable()
export class VerificationDepositsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async carriedForConfirm(
    verificationId: string,
    expectedOrgId?: string,
  ): Promise<DepositPlan | null> {
    const [row] = await this.db
      .select({
        orgId: verificationDeposits.orgId,
        integrationId: verificationDeposits.integrationId,
        verificationId: verificationDeposits.verificationId,
        orderId: verificationDeposits.orderId,
        confirmationCycle: verifications.confirmationCycle,
        amountMinor: verificationDeposits.amountMinor,
        currency: verificationDeposits.currency,
        orderTotalMinor: verificationDeposits.orderTotalMinor,
        amountType: verificationDeposits.amountType,
        amountValue: verificationDeposits.amountValue,
        overdueHours: verificationDeposits.overdueHours,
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
        integrations,
        and(
          eq(integrations.id, verificationDeposits.integrationId),
          eq(integrations.orgId, verificationDeposits.orgId),
        ),
      )
      .where(
        and(
          eq(verificationDeposits.verificationId, verificationId),
          eq(verificationDeposits.state, 'received'),
          eq(integrations.isActive, true),
          isNull(verifications.merchantCanceledAt),
          sql`${verifications.confirmationCycle} > ${verificationDeposits.confirmationCycle}`,
          sql`${verifications.status} NOT IN ('confirmed','canceled','awaiting_deposit')`,
          expectedOrgId
            ? eq(verificationDeposits.orgId, expectedOrgId)
            : undefined,
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async loadConfirmFacts(
    verificationId: string,
    expectedOrgId?: string,
  ): Promise<DepositConfirmFacts | null> {
    const [row] = await this.db
      .select({
        orgId: verifications.orgId,
        verificationId: verifications.id,
        orderId: verifications.orderId,
        confirmationCycle: verifications.confirmationCycle,
        status: verifications.status,
        merchantCanceledAt: verifications.merchantCanceledAt,
        integrationId: orders.integrationId,
        isTest: orders.isTest,
        orderPaid: sql<boolean>`coalesce(
          ${integrations.platformType} = 'shopify'
          AND lower(btrim(${orders.rawPayload}->>'financial_status')) = 'paid',
          false
        )`,
        totalPrice: orders.totalPrice,
        currency: orders.currency,
        platformType: integrations.platformType,
        isActive: integrations.isActive,
        allowanceCountryCode: integrations.allowanceCountryCode,
        merchantWhatsappPhone: integrations.merchantWhatsappPhone,
        countryCode: integrations.countryCode,
        billingPlanId: integrations.billingPlanId,
        legacyPlanFeatures: integrations.legacyPlanFeatures,
        settings: integrationDepositSettings,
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
          eq(integrations.orgId, verifications.orgId),
        ),
      )
      .leftJoin(
        integrationDepositSettings,
        and(
          eq(integrationDepositSettings.integrationId, integrations.id),
          eq(integrationDepositSettings.orgId, verifications.orgId),
        ),
      )
      .where(
        and(
          eq(verifications.id, verificationId),
          ...(expectedOrgId ? [eq(verifications.orgId, expectedOrgId)] : []),
        ),
      )
      .limit(1);
    if (!row) return null;
    return {
      orgId: row.orgId,
      integrationId: row.integrationId,
      verificationId: row.verificationId,
      orderId: row.orderId,
      confirmationCycle: row.confirmationCycle,
      status: row.status,
      merchantCanceled: Boolean(row.merchantCanceledAt),
      isTestOrder: row.isTest,
      orderPaid: row.orderPaid,
      orderTotal: row.totalPrice,
      orderCurrency: row.currency,
      store: {
        platformType: row.platformType,
        isActive: row.isActive === true,
        allowanceCountryCode: row.allowanceCountryCode,
        merchantWhatsappPhone: row.merchantWhatsappPhone,
        countryCode: row.countryCode,
        billingPlanId: row.billingPlanId,
        legacyPlanFeatures: row.legacyPlanFeatures,
      },
      settings: depositSettingsFromRow(row.settings),
    };
  }

  /** The cycle's record, if any. */
  async findForCycle(
    orgId: string,
    verificationId: string,
    confirmationCycle: number,
  ): Promise<VerificationDepositRecord | null> {
    const [row] = await this.db
      .select()
      .from(verificationDeposits)
      .where(
        and(
          eq(verificationDeposits.orgId, orgId),
          eq(verificationDeposits.verificationId, verificationId),
          eq(verificationDeposits.confirmationCycle, confirmationCycle),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** `pending` → `requested`, once. False when the record moved on. */
  async markRequested(input: {
    orgId: string;
    depositId: string;
    dispatchId: string | null;
    requestedAt: string;
  }): Promise<boolean> {
    const rows = await this.db
      .update(verificationDeposits)
      .set({
        state: 'requested',
        requestDispatchId: input.dispatchId,
        requestedAt: input.requestedAt,
        dueAt: sql`${input.requestedAt}::timestamptz + make_interval(hours => ${verificationDeposits.overdueHours})`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(verificationDeposits.id, input.depositId),
          eq(verificationDeposits.orgId, input.orgId),
          eq(verificationDeposits.state, 'pending'),
        ),
      )
      .returning({ id: verificationDeposits.id });
    return rows.length === 1;
  }

  /** `pending` → `request_failed` with its reason, once. */
  async markRequestFailed(input: {
    orgId: string;
    depositId: string;
    reason: DepositRequestFailure;
    dispatchId?: string | null;
  }): Promise<boolean> {
    const rows = await this.db
      .update(verificationDeposits)
      .set({
        state: 'request_failed',
        reasonCode: input.reason,
        ...(input.dispatchId ? { requestDispatchId: input.dispatchId } : {}),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(verificationDeposits.id, input.depositId),
          eq(verificationDeposits.orgId, input.orgId),
          eq(verificationDeposits.state, 'pending'),
        ),
      )
      .returning({ id: verificationDeposits.id });
    return rows.length === 1;
  }

  /**
   * `pending` records whose request job may have been lost (a queue outage),
   * for the recovery sweep. Only the current cycle of an order still waiting
   * for its deposit; the job id is stable, so re-queuing is harmless.
   */
  async findStalePending(
    olderThan: string,
    limit = 100,
  ): Promise<
    Array<{
      orgId: string;
      verificationId: string;
      confirmationCycle: number;
      customerConfirmedAt: string;
    }>
  > {
    return this.db
      .select({
        orgId: verificationDeposits.orgId,
        verificationId: verificationDeposits.verificationId,
        confirmationCycle: verificationDeposits.confirmationCycle,
        customerConfirmedAt: verificationDeposits.customerConfirmedAt,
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
          eq(verificationDeposits.state, 'pending'),
          lt(verificationDeposits.createdAt, olderThan),
          isNull(verificationDeposits.requestDispatchId),
          eq(verifications.status, 'awaiting_deposit'),
          eq(
            verifications.confirmationCycle,
            verificationDeposits.confirmationCycle,
          ),
        ),
      )
      .orderBy(asc(verificationDeposits.createdAt))
      .limit(limit);
  }
}
