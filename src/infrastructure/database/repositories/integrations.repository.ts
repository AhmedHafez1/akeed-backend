import { Injectable, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { acknowledgmentPreferenceUpdates } from '../../../shared/messaging/acknowledgment-preference';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type * as schema from '../schema';
import {
  and,
  asc,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  adminAccessAudit,
  adminStoreLifecycles,
  integrations,
  memberships,
  shopifyOfflineCredentials,
} from '../schema';
import { encryptToken } from '../../../shared/utils/token-encryption.util';
import { resolvePaidThroughAtUninstall } from '../../../shared/billing/paid-through.policy';
import type { BillingPlanId } from '../../../shared/billing/billing-plan';
import {
  isSubscriptionCancellation,
  RENEWAL_CHECKOUT_METADATA_KEY,
  type SubscriptionRenewalCheckout,
} from '../../../shared/billing/subscription-renewal.policy';
import {
  effectiveBillingStatus,
  isBillingStatusActive,
  isPaidThroughLive,
  PAID_THROUGH_BILLING_STATUS,
} from '../../../shared/utils/billing.util';

type Transaction = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type IntegrationRecord = typeof integrations.$inferSelect;
type ShopifyBillingIdentity = Pick<IntegrationRecord, 'id' | 'orgId'>;
type SubscriptionStatusUpdate = {
  billingStatus: string;
  billingStatusUpdatedAt: string;
  billingCanceledAt: string | null;
};

export interface ShopifyHostedSubscriptionUpdate {
  planHandle: string | null;
  planId: BillingPlanId | null;
  status: string;
  cycleStartAt: string | null;
  cycleEndAt: string | null;
  observedAt: string;
  transition: 'preserve' | 'plan_change';
  allowanceCountryCode?: string;
  trialEndsAt?: string | null;
  pendingPlanHandle?: string | null;
  pendingAt?: string | null;
  cancelAt?: string | null;
  /** The subscription lists the extra-message usage meter. */
  usageMetered?: boolean;
}

const metadataWithoutRenewal = sql`COALESCE(${integrations.metadata}, '{}'::jsonb) - ${RENEWAL_CHECKOUT_METADATA_KEY}::text`;

function installedShopifyStore(current: ShopifyBillingIdentity) {
  return and(
    eq(integrations.id, current.id),
    eq(integrations.orgId, current.orgId),
    eq(integrations.platformType, 'shopify'),
    eq(integrations.isActive, true),
  );
}

function sameShopifyBillingVersion(current: IntegrationRecord) {
  return and(
    sql`${integrations.billingStatusUpdatedAt} IS NOT DISTINCT FROM ${current.billingStatusUpdatedAt}::timestamptz`,
    sql`${integrations.billingInitiatedAt} IS NOT DISTINCT FROM ${current.billingInitiatedAt}::timestamptz`,
    sql`${integrations.billingPlanId} IS NOT DISTINCT FROM ${current.billingPlanId}::integration_billing_plan_id`,
    sql`${integrations.shopifySubscriptionId} IS NOT DISTINCT FROM ${current.shopifySubscriptionId}::text`,
  );
}

@Injectable()
export class IntegrationsRepository {
  /** One active Akeed source per organization, including standalone sources. */
  async countActiveStores(): Promise<number> {
    const [row] = await this.db
      .select({ count: count() })
      .from(integrations)
      .where(eq(integrations.isActive, true));
    return row?.count ?? 0;
  }

  async updateAcknowledgmentPreference(
    orgId: string,
    integrationId: string,
    enabled: boolean,
    available: boolean,
  ) {
    return (
      (await this.updateById(
        integrationId,
        { acknowledgmentEnabled: enabled },
        { orgId, acknowledgmentAvailable: available },
      )) ?? null
    );
  }
  /**
   * Saves what one refused COD order costs the store. Scoped to the caller's
   * org and an active store; null when no such store matched.
   */
  async setRefusedOrderCost(
    orgId: string,
    integrationId: string,
    cost: { amount: number; currency: string },
  ): Promise<{ amount: string; currency: string } | null> {
    const [row] = await this.db
      .update(integrations)
      .set({
        refusedOrderCost: cost.amount.toFixed(3),
        refusedOrderCostCurrency: cost.currency,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.orgId, orgId),
          eq(integrations.isActive, true),
        ),
      )
      .returning({
        amount: integrations.refusedOrderCost,
        currency: integrations.refusedOrderCostCurrency,
      });
    return row?.amount && row.currency
      ? { amount: row.amount, currency: row.currency }
      : null;
  }
  /** Staff-only lookup; merchant entrypoints use authenticated org-scoped reads. */
  async findById(id: string) {
    return this.db.query.integrations.findFirst({
      where: eq(integrations.id, id),
    });
  }
  constructor(
    @Inject(DRIZZLE) private db: PostgresJsDatabase<typeof schema>,
    @Inject(ConfigService)
    private readonly configService: ConfigService,
  ) {}

  async findActiveByOrg(orgId: string) {
    return await this.db.query.integrations.findMany({
      where: and(
        eq(integrations.orgId, orgId),
        eq(integrations.isActive, true),
      ),
    });
  }

  /** Cursor pages need scheduling and action support, never credentials. */
  async findListSources(orgId: string) {
    return this.db.query.integrations.findMany({
      columns: {
        id: true,
        orgId: true,
        platformType: true,
        isActive: true,
        updatedAt: true,
        timezone: true,
        quietHoursEnabled: true,
        quietHoursStart: true,
        quietHoursEnd: true,
        followUpEnabled: true,
        autoCancelEnabled: true,
        escalationEnabled: true,
        escalationDelayMinutes: true,
      },
      where: eq(integrations.orgId, orgId),
      orderBy: desc(integrations.createdAt),
    });
  }

  async findByOrg(orgId: string) {
    return await this.db.query.integrations.findMany({
      where: eq(integrations.orgId, orgId),
      orderBy: (integrations, { desc }) => [desc(integrations.createdAt)],
    });
  }

  async findBySourceIdentity(source: {
    id: string;
    orgId: string;
    platformType: string;
    platformStoreUrl: string;
  }) {
    return await this.db.query.integrations.findFirst({
      where: and(
        eq(integrations.id, source.id),
        eq(integrations.orgId, source.orgId),
        eq(integrations.platformType, source.platformType),
        eq(integrations.platformStoreUrl, source.platformStoreUrl),
      ),
    });
  }

  async findByPlatformDomain(domain: string, platformType: string) {
    return await this.db.query.integrations.findFirst({
      where: and(
        eq(integrations.platformStoreUrl, domain),
        eq(integrations.platformType, platformType),
      ),
    });
  }

  /**
   * The few store columns webhook ingestion needs, by shop domain. Runs on
   * every store webhook, so it reads only what the producer and its admit
   * hooks use instead of the whole row.
   */
  async findIngestTargetByPlatformDomain(domain: string, platformType: string) {
    const [row] = await this.db
      .select({
        id: integrations.id,
        orgId: integrations.orgId,
        platformType: integrations.platformType,
        billingPlanId: integrations.billingPlanId,
        legacyPlanFeatures: integrations.legacyPlanFeatures,
        shippingNotificationsEnabled: integrations.shippingNotificationsEnabled,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.platformStoreUrl, domain),
          eq(integrations.platformType, platformType),
        ),
      )
      .limit(1);
    return row;
  }

  /**
   * The Shopify store and its organization's members in one statement, for
   * the auth guard. Members come owner first, then in creation order, so the
   * member the guard picks is the same on every request.
   */
  async findShopifyAccessByDomain(domain: string): Promise<
    | {
        integration: typeof integrations.$inferSelect;
        memberships: (typeof memberships.$inferSelect)[];
      }
    | undefined
  > {
    const rows = await this.db
      .select({ integration: integrations, membership: memberships })
      .from(integrations)
      .leftJoin(memberships, eq(memberships.orgId, integrations.orgId))
      .where(
        and(
          eq(integrations.platformStoreUrl, domain),
          eq(integrations.platformType, 'shopify'),
        ),
      )
      .orderBy(
        asc(integrations.id),
        desc(sql<boolean>`${memberships.role} = 'owner'`),
        asc(memberships.createdAt),
        asc(memberships.id),
      );
    const first = rows[0];
    if (!first) return undefined;
    return {
      integration: first.integration,
      memberships: rows.flatMap((row) =>
        row.integration.id === first.integration.id && row.membership
          ? [row.membership]
          : [],
      ),
    };
  }

  async findByOrgAndPlatformDomain(
    orgId: string,
    domain: string,
    platformType: string,
  ) {
    return await this.db.query.integrations.findFirst({
      where: and(
        eq(integrations.orgId, orgId),
        eq(integrations.platformStoreUrl, domain),
        eq(integrations.platformType, platformType),
      ),
    });
  }

  async findActiveByOrgAndPlatform(orgId: string, platformType: string) {
    return await this.db.query.integrations.findFirst({
      where: and(
        eq(integrations.orgId, orgId),
        eq(integrations.platformType, platformType),
        eq(integrations.isActive, true),
      ),
    });
  }

  /** Installed Shopify stores billed through a Shopify app subscription. */
  async findActiveShopifySubscriptions() {
    return await this.db.query.integrations.findMany({
      where: and(
        eq(integrations.platformType, 'shopify'),
        eq(integrations.isActive, true),
        isNotNull(integrations.shopifySubscriptionId),
        eq(integrations.shopifyHostedBilling, false),
      ),
    });
  }

  /**
   * Hosted-billing stores with only the columns the minute sweep uses to
   * decide which are due. The sweep loads the full row for those alone.
   */
  async findActiveShopifyHostedSweepCandidates() {
    return await this.db
      .select({
        id: integrations.id,
        shopifyHostedCheckoutPending: integrations.shopifyHostedCheckoutPending,
        shopifyHostedObservedAt: integrations.shopifyHostedObservedAt,
        shopifyHostedCycleEndAt: integrations.shopifyHostedCycleEndAt,
        shopifyHostedTrialEndsAt: integrations.shopifyHostedTrialEndsAt,
        shopifyHostedPendingAt: integrations.shopifyHostedPendingAt,
        shopifyHostedCancelAt: integrations.shopifyHostedCancelAt,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.platformType, 'shopify'),
          eq(integrations.isActive, true),
          sql`(${integrations.shopifyHostedBilling} OR ${integrations.shopifyHostedCheckoutPending})`,
        ),
      );
  }

  async recordShopifyShopGid(
    current: ShopifyBillingIdentity,
    shopGid: string,
  ): Promise<boolean> {
    const [saved] = await this.db
      .update(integrations)
      .set({ shopifyShopGid: shopGid })
      .where(
        and(
          installedShopifyStore(current),
          sql`(${integrations.shopifyShopGid} IS NULL OR ${integrations.shopifyShopGid} = ${shopGid})`,
        ),
      )
      .returning({ id: integrations.id });
    return Boolean(saved);
  }

  /**
   * Ends a hosted checkout that changes nothing locally, such as a free
   * Starter selection by a store already on Akeed's own Starter grant.
   */
  async endShopifyHostedCheckout(current: IntegrationRecord): Promise<boolean> {
    const [saved] = await this.db
      .update(integrations)
      .set({ shopifyHostedCheckoutPending: false })
      .where(
        and(
          installedShopifyStore(current),
          sameShopifyBillingVersion(current),
          eq(integrations.shopifyHostedCheckoutPending, true),
        ),
      )
      .returning({ id: integrations.id });
    return Boolean(saved);
  }

  async beginShopifyHostedCheckout(
    current: IntegrationRecord,
  ): Promise<boolean> {
    const [saved] = await this.db
      .update(integrations)
      .set({ shopifyHostedCheckoutPending: true })
      .where(
        and(installedShopifyStore(current), sameShopifyBillingVersion(current)),
      )
      .returning({ id: integrations.id });
    return Boolean(saved);
  }

  /** Apply a verified Partner observation without replacing a concurrent checkout or uninstall. */
  async applyShopifyHostedSubscription(
    current: IntegrationRecord,
    update: ShopifyHostedSubscriptionUpdate,
  ): Promise<boolean> {
    const { observedAt, planHandle, planId, status } = update;
    const hasPlan = planHandle !== null && planId !== null;
    const active = isBillingStatusActive(status);
    // The same plan starts a new period only when the store had no paid
    // subscription: paid-through days or a lapsed plan. A live subscriber
    // keeps its anchor, and with it any grandfathered allowance.
    const resumesPaidPlan =
      current.billingStatus === PAID_THROUGH_BILLING_STATUS ||
      (!isBillingStatusActive(current.billingStatus, current.paidThroughAt) &&
        current.billingStatus !== 'frozen');
    const startsNewPlan =
      hasPlan &&
      active &&
      update.transition === 'plan_change' &&
      (planId !== current.billingPlanId || resumesPaidPlan);
    if (!hasPlan && !current.shopifyHostedBilling) return false;
    if (
      !hasPlan &&
      (current.billingStatus === PAID_THROUGH_BILLING_STATUS ||
        (current.billingPlanId === 'starter' &&
          !current.shopifyHostedPlanHandle))
    ) {
      return false;
    }
    const [saved] = await this.db
      .update(integrations)
      .set({
        shopifyHostedBilling: true,
        shopifyHostedCheckoutPending: false,
        shopifyHostedObservedAt: observedAt,
        shopifyHostedPlanHandle: planHandle ?? current.shopifyHostedPlanHandle,
        shopifyHostedCycleStartAt:
          update.cycleStartAt ?? current.shopifyHostedCycleStartAt,
        shopifyHostedCycleEndAt:
          update.cycleEndAt ?? current.shopifyHostedCycleEndAt,
        shopifyHostedTrialEndsAt:
          update.trialEndsAt === undefined
            ? current.shopifyHostedTrialEndsAt
            : update.trialEndsAt,
        shopifyHostedPendingPlanHandle: update.pendingPlanHandle ?? null,
        shopifyHostedPendingAt: update.pendingAt ?? null,
        shopifyHostedCancelAt: update.cancelAt ?? null,
        ...(update.usageMetered === undefined
          ? {}
          : { shopifyHostedUsageMetered: update.usageMetered }),
        billingPlanId: hasPlan && active ? planId : current.billingPlanId,
        billingStatus: status,
        billingStatusUpdatedAt: observedAt,
        billingCanceledAt: isSubscriptionCancellation(status)
          ? (current.billingCanceledAt ?? observedAt)
          : null,
        ...(hasPlan && active
          ? {
              pendingBillingPlanId: null,
              metadata: metadataWithoutRenewal,
              paidThroughAt: null,
            }
          : {}),
        ...(startsNewPlan
          ? { billingActivatedAt: update.cycleStartAt ?? observedAt }
          : {}),
        ...(update.allowanceCountryCode
          ? {
              allowanceCountryCode: sql`COALESCE(${integrations.allowanceCountryCode}, ${update.allowanceCountryCode})`,
            }
          : {}),
        updatedAt: observedAt,
      })
      .where(
        and(
          installedShopifyStore(current),
          sameShopifyBillingVersion(current),
          isNotNull(integrations.shopifyShopGid),
          eq(integrations.shopifyHostedBilling, current.shopifyHostedBilling),
          sql`${integrations.shopifyHostedObservedAt} IS NOT DISTINCT FROM ${current.shopifyHostedObservedAt}::timestamptz`,
          sql`(${integrations.shopifyHostedObservedAt} IS NULL OR ${integrations.shopifyHostedObservedAt} < ${observedAt}::timestamptz)`,
        ),
      )
      .returning({ id: integrations.id });
    return Boolean(saved);
  }

  async updateLegacyShopifyBilling(
    current: IntegrationRecord,
    updates: Partial<typeof integrations.$inferInsert>,
  ) {
    const [saved] = await this.db
      .update(integrations)
      .set({
        ...updates,
        ...(updates.pendingBillingPlanId === null ||
        updates.shopifySubscriptionId === null
          ? { metadata: metadataWithoutRenewal }
          : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          installedShopifyStore(current),
          sameShopifyBillingVersion(current),
          eq(integrations.shopifyHostedBilling, false),
        ),
      )
      .returning();
    return saved;
  }

  async beginShopifyBillingCheckout(params: {
    integrationId: string;
    orgId: string;
    planId: BillingPlanId;
    initiatedAt: string;
    observedStatusAt: string | null;
    renewal: SubscriptionRenewalCheckout | null;
  }): Promise<void> {
    const { renewal, observedStatusAt } = params;
    // The provider call may have overlapped a status change on the old plan.
    // Record renewal intent only while that same active subscription survives.
    const metadata = renewal
      ? sql`CASE
          WHEN ${integrations.billingStatus} = 'active'
            AND ${integrations.billingStatusUpdatedAt} IS NOT DISTINCT FROM ${observedStatusAt}::timestamptz
            AND ${integrations.shopifySubscriptionId} = ${renewal.previousSubscriptionId}
            AND ${integrations.billingPlanId} = ${renewal.planId}
          THEN COALESCE(${integrations.metadata}, '{}'::jsonb) || jsonb_build_object(
            ${RENEWAL_CHECKOUT_METADATA_KEY}::text, ${JSON.stringify(renewal)}::jsonb
          )
          ELSE ${metadataWithoutRenewal}
        END`
      : metadataWithoutRenewal;
    await this.db
      .update(integrations)
      .set({
        pendingBillingPlanId: params.planId,
        billingInitiatedAt: params.initiatedAt,
        updatedAt: params.initiatedAt,
        metadata,
      })
      .where(
        and(
          eq(integrations.id, params.integrationId),
          eq(integrations.orgId, params.orgId),
          eq(integrations.platformType, 'shopify'),
          eq(integrations.isActive, true),
          eq(integrations.shopifyHostedBilling, false),
        ),
      );
  }

  /** Keep a delayed Shopify read from overwriting a concurrent billing update. */
  async reconcileShopifySubscriptionStatus(
    current: Pick<
      typeof integrations.$inferSelect,
      'id' | 'orgId' | 'billingStatusUpdatedAt'
    >,
    subscriptionId: string,
    updates: SubscriptionStatusUpdate,
  ): Promise<boolean> {
    return this.updateCurrentShopifySubscriptionStatus(
      current,
      subscriptionId,
      updates,
      current.billingStatusUpdatedAt,
    );
  }

  async updateCurrentShopifySubscriptionStatus(
    current: Pick<typeof integrations.$inferSelect, 'id' | 'orgId'>,
    subscriptionId: string,
    updates: SubscriptionStatusUpdate,
    expectedStatusAt?: string | null,
  ): Promise<boolean> {
    const cancelled = isSubscriptionCancellation(updates.billingStatus);
    const alreadyCancelled = sql`${integrations.billingStatus} IN ('cancelled', 'canceled')`;
    const active = eq(integrations.billingStatus, 'active');
    const keepRenewal = cancelled
      ? sql`(${active} OR ${alreadyCancelled})`
      : updates.billingStatus === 'active'
        ? active
        : sql`false`;
    const [saved] = await this.db
      .update(integrations)
      .set({
        ...updates,
        billingCanceledAt: cancelled
          ? sql`CASE WHEN ${alreadyCancelled} THEN COALESCE(${integrations.billingCanceledAt}, ${updates.billingCanceledAt}::timestamptz) ELSE ${updates.billingCanceledAt}::timestamptz END`
          : updates.billingCanceledAt,
        metadata: sql`CASE WHEN ${keepRenewal} THEN ${integrations.metadata} ELSE ${metadataWithoutRenewal} END`,
        updatedAt: updates.billingStatusUpdatedAt,
      })
      .where(
        and(
          eq(integrations.id, current.id),
          eq(integrations.orgId, current.orgId),
          eq(integrations.platformType, 'shopify'),
          eq(integrations.isActive, true),
          eq(integrations.shopifyHostedBilling, false),
          eq(integrations.shopifySubscriptionId, subscriptionId),
          expectedStatusAt !== undefined
            ? sql`${integrations.billingStatusUpdatedAt} IS NOT DISTINCT FROM ${expectedStatusAt}::timestamptz`
            : undefined,
        ),
      )
      .returning({ id: integrations.id });

    return Boolean(saved);
  }

  /**
   * A paid subscriber whose Shopify subscription was replaced by a free one:
   * the plan stays usable until `paidThroughAt`, with no subscription. Matches
   * only the row as it was read, so a concurrent billing change wins.
   */
  async endShopifySubscriptionForFreePlan(
    current: Pick<
      typeof integrations.$inferSelect,
      'id' | 'orgId' | 'billingStatusUpdatedAt'
    >,
    subscriptionId: string,
    paidThroughAt: string,
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const [saved] = await this.db
      .update(integrations)
      .set({
        billingStatus: PAID_THROUGH_BILLING_STATUS,
        paidThroughAt,
        billingStatusUpdatedAt: now,
        billingCanceledAt: null,
        shopifySubscriptionId: null,
        pendingBillingPlanId: null,
        shopifyHostedCheckoutPending: false,
        metadata: metadataWithoutRenewal,
        updatedAt: now,
      })
      .where(
        and(
          eq(integrations.id, current.id),
          eq(integrations.orgId, current.orgId),
          eq(integrations.platformType, 'shopify'),
          eq(integrations.isActive, true),
          eq(integrations.shopifyHostedBilling, false),
          eq(integrations.shopifySubscriptionId, subscriptionId),
          eq(integrations.billingStatus, 'active'),
          sql`${integrations.billingStatusUpdatedAt} IS NOT DISTINCT FROM ${current.billingStatusUpdatedAt}::timestamptz`,
        ),
      )
      .returning({ id: integrations.id });
    return Boolean(saved);
  }

  async create(data: typeof integrations.$inferInsert) {
    const [result] = await this.db
      .insert(integrations)
      .values(data)
      .returning();
    return result;
  }

  async upsertShopifyIntegration(
    orgId: string,
    shopDomain: string,
    patformType: string,
    accessToken: string,
    expiresAt?: string,
    /** Install writes the credential row in the same transaction. */
    tx?: Transaction,
  ) {
    const db = tx ?? this.db;
    const [existing] = await db
      .select({ id: integrations.id, isActive: integrations.isActive })
      .from(integrations)
      .where(
        and(
          eq(integrations.platformStoreUrl, shopDomain),
          eq(integrations.platformType, patformType),
        ),
      )
      .limit(1);
    const encryptedAccessToken = this.encryptAccessToken(accessToken);

    if (existing) {
      const [updated] = await db
        .update(integrations)
        .set({
          orgId,
          platformType: patformType,
          platformStoreUrl: shopDomain,
          accessToken: encryptedAccessToken,
          expiresAt,
          isActive: true,
          // A reinstall (inactive -> active) must re-run plan selection: the
          // uninstall cancelled the Shopify subscription. Also covers rows
          // uninstalled before the uninstall webhook reset onboarding, or a
          // missed app/uninstalled delivery.
          ...(existing.isActive
            ? {}
            : { onboardingStatus: 'pending' as const }),
          // A reinstall inside the 48-hour window keeps the store's history:
          // clearing the uninstall time cancels its scheduled deletion.
          uninstalledAt: null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(integrations.id, existing.id))
        .returning();
      return updated;
    }

    const [created] = await db
      .insert(integrations)
      .values({
        orgId,
        platformType: patformType,
        platformStoreUrl: shopDomain,
        accessToken: encryptedAccessToken,
        expiresAt,
        isActive: true,
      })
      .returning();

    return created;
  }

  async deleteById(id: string) {
    const results = await this.db
      .delete(integrations)
      .where(eq(integrations.id, id))
      .returning({ id: integrations.id });

    return results.length;
  }

  async updateById(
    id: string,
    updates: Partial<typeof integrations.$inferInsert>,
    preference?: { orgId: string; acknowledgmentAvailable: boolean },
  ) {
    const nextUpdates = { ...updates };
    const cancellationRevision =
      nextUpdates.customerCancellationMode === 'tag_order'
        ? {
            customerCancellationRevision: sql`${integrations.customerCancellationRevision} + CASE WHEN ${integrations.customerCancellationMode} <> 'tag_order' THEN 1 ELSE 0 END`,
          }
        : {};
    // A completed checkout or a plan without a Shopify subscription can
    // no longer use the previous checkout as renewal evidence.
    if (
      (nextUpdates.pendingBillingPlanId === null ||
        nextUpdates.shopifySubscriptionId === null) &&
      nextUpdates.metadata === undefined
    ) {
      nextUpdates.metadata = metadataWithoutRenewal;
    }
    if (typeof nextUpdates.accessToken === 'string') {
      nextUpdates.accessToken = this.encryptAccessToken(
        nextUpdates.accessToken,
      );
    }

    if (
      preference &&
      (typeof nextUpdates.acknowledgmentEnabled === 'boolean' ||
        nextUpdates.customerCancellationMode !== undefined)
    ) {
      const enabled = nextUpdates.acknowledgmentEnabled;
      // Determine consent time from the locked value, not a stale settings read.
      delete nextUpdates.acknowledgmentEnabledAt;
      return this.db.transaction(async (tx) => {
        const [source] = await tx
          .select({ enabled: integrations.acknowledgmentEnabled })
          .from(integrations)
          .where(
            and(
              eq(integrations.id, id),
              eq(integrations.orgId, preference.orgId),
              eq(integrations.isActive, true),
            ),
          )
          .for('update');
        if (!source) return undefined;
        const [saved] = await tx
          .update(integrations)
          .set({
            ...nextUpdates,
            ...(typeof enabled === 'boolean'
              ? acknowledgmentPreferenceUpdates(
                  source.enabled,
                  enabled,
                  preference.acknowledgmentAvailable,
                )
              : {}),
            ...cancellationRevision,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(integrations.id, id),
              eq(integrations.orgId, preference.orgId),
            ),
          )
          .returning();
        return saved;
      });
    }
    const [result] = await this.db
      .update(integrations)
      .set({
        ...nextUpdates,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(integrations.id, id))
      .returning();

    return result;
  }

  /**
   * Saves (or, with null, clears) the store's logo and banner URLs and
   * returns the ones they replaced, read under a row lock so two saves never
   * both see the same previous files. Undefined: no such store in the org.
   */
  async replaceLogo(
    integrationId: string,
    orgId: string,
    next: { logoUrl: string; logoBannerUrl: string } | null,
  ): Promise<
    { logoUrl: string | null; logoBannerUrl: string | null } | undefined
  > {
    return this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          logoUrl: integrations.logoUrl,
          logoBannerUrl: integrations.logoBannerUrl,
        })
        .from(integrations)
        .where(
          and(
            eq(integrations.id, integrationId),
            eq(integrations.orgId, orgId),
          ),
        )
        .for('update');
      if (!current) return undefined;
      const now = new Date().toISOString();
      await tx
        .update(integrations)
        .set({
          logoUrl: next?.logoUrl ?? null,
          logoBannerUrl: next?.logoBannerUrl ?? null,
          logoUpdatedAt: next ? now : null,
          updatedAt: now,
        })
        .where(
          and(
            eq(integrations.id, integrationId),
            eq(integrations.orgId, orgId),
          ),
        );
      return current;
    });
  }

  /**
   * Staff switch the logo header for one store (on by default). The change and its audit row
   * are written together. False: no such store.
   */
  async setLogoHeaderEnabled(
    integrationId: string,
    enabled: boolean,
    audit: { userId: string; requestId?: string },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          orgId: integrations.orgId,
          enabled: integrations.logoHeaderEnabled,
        })
        .from(integrations)
        .where(eq(integrations.id, integrationId))
        .for('update');
      if (!current) return false;
      await tx
        .update(integrations)
        .set({
          logoHeaderEnabled: enabled,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(integrations.id, integrationId));
      await tx.insert(adminAccessAudit).values({
        userId: audit.userId,
        action: 'store.logo-header.set',
        outcome: 'allowed',
        requestId: audit.requestId,
        targetIntegrationId: integrationId,
        metadata: {
          orgId: current.orgId,
          previous: current.enabled,
          enabled,
        },
      });
      return true;
    });
  }

  /**
   * Staff remove a store's paid-through date (e.g. the old charge was
   * refunded by hand). A store using it right now loses the plan and reads as
   * cancelled, exactly as when the date passes. Audited like other staff
   * changes.
   */
  async clearPaidThrough(
    integrationId: string,
    audit: { userId: string; requestId?: string },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          orgId: integrations.orgId,
          billingStatus: integrations.billingStatus,
          paidThroughAt: integrations.paidThroughAt,
        })
        .from(integrations)
        .where(eq(integrations.id, integrationId))
        .for('update');
      if (!current) return false;
      const now = new Date().toISOString();
      const inPaidThrough =
        current.billingStatus?.trim().toLowerCase() ===
        PAID_THROUGH_BILLING_STATUS;
      await tx
        .update(integrations)
        .set({
          paidThroughAt: null,
          ...(inPaidThrough
            ? {
                billingStatus: 'cancelled',
                billingStatusUpdatedAt: now,
                billingCanceledAt: now,
              }
            : {}),
          updatedAt: now,
        })
        .where(eq(integrations.id, integrationId));
      await tx.insert(adminAccessAudit).values({
        userId: audit.userId,
        action: 'store.paid-through.clear',
        outcome: 'allowed',
        requestId: audit.requestId,
        targetIntegrationId: integrationId,
        metadata: {
          orgId: current.orgId,
          previousPaidThroughAt: current.paidThroughAt,
          previousBillingStatus: current.billingStatus,
        },
      });
      return true;
    });
  }

  /** The logo columns of one store, for staff. */
  async findLogoState(integrationId: string) {
    const [row] = await this.db
      .select({
        logoUrl: integrations.logoUrl,
        logoBannerUrl: integrations.logoBannerUrl,
        logoUpdatedAt: integrations.logoUpdatedAt,
        logoHeaderEnabled: integrations.logoHeaderEnabled,
      })
      .from(integrations)
      .where(eq(integrations.id, integrationId))
      .limit(1);
    return row;
  }

  async markShopifyUninstalled(
    integrationId: string,
    occurredAt = new Date().toISOString(),
  ) {
    return this.db.transaction(async (tx) => {
      // Read under a lock first: the paid-through rule needs the billing
      // state as it was just before this uninstall, and a concurrent
      // subscription webhook must not change it in between.
      const [current] = await tx
        .select({
          billingPlanId: integrations.billingPlanId,
          billingStatus: integrations.billingStatus,
          billingActivatedAt: integrations.billingActivatedAt,
          billingCanceledAt: integrations.billingCanceledAt,
          shopifySubscriptionId: integrations.shopifySubscriptionId,
          paidThroughAt: integrations.paidThroughAt,
          uninstalledAt: integrations.uninstalledAt,
        })
        .from(integrations)
        .where(eq(integrations.id, integrationId))
        .for('update');
      const paidThroughAt = current
        ? resolvePaidThroughAtUninstall(current, occurredAt)
        : null;

      const [updated] = await tx
        .update(integrations)
        .set({
          ...(paidThroughAt ? { paidThroughAt } : {}),
          isActive: false,
          accessToken: null,
          webhookSecret: null,
          expiresAt: null,
          billingStatus: 'cancelled',
          pendingBillingPlanId: null,
          metadata: metadataWithoutRenewal,
          // Shopify cancels app subscriptions on uninstall; the id is dead.
          shopifySubscriptionId: null,
          // Keep billingPlanId so onboarding can show the recovery banner.
          onboardingStatus: 'pending',
          billingCanceledAt: sql`COALESCE(${integrations.billingCanceledAt}, ${occurredAt})`,
          billingStatusUpdatedAt: occurredAt,
          // Starts the 48-hour window; the store's data is kept until then.
          // A redelivered uninstall keeps the first time, so it can't
          // extend the window.
          uninstalledAt: sql`COALESCE(${integrations.uninstalledAt}, ${occurredAt})`,
          updatedAt: occurredAt,
        })
        .where(eq(integrations.id, integrationId))
        .returning();

      // The access token is gone, so its refresh token goes too.
      await tx
        .delete(shopifyOfflineCredentials)
        .where(eq(shopifyOfflineCredentials.integrationId, integrationId));

      // The plan as it was at uninstall, for admin: a reinstall or a new plan
      // later overwrites the integration's billing columns.
      const paidThroughAtUninstall =
        paidThroughAt ??
        (current &&
        isPaidThroughLive(current.paidThroughAt, new Date(occurredAt))
          ? current.paidThroughAt
          : null);
      await tx
        .update(adminStoreLifecycles)
        .set({
          uninstalledAt: occurredAt,
          uninstallPlanId: current?.billingPlanId ?? null,
          uninstallBillingStatus: current
            ? effectiveBillingStatus(
                current.billingStatus,
                current.paidThroughAt,
                new Date(occurredAt),
              )
            : null,
          uninstallPaidThroughAt: paidThroughAtUninstall,
          updatedAt: occurredAt,
          provenance: sql`COALESCE(${adminStoreLifecycles.provenance}, '{}'::jsonb) || '{"uninstall":"captured_exact"}'::jsonb`,
        })
        .where(
          and(
            eq(adminStoreLifecycles.integrationId, integrationId),
            isNull(adminStoreLifecycles.uninstalledAt),
          ),
        );

      return updated;
    });
  }

  /**
   * Shopify stores still uninstalled whose 48-hour window has closed, oldest
   * first. Rows uninstalled before `uninstalled_at` existed stay NULL and are
   * left to shop/redact.
   */
  async findUninstalledShopifyDueForDeletion(cutoff: string, limit = 100) {
    return this.db
      .select({
        id: integrations.id,
        orgId: integrations.orgId,
        platformStoreUrl: integrations.platformStoreUrl,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.platformType, 'shopify'),
          eq(integrations.isActive, false),
          isNotNull(integrations.uninstalledAt),
          lte(integrations.uninstalledAt, cutoff),
        ),
      )
      .orderBy(integrations.uninstalledAt)
      .limit(limit);
  }

  private encryptAccessToken(accessToken: string): string {
    const encryptionKey = this.configService.getOrThrow<string>(
      'SHOPIFY_TOKEN_ENCRYPTION_KEY',
    );
    return encryptToken(accessToken, encryptionKey);
  }
}
