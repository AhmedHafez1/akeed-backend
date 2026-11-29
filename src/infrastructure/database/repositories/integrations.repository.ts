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
  isPaidThroughLive,
  PAID_THROUGH_BILLING_STATUS,
} from '../../../shared/utils/billing.util';

type Transaction = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type SubscriptionStatusUpdate = {
  billingStatus: string;
  billingStatusUpdatedAt: string;
  billingCanceledAt: string | null;
};

const metadataWithoutRenewal = sql`COALESCE(${integrations.metadata}, '{}'::jsonb) - ${RENEWAL_CHECKOUT_METADATA_KEY}::text`;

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
      ),
    });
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
          eq(integrations.shopifySubscriptionId, subscriptionId),
          expectedStatusAt !== undefined
            ? sql`${integrations.billingStatusUpdatedAt} IS NOT DISTINCT FROM ${expectedStatusAt}::timestamptz`
            : undefined,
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

    if (preference && typeof nextUpdates.acknowledgmentEnabled === 'boolean') {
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
            ...acknowledgmentPreferenceUpdates(
              source.enabled,
              enabled,
              preference.acknowledgmentAvailable,
            ),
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
