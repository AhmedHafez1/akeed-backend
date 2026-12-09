import { Inject, Injectable } from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import * as schema from '../index';
import { DRIZZLE } from '../database.provider';
import {
  integrations,
  shopifyOverageAuthorizations,
  shopifyOverageCharges,
} from '../schema';
import type { ShopifyOverageReportStatus } from '../../../shared/billing/overage.policy';

export interface ClaimedOverageReport {
  id: string;
  orgId: string;
  integrationId: string;
  reportStatus: 'pending' | 'reversal_pending';
  reportKey: string;
  reversalKey: string;
  settledAt: string | null;
  reportedAt: string | null;
  reportAttempts: number;
  shopGid: string | null;
  cycleStartAt: string | null;
  cycleEndAt: string | null;
}

export interface OverageReconciliationTarget {
  integrationId: string;
  orgId: string;
  shopGid: string;
  cycleStartAt: string;
  cycleEndAt: string;
  /** Extra messages Shopify should have for the stored cycle, net of reversals. */
  expectedQuantity: number;
}

/**
 * Reports of Shopify extra-message charges. A claim takes due rows with
 * SKIP LOCKED and pushes their due time out by a lease, so two workers never
 * send the same charge at once and a crashed worker's rows come back. Each
 * result is written only if the row still has the status it was claimed in;
 * a charge released meanwhile is picked up again as a reversal.
 */
@Injectable()
export class ShopifyOverageReportsRepository {
  constructor(@Inject(DRIZZLE) private db: PostgresJsDatabase<typeof schema>) {}

  async claimDue(
    now: Date,
    leaseMs: number,
    limit: number,
  ): Promise<ClaimedOverageReport[]> {
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    return this.db.transaction(async (tx) => {
      const due = await tx
        .select({
          id: shopifyOverageCharges.id,
          orgId: shopifyOverageCharges.orgId,
          integrationId: shopifyOverageCharges.integrationId,
          reportStatus: shopifyOverageCharges.reportStatus,
          reportKey: shopifyOverageCharges.reportKey,
          reversalKey: shopifyOverageCharges.reversalKey,
          settledAt: shopifyOverageCharges.settledAt,
          reportedAt: shopifyOverageCharges.reportedAt,
          reportAttempts: shopifyOverageCharges.reportAttempts,
          shopGid: integrations.shopifyShopGid,
          cycleStartAt: integrations.shopifyHostedCycleStartAt,
          cycleEndAt: integrations.shopifyHostedCycleEndAt,
        })
        .from(shopifyOverageCharges)
        .innerJoin(
          integrations,
          and(
            eq(integrations.id, shopifyOverageCharges.integrationId),
            eq(integrations.orgId, shopifyOverageCharges.orgId),
          ),
        )
        .where(
          and(
            inArray(shopifyOverageCharges.reportStatus, [
              'pending',
              'reversal_pending',
            ]),
            isNotNull(shopifyOverageCharges.reportDueAt),
            lte(shopifyOverageCharges.reportDueAt, nowIso),
          ),
        )
        .orderBy(asc(shopifyOverageCharges.reportDueAt))
        .limit(limit)
        .for('update', { of: shopifyOverageCharges, skipLocked: true });
      if (!due.length) return [];
      await tx
        .update(shopifyOverageCharges)
        .set({
          reportDueAt: leaseUntil,
          reportAttempts: sql`${shopifyOverageCharges.reportAttempts} + 1`,
          updatedAt: nowIso,
        })
        .where(
          inArray(
            shopifyOverageCharges.id,
            due.map((row) => row.id),
          ),
        );
      return due.map((row) => ({
        ...row,
        reportStatus: row.reportStatus as 'pending' | 'reversal_pending',
        reportAttempts: row.reportAttempts + 1,
      }));
    });
  }

  /** Writes a result; false when the charge moved on since the claim. */
  async complete(
    claimed: Pick<ClaimedOverageReport, 'id' | 'reportStatus'>,
    result: {
      reportStatus: ShopifyOverageReportStatus;
      reportDueAt: string | null;
      reportErrorCode: string | null;
      reportedAt?: string;
      reversedAt?: string;
    },
    now: Date,
  ): Promise<boolean> {
    const updated = await this.db
      .update(shopifyOverageCharges)
      .set({
        reportStatus: result.reportStatus,
        reportDueAt: result.reportDueAt,
        reportErrorCode: result.reportErrorCode,
        ...(result.reportedAt ? { reportedAt: result.reportedAt } : {}),
        ...(result.reversedAt ? { reversedAt: result.reversedAt } : {}),
        updatedAt: now.toISOString(),
      })
      .where(
        and(
          eq(shopifyOverageCharges.id, claimed.id),
          eq(shopifyOverageCharges.reportStatus, claimed.reportStatus),
        ),
      )
      .returning({ id: shopifyOverageCharges.id });
    return updated.length > 0;
  }

  /**
   * Stores with extra messages reported in their stored Shopify cycle, and
   * how many Shopify should have counted: reported events sent in the cycle,
   * less reversals sent in it.
   */
  async reconciliationTargets(): Promise<OverageReconciliationTarget[]> {
    const rows = await this.db
      .select({
        integrationId: integrations.id,
        orgId: integrations.orgId,
        shopGid: integrations.shopifyShopGid,
        cycleStartAt: integrations.shopifyHostedCycleStartAt,
        cycleEndAt: integrations.shopifyHostedCycleEndAt,
        reported:
          sql<number>`count(*) FILTER (WHERE ${shopifyOverageCharges.reportedAt} IS NOT NULL AND ${shopifyOverageCharges.settledAt} >= ${integrations.shopifyHostedCycleStartAt} AND ${shopifyOverageCharges.settledAt} < ${integrations.shopifyHostedCycleEndAt})`.mapWith(
            Number,
          ),
        reversed:
          sql<number>`count(*) FILTER (WHERE ${shopifyOverageCharges.reportStatus} = 'reversed' AND ${shopifyOverageCharges.reversedAt} >= ${integrations.shopifyHostedCycleStartAt} AND ${shopifyOverageCharges.reversedAt} < ${integrations.shopifyHostedCycleEndAt})`.mapWith(
            Number,
          ),
      })
      .from(shopifyOverageCharges)
      .innerJoin(
        integrations,
        and(
          eq(integrations.id, shopifyOverageCharges.integrationId),
          eq(integrations.orgId, shopifyOverageCharges.orgId),
        ),
      )
      .where(
        and(
          isNotNull(integrations.shopifyShopGid),
          isNotNull(integrations.shopifyHostedCycleStartAt),
          isNotNull(integrations.shopifyHostedCycleEndAt),
          isNotNull(shopifyOverageCharges.reportedAt),
        ),
      )
      .groupBy(integrations.id);
    return rows
      .filter((row) => row.reported > 0 || row.reversed > 0)
      .map((row) => ({
        integrationId: row.integrationId,
        orgId: row.orgId,
        shopGid: row.shopGid!,
        cycleStartAt: row.cycleStartAt!,
        cycleEndAt: row.cycleEndAt!,
        expectedQuantity: row.reported - row.reversed,
      }));
  }

  /**
   * Keeps the latest comparison with Shopify's meter usage on the store's
   * extra-message settings, where the admin dashboard reads it.
   */
  async recordReconciliation(
    target: Pick<OverageReconciliationTarget, 'integrationId' | 'orgId'>,
    result: { expectedQuantity: number; shopifyQuantity: number; at: Date },
  ): Promise<void> {
    await this.db
      .update(shopifyOverageAuthorizations)
      .set({
        reconciledAt: result.at.toISOString(),
        reconcileExpectedQuantity: result.expectedQuantity,
        reconcileShopifyQuantity: result.shopifyQuantity,
      })
      .where(
        and(
          eq(shopifyOverageAuthorizations.integrationId, target.integrationId),
          eq(shopifyOverageAuthorizations.orgId, target.orgId),
        ),
      );
  }
}
