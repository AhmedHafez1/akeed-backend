import { SHOPIFY_OVERAGE_EVENT_HANDLE } from '../../../../shared/config/shopify-overage.config';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CapacityRecoveryProducer } from '../../../../modules/capacity-recovery/capacity-recovery.producer';
import { resolveAllowanceCountry } from '../../../../shared/billing/basic-allowance-countries';
import { isBillingPlanId } from '../../../../shared/billing/billing-plan';
import {
  buildShopifyHostedPricingUrl,
  getShopifyAppPricingConfig,
} from '../../../../shared/config/shopify-app-pricing.config';
import {
  buildBackendLog,
  normalizeError,
} from '../../../../shared/logging/backend-log.util';
import { isBillingStatusActive } from '../../../../shared/utils/billing.util';
import { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import type { integrations } from '../../../database/schema';
import { ShopifyApiService } from './shopify-api.service';
import type { ShopifyHostedStatusHint } from '../subscription-sync/shopify-subscription-sync.constants';
import { ShopifyPartnerSubscriptionClient } from './shopify-partner-subscription.client';

type Integration = typeof integrations.$inferSelect;
type RefreshResult = 'legacy' | 'hosted' | 'unavailable';

const SWEEP_STALE_AFTER_MS = 6 * 60 * 60_000;
/**
 * How long an app open may reuse the saved subscription read. Plan changes
 * reach the row through `app_subscriptions/update` and the sweep; asking
 * Shopify on every open added a Partner API call to each app start.
 */
export const APP_READ_FRESH_FOR_MS = 5 * 60_000;

/** True when a cycle, trial, downgrade or cancel date passed after the read. */
function hostedBoundaryPassedSince(
  integration: HostedSweepFields,
  observedAt: number,
  now: number,
): boolean {
  return [
    integration.shopifyHostedCycleEndAt,
    integration.shopifyHostedTrialEndsAt,
    integration.shopifyHostedPendingAt,
    integration.shopifyHostedCancelAt,
  ].some((boundary) => {
    const at = boundary ? Date.parse(boundary) : NaN;
    return Number.isFinite(at) && at <= now && observedAt < at;
  });
}

/** The columns the periodic sweep reads to decide whether a store is due. */
export type HostedSweepFields = Pick<
  Integration,
  | 'shopifyHostedCheckoutPending'
  | 'shopifyHostedObservedAt'
  | 'shopifyHostedCycleEndAt'
  | 'shopifyHostedTrialEndsAt'
  | 'shopifyHostedPendingAt'
  | 'shopifyHostedCancelAt'
>;

@Injectable()
export class ShopifyHostedBillingService {
  private readonly logger = new Logger(ShopifyHostedBillingService.name);
  private readonly inFlight = new Map<string, Promise<RefreshResult>>();

  constructor(
    private readonly config: ConfigService,
    private readonly shopify: ShopifyApiService,
    private readonly partner: ShopifyPartnerSubscriptionClient,
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly capacityRecovery: CapacityRecoveryProducer,
  ) {}

  get mode() {
    return getShopifyAppPricingConfig(this.config).mode;
  }

  shouldRefresh(integration: Integration): boolean {
    const { mode, partner } = getShopifyAppPricingConfig(this.config);
    return Boolean(
      integration.platformType === 'shopify' &&
      integration.isActive &&
      ((mode !== 'legacy' && partner !== null) ||
        integration.shopifyHostedBilling ||
        integration.shopifyHostedCheckoutPending),
    );
  }

  /**
   * Whether the periodic sweep should read this store now. Webhooks and the
   * app's own reads cover changes; the sweep catches a missed webhook, a
   * pending checkout and a cycle, downgrade or cancel date that has passed.
   */
  isSweepDue(integration: HostedSweepFields, now = Date.now()): boolean {
    if (integration.shopifyHostedCheckoutPending) return true;
    const observedAt = integration.shopifyHostedObservedAt
      ? Date.parse(integration.shopifyHostedObservedAt)
      : NaN;
    if (!Number.isFinite(observedAt)) return true;
    if (now - observedAt >= SWEEP_STALE_AFTER_MS) return true;
    return hostedBoundaryPassedSince(integration, observedAt, now);
  }

  async startCheckout(integration: Integration): Promise<string> {
    const { mode, appHandle } = getShopifyAppPricingConfig(this.config);
    if (mode !== 'hosted' || !appHandle) throw this.checkoutUnavailable();
    const url = buildShopifyHostedPricingUrl(
      integration.platformStoreUrl,
      appHandle,
    );
    if (
      !(await this.integrationsRepo.beginShopifyHostedCheckout(integration))
    ) {
      throw this.checkoutUnavailable();
    }
    return url;
  }

  refresh(
    integration: Integration,
    statusHint?: ShopifyHostedStatusHint,
  ): Promise<RefreshResult> {
    if (!this.shouldRefresh(integration)) return Promise.resolve('legacy');
    // A webhook's status must be applied, so it never joins a plain read.
    if (statusHint) return this.readAndApply(integration, statusHint);
    const pending = this.inFlight.get(integration.id);
    if (pending) return pending;
    const check = this.readAndApply(integration).finally(() => {
      this.inFlight.delete(integration.id);
    });
    this.inFlight.set(integration.id, check);
    return check;
  }

  async refreshForApp(
    integration: Integration,
    options: { live?: boolean } = {},
  ): Promise<Integration> {
    if (!this.shouldRefresh(integration)) return integration;
    if (!options.live && this.canReuseAppRead(integration)) return integration;
    if ((await this.refresh(integration)) !== 'hosted') return integration;
    const latest = await this.integrationsRepo.findById(integration.id);
    return latest?.orgId === integration.orgId ? latest : integration;
  }

  /**
   * An app open reuses a recent read only for an active plan with no checkout
   * pending and no billing date passed since. A store without an
   * active plan is always read live, so a stale row never shows it a buy or
   * renew prompt.
   */
  private canReuseAppRead(integration: Integration, now = Date.now()) {
    if (integration.shopifyHostedCheckoutPending) return false;
    if (
      !isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
        new Date(now),
      )
    ) {
      return false;
    }
    const observedAt = integration.shopifyHostedObservedAt
      ? Date.parse(integration.shopifyHostedObservedAt)
      : NaN;
    if (!Number.isFinite(observedAt)) return false;
    if (now - observedAt >= APP_READ_FRESH_FOR_MS) return false;
    return !hostedBoundaryPassedSince(integration, observedAt, now);
  }

  private async readAndApply(
    integration: Integration,
    statusHint?: ShopifyHostedStatusHint,
  ): Promise<RefreshResult> {
    const observedAt = new Date().toISOString();
    try {
      let shopGid = integration.shopifyShopGid;
      if (!shopGid) {
        shopGid = await this.shopify.getShopGid(integration);
        const stored = await this.integrationsRepo.recordShopifyShopGid(
          integration,
          shopGid,
        );
        if (!stored) return 'unavailable';
      }
      const subscription = await this.partner.getActiveSubscription(shopGid);

      if (!subscription) {
        if (!integration.shopifyHostedBilling) return 'legacy';
        const termEnd =
          integration.shopifyHostedCycleEndAt ??
          integration.shopifyHostedTrialEndsAt;
        if (
          integration.shopifyHostedCancelAt &&
          termEnd &&
          termEnd > observedAt
        ) {
          return 'hosted';
        }
        // The local Starter grant is still valid after a free Shopify
        // selection disappears. Paid-through on reinstall is also local.
        if (
          integration.billingPlanId === 'starter' ||
          integration.billingStatus === 'paid_through' ||
          integration.billingStatus === 'cancelled'
        ) {
          return 'hosted';
        }
        const saved =
          await this.integrationsRepo.applyShopifyHostedSubscription(
            { ...integration, shopifyShopGid: shopGid },
            {
              planHandle: null,
              planId: null,
              status: 'cancelled',
              usageMetered: false,
              cycleStartAt: null,
              cycleEndAt: null,
              observedAt,
              transition: 'preserve',
            },
          );
        return saved ? 'hosted' : 'unavailable';
      }

      const handle = subscription.planHandle;
      const legacyId = subscription.legacySubscriptionId;
      if (
        !integration.shopifyHostedBilling &&
        legacyId &&
        (!handle ||
          legacyId === integration.shopifySubscriptionId ||
          Boolean(integration.pendingBillingPlanId))
      ) {
        return 'legacy';
      }
      if (
        !handle ||
        !isBillingPlanId(handle) ||
        (handle !== 'starter' && subscription.billingPeriod !== 'EVERY_30_DAYS')
      ) {
        this.logProblem(integration, 'unmapped_subscription');
        return 'unavailable';
      }
      // A free Starter selection by a store on Akeed's own Starter grant
      // changes no plan, and the hosted record never takes it. It only ends
      // the checkout, so the sweep stops reading it as unfinished.
      if (
        handle === 'starter' &&
        !integration.shopifyHostedBilling &&
        integration.billingPlanId === 'starter' &&
        !integration.shopifyHostedPlanHandle
      ) {
        if (
          integration.shopifyHostedCheckoutPending &&
          !(await this.integrationsRepo.endShopifyHostedCheckout(integration))
        )
          return 'unavailable';
        return 'legacy';
      }

      const cycleStartAt =
        subscription.currentBillingCycle?.startTime.toISOString() ?? null;
      const cycleEndAt =
        subscription.currentBillingCycle?.endTime.toISOString() ?? null;
      const trialEndsAt = subscription.trialEndsAt?.toISOString() ?? null;
      if (
        handle !== 'starter' &&
        (!(cycleStartAt || trialEndsAt) ||
          (cycleStartAt && cycleStartAt > observedAt))
      ) {
        this.logProblem(integration, 'unknown_billing_period');
        return 'unavailable';
      }
      const hasAccess = isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
      );
      // A subscription chosen during paid-through days is charged from now,
      // so it starts a new period with a full allowance, like a new month.
      const newPaidPeriod =
        handle !== 'starter' &&
        (integration.billingPlanId !== handle ||
          integration.billingStatus === 'paid_through' ||
          (!hasAccess && integration.billingStatus !== 'frozen'));
      // Shopify's free selection is distinct from Akeed's one-time grant.
      // A store without that grant picks Starter through the normal local flow.
      // The Partner API has no frozen flag: the subscription webhook's status
      // freezes or unfreezes the plan, and a plain read keeps a frozen store
      // frozen until a new paid plan starts.
      const status =
        handle === 'starter'
          ? integration.billingPlanId === 'starter' ||
            integration.billingStatus === 'paid_through'
            ? (integration.billingStatus ?? 'cancelled')
            : 'cancelled'
          : (statusHint ??
            (!newPaidPeriod && integration.billingStatus === 'frozen'
              ? 'frozen'
              : 'active'));
      const usageMetered = subscription.usageHandles.includes(
        SHOPIFY_OVERAGE_EVENT_HANDLE,
      );
      if (handle !== 'starter' && !usageMetered) {
        // Extra messages stay off until Shopify lists the meter; the handles it
        // did list tell a renamed meter from one missing on the subscription.
        this.logger.log(
          buildBackendLog(ShopifyHostedBillingService.name, {
            action: 'shopify-hosted-meter-missing',
            outcome: 'skipped',
            orgId: integration.orgId,
            integrationId: integration.id,
            planHandle: handle,
            usageHandles: subscription.usageHandles,
          }),
        );
      }
      const allowanceCountryCode = resolveAllowanceCountry(integration);
      const saved = await this.integrationsRepo.applyShopifyHostedSubscription(
        { ...integration, shopifyShopGid: shopGid },
        {
          planHandle: handle,
          planId: handle === 'starter' ? null : handle,
          status,
          cycleStartAt,
          cycleEndAt,
          observedAt,
          transition: newPaidPeriod ? 'plan_change' : 'preserve',
          ...(newPaidPeriod &&
          !integration.allowanceCountryCode &&
          allowanceCountryCode
            ? { allowanceCountryCode }
            : {}),
          trialEndsAt,
          pendingPlanHandle: subscription.pendingUpdate?.planHandle ?? null,
          pendingAt: subscription.pendingUpdate ? cycleEndAt : null,
          cancelAt: subscription.cancelAtEndOfCycle ? cycleEndAt : null,
          usageMetered,
        },
      );
      if (!saved) return 'unavailable';
      if (status === 'active' && (newPaidPeriod || !hasAccess)) {
        await this.capacityRecovery
          .request(
            integration.orgId,
            newPaidPeriod ? 'plan_activated' : 'subscription_active',
          )
          .catch(() =>
            this.logProblem(integration, 'capacity_recovery_failed'),
          );
      }
      return 'hosted';
    } catch (error) {
      this.logProblem(integration, 'subscription_verification_failed', error);
      return 'unavailable';
    }
  }

  private checkoutUnavailable() {
    return new ServiceUnavailableException({
      code: 'SHOPIFY_CHECKOUT_UNAVAILABLE',
      message: 'Shopify checkout is temporarily unavailable.',
    });
  }

  private logProblem(
    integration: Integration,
    reason: string,
    error?: unknown,
  ) {
    this.logger.warn(
      buildBackendLog(ShopifyHostedBillingService.name, {
        action: 'shopify-hosted-subscription-refresh',
        outcome: 'failure',
        orgId: integration.orgId,
        integrationId: integration.id,
        reason,
        ...(error !== undefined && normalizeError(error)),
      }),
    );
  }
}
