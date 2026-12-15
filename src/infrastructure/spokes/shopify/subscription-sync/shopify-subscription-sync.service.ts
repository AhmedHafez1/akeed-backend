import { setTimeout as delay } from 'node:timers/promises';
import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { isAxiosError } from 'axios';
import {
  buildBackendLog,
  normalizeError,
} from '../../../../shared/logging/backend-log.util';
import { isPaidBillingPlan } from '../../../../shared/billing/billing-plan';
import { resolvePaidPeriodEndAt } from '../../../../shared/billing/paid-through.policy';
import { isSubscriptionCancellation } from '../../../../shared/billing/subscription-renewal.policy';
import type { ActiveSubscription } from '../../../../shared/ports/subscription-billing.port';
import { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import { ShopifyBillingAdapter } from '../services/shopify-billing.adapter';
import { ShopifyBillingWebhookService } from '../services/shopify-billing-webhook.service';
import { ShopifyHostedBillingService } from '../services/shopify-hosted-billing.service';
import type {
  ShopifyHostedStatusHint,
  ShopifySubscriptionSyncSummary,
} from './shopify-subscription-sync.constants';

/** About 3 sweep reads a second, below the Partner API's 4. */
const HOSTED_SWEEP_SPACING_MS = 300;

/**
 * A store whose sweep read keeps failing (for example a checkout that was
 * never finished) is read again after 2, 4, 8... minutes, at most every
 * 6 hours, instead of every minute. Webhooks and in-app reads still apply
 * at once; the back-off only spaces out the sweep.
 */
const HOSTED_SWEEP_BACKOFF_BASE_MS = 60_000;
const HOSTED_SWEEP_BACKOFF_MAX_MS = 6 * 60 * 60_000;

interface SweepBackoff {
  failures: number;
  retryAt: number;
}

const BLOCKED_STATUSES = new Set([
  'cancelled',
  'canceled',
  'declined',
  'expired',
  'frozen',
]);

function normalize(status: string | null | undefined): string {
  return status?.trim().toLowerCase() ?? '';
}

function isShopFrozenResponse(error: unknown): boolean {
  return (
    isAxiosError(error) &&
    error.response?.status === HttpStatus.PAYMENT_REQUIRED
  );
}

/**
 * Reconciles installed Shopify subscriptions through the billing webhook rules.
 * Shopify's HTTP 402 is a shop-wide freeze. Other request failures leave the
 * stored status unchanged.
 */
@Injectable()
export class ShopifySubscriptionSyncService {
  private readonly logger = new Logger(ShopifySubscriptionSyncService.name);
  private readonly sweepBackoff = new Map<string, SweepBackoff>();

  constructor(
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly billing: ShopifyBillingAdapter,
    private readonly billingWebhook: ShopifyBillingWebhookService,
    @Optional()
    private readonly hostedBilling?: ShopifyHostedBillingService,
  ) {}

  async reconcileAll(): Promise<ShopifySubscriptionSyncSummary> {
    return this.reconcileStores(
      await this.integrationsRepo.findActiveShopifySubscriptions(),
    );
  }

  /**
   * Reads the hosted stores that are due, one at a time and spaced out:
   * the Partner API allows 4 reads a second, shared with in-app reads.
   */
  async reconcileHosted(): Promise<void> {
    const hosted = this.hostedBilling;
    if (!hosted) return;
    const now = Date.now();
    const candidates =
      await this.integrationsRepo.findActiveShopifyHostedSweepCandidates();
    const ids = new Set(candidates.map((candidate) => candidate.id));
    for (const id of this.sweepBackoff.keys())
      if (!ids.has(id)) this.sweepBackoff.delete(id);
    const due = candidates.filter(
      (candidate) =>
        hosted.isSweepDue(candidate) &&
        (this.sweepBackoff.get(candidate.id)?.retryAt ?? 0) <= now,
    );
    for (const [index, candidate] of due.entries()) {
      if (index > 0) await delay(HOSTED_SWEEP_SPACING_MS);
      // The candidate read carries only the due-check columns.
      const store = await this.integrationsRepo.findById(candidate.id);
      if (!store?.isActive || store.platformType !== 'shopify') continue;
      const summary = await this.reconcileStores([store]);
      this.recordSweepOutcome(store, summary.failed > 0);
    }
  }

  private recordSweepOutcome(
    store: { id: string; orgId: string },
    failed: boolean,
  ): void {
    if (!failed) {
      this.sweepBackoff.delete(store.id);
      return;
    }
    const failures = (this.sweepBackoff.get(store.id)?.failures ?? 0) + 1;
    const waitMs = Math.min(
      HOSTED_SWEEP_BACKOFF_BASE_MS * 2 ** failures,
      HOSTED_SWEEP_BACKOFF_MAX_MS,
    );
    this.sweepBackoff.set(store.id, {
      failures,
      retryAt: Date.now() + waitMs,
    });
    this.logger.warn(
      buildBackendLog(ShopifySubscriptionSyncService.name, {
        action: 'shopify-subscription-reconcile.backoff',
        outcome: 'retry',
        orgId: store.orgId,
        integrationId: store.id,
        failures,
        retryInMs: waitMs,
      }),
    );
  }

  async reconcileWebhook(
    integrationId: string,
    orgId: string,
    statusHint?: ShopifyHostedStatusHint,
  ): Promise<void> {
    const store = await this.integrationsRepo.findById(integrationId);
    if (
      !store?.isActive ||
      store.orgId !== orgId ||
      store.platformType !== 'shopify'
    )
      return;
    const summary = await this.reconcileStores([store], statusHint);
    if (summary.failed)
      throw new Error('Shopify billing reconciliation failed');
  }

  private async reconcileStores(
    stores: Awaited<
      ReturnType<IntegrationsRepository['findActiveShopifySubscriptions']>
    >,
    statusHint?: ShopifyHostedStatusHint,
  ): Promise<ShopifySubscriptionSyncSummary> {
    const summary: ShopifySubscriptionSyncSummary = {
      checked: 0,
      unchanged: 0,
      corrected: 0,
      ignored: 0,
      held: 0,
      failed: 0,
    };
    for (const store of stores) {
      if (this.hostedBilling?.shouldRefresh(store)) {
        const result = await this.hostedBilling.refresh(store, statusHint);
        if (result !== 'legacy') {
          summary.checked += 1;
          if (result === 'unavailable') summary.failed += 1;
          continue;
        }
      }
      const subscriptionId = store.shopifySubscriptionId;
      if (!subscriptionId) continue;
      summary.checked += 1;
      try {
        const remote = await this.billing
          .getAppSubscriptionStatus(store, subscriptionId)
          .catch((error: unknown) => {
            if (!isShopFrozenResponse(error)) throw error;
            return null;
          });
        let shopFrozen = remote === null;
        let remoteStatus = remote ? normalize(remote.status) : 'frozen';
        const matches =
          !shopFrozen && remoteStatus === normalize(store.billingStatus);
        // A cancellation that matches can still hide a replacement, when the
        // cancel webhook was saved and the billing callback never ran.
        if (matches && !isSubscriptionCancellation(remoteStatus)) {
          summary.unchanged += 1;
          continue;
        }

        // A plan change or an uninstall can land while Shopify answers, so
        // the rules run against the store as it is now.
        const current = await this.integrationsRepo.findByPlatformDomain(
          store.platformStoreUrl,
          'shopify',
        );
        if (
          !current?.isActive ||
          current.id !== store.id ||
          current.shopifySubscriptionId !== subscriptionId
        ) {
          summary.ignored += 1;
          continue;
        }

        // A plan change whose billing callback never ran leaves the old id
        // stored: Shopify reports it cancelled while the store pays for the
        // new one. Blocking it would stop a paying store, so it is held for a
        // person to look at instead.
        if (!shopFrozen && BLOCKED_STATUSES.has(remoteStatus)) {
          const active = await this.billing
            .listActiveAppSubscriptions(current)
            .catch((error: unknown) => {
              if (!isShopFrozenResponse(error)) throw error;
              return null;
            });
          if (active === null) {
            shopFrozen = true;
            remoteStatus = 'frozen';
          }
          const live = active?.filter(
            (sub) =>
              sub.id !== subscriptionId && normalize(sub.status) === 'active',
          );
          if (live?.length) {
            if (await this.moveToFreePlan(current, subscriptionId, live)) {
              summary.corrected += 1;
              continue;
            }
            summary.held += 1;
            this.logger.warn(
              buildBackendLog(ShopifySubscriptionSyncService.name, {
                action: 'shopify-subscription-reconcile.held',
                outcome: 'skipped',
                orgId: store.orgId,
                integrationId: store.id,
                shopDomain: store.platformStoreUrl,
                storedSubscriptionId: subscriptionId,
                storedSubscriptionStatus: remoteStatus,
                activeSubscriptionIds: live.map((sub) => sub.id).join(','),
                activeSubscriptionsFree: live.every((sub) => sub.isFree),
              }),
            );
            continue;
          }
        }
        if (matches && !shopFrozen) {
          summary.unchanged += 1;
          continue;
        }

        const currentStatus = normalize(current.billingStatus);
        if (shopFrozen) {
          // A shop freeze supplies no subscription status. Keep existing
          // denials and ignore the observation if billing changed meanwhile.
          if (current.billingStatusUpdatedAt !== store.billingStatusUpdatedAt) {
            summary.ignored += 1;
            continue;
          }
          if (BLOCKED_STATUSES.has(currentStatus)) {
            summary.unchanged += 1;
            continue;
          }
        }

        const outcome = await this.billingWebhook.applySubscriptionStatus(
          current,
          subscriptionId,
          remoteStatus,
          'reconciliation',
        );
        if (outcome !== 'updated') {
          summary.ignored += 1;
          continue;
        }

        summary.corrected += 1;
        this.logger.warn(
          buildBackendLog(ShopifySubscriptionSyncService.name, {
            action: 'shopify-subscription-reconcile.corrected',
            outcome: 'success',
            orgId: store.orgId,
            integrationId: store.id,
            shopDomain: store.platformStoreUrl,
            previousBillingStatus: currentStatus || 'unknown',
            billingStatus: remoteStatus,
            ...(shopFrozen && {
              reason: 'shop_frozen',
              httpStatus: HttpStatus.PAYMENT_REQUIRED,
            }),
          }),
        );
      } catch (error) {
        summary.failed += 1;
        this.logger.error(
          buildBackendLog(ShopifySubscriptionSyncService.name, {
            action: 'shopify-subscription-reconcile.store',
            outcome: 'failure',
            orgId: store.orgId,
            integrationId: store.id,
            shopDomain: store.platformStoreUrl,
            ...normalizeError(error),
          }),
        );
      }
    }

    this.logger.log(
      buildBackendLog(ShopifySubscriptionSyncService.name, {
        action: 'shopify-subscription-reconcile.run',
        outcome: summary.failed > 0 || summary.held > 0 ? 'failure' : 'success',
        ...summary,
      }),
    );
    return summary;
  }

  /**
   * A paying store whose replacement subscription is free has left its paid
   * plan: it keeps the period Shopify already charged, then the plan stops.
   */
  private async moveToFreePlan(
    store: NonNullable<
      Awaited<ReturnType<IntegrationsRepository['findByPlatformDomain']>>
    >,
    subscriptionId: string,
    live: ActiveSubscription[],
  ): Promise<boolean> {
    if (
      !live.every((sub) => sub.isFree) ||
      normalize(store.billingStatus) !== 'active' ||
      !isPaidBillingPlan(store.billingPlanId) ||
      !store.billingActivatedAt
    )
      return false;

    // Measured from the switch, not from now, so a late read adds no period.
    const switchedAt = new Date(live[0].createdAt ?? Date.now());
    const paidThroughAt = resolvePaidPeriodEndAt(
      store.billingActivatedAt,
      switchedAt,
    );
    if (
      !paidThroughAt ||
      !(await this.integrationsRepo.endShopifySubscriptionForFreePlan(
        store,
        subscriptionId,
        paidThroughAt,
      ))
    )
      return false;

    this.logger.log(
      buildBackendLog(ShopifySubscriptionSyncService.name, {
        action: 'shopify-subscription-reconcile.moved-to-free',
        outcome: 'success',
        orgId: store.orgId,
        integrationId: store.id,
        shopDomain: store.platformStoreUrl,
        billingPlanId: store.billingPlanId,
        paidThroughAt,
      }),
    );
    return true;
  }
}
