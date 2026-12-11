import { ConfigService } from '@nestjs/config';
import type { CapacityRecoveryProducer } from '../../../../modules/capacity-recovery/capacity-recovery.producer';
import {
  SHOPIFY_APP_PRICING_CONFIG,
  type ShopifyAppPricingMode,
} from '../../../../shared/config/shopify-app-pricing.config';
import type { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import type { integrations } from '../../../database/schema';
import type { ShopifyApiService } from './shopify-api.service';
import { ShopifyHostedBillingService } from './shopify-hosted-billing.service';
import type {
  ShopifyPartnerSubscription,
  ShopifyPartnerSubscriptionClient,
} from './shopify-partner-subscription.client';

type Integration = typeof integrations.$inferSelect;

const SHOP_GID = 'gid://shopify/Shop/123';
const NOW = Date.parse('2026-12-04T10:00:00Z');

function store(overrides: Partial<Integration> = {}): Integration {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: 'cairo-store.myshopify.com',
    isActive: true,
    billingPlanId: 'starter',
    billingStatus: 'active',
    paidThroughAt: null,
    allowanceCountryCode: 'EG',
    pendingBillingPlanId: null,
    shopifySubscriptionId: null,
    shopifyShopGid: SHOP_GID,
    shopifyHostedBilling: false,
    shopifyHostedCheckoutPending: false,
    shopifyHostedPlanHandle: null,
    shopifyHostedCycleStartAt: null,
    shopifyHostedCycleEndAt: null,
    shopifyHostedTrialEndsAt: null,
    shopifyHostedPendingPlanHandle: null,
    shopifyHostedPendingAt: null,
    shopifyHostedCancelAt: null,
    shopifyHostedObservedAt: null,
    ...overrides,
  } as Integration;
}

function subscription(
  overrides: Partial<ShopifyPartnerSubscription> = {},
): ShopifyPartnerSubscription {
  return {
    planHandle: 'lite',
    usageHandles: [],
    billingPeriod: 'EVERY_30_DAYS',
    legacySubscriptionId: null,
    currentBillingCycle: {
      startTime: new Date('2026-12-04T09:00:00Z'),
      endTime: new Date('2027-01-03T09:00:00Z'),
    },
    trialEndsAt: null,
    cancelAtEndOfCycle: false,
    pendingUpdate: null,
    ...overrides,
  };
}

function setup(
  options: {
    mode?: ShopifyAppPricingMode;
    partner?: boolean;
    remote?: ShopifyPartnerSubscription | null | Error;
  } = {},
) {
  const config = new ConfigService({
    [SHOPIFY_APP_PRICING_CONFIG]: {
      mode: options.mode ?? 'hosted',
      appHandle: 'akeed-1',
      partner:
        options.partner === false
          ? null
          : {
              partnerId: '987',
              appGid: 'gid://shopify/App/456',
              accessToken: 'fixture-partner-token',
            },
    },
  });
  const remote = options.remote === undefined ? subscription() : options.remote;
  const partner = {
    getActiveSubscription: jest.fn(() =>
      remote instanceof Error
        ? Promise.reject(remote)
        : Promise.resolve(remote),
    ),
  };
  const shopify = { getShopGid: jest.fn().mockResolvedValue(SHOP_GID) };
  const repo = {
    beginShopifyHostedCheckout: jest.fn().mockResolvedValue(true),
    endShopifyHostedCheckout: jest.fn().mockResolvedValue(true),
    recordShopifyShopGid: jest.fn().mockResolvedValue(true),
    applyShopifyHostedSubscription: jest
      .fn<Promise<boolean>, [Integration, Record<string, unknown>]>()
      .mockResolvedValue(true),
    findById: jest.fn(),
  };
  const capacity = { request: jest.fn().mockResolvedValue(undefined) };
  const service = new ShopifyHostedBillingService(
    config,
    shopify as unknown as ShopifyApiService,
    partner as unknown as ShopifyPartnerSubscriptionClient,
    repo as unknown as IntegrationsRepository,
    capacity as unknown as CapacityRecoveryProducer,
  );
  return { service, partner, shopify, repo, capacity };
}

describe('ShopifyHostedBillingService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
  });
  afterEach(() => jest.useRealTimers());

  describe('startCheckout', () => {
    it("returns Shopify's plan page for the store's own shop and app handle", async () => {
      const { service, repo } = setup();
      await expect(service.startCheckout(store())).resolves.toBe(
        'https://admin.shopify.com/store/cairo-store/charges/akeed-1/pricing_plans',
      );
      expect(repo.beginShopifyHostedCheckout).toHaveBeenCalledTimes(1);
    });

    it('refuses outside hosted mode and when the billing row changed meanwhile', async () => {
      await expect(
        setup({ mode: 'paused' }).service.startCheckout(store()),
      ).rejects.toMatchObject({
        response: { code: 'SHOPIFY_CHECKOUT_UNAVAILABLE' },
      });
      const raced = setup();
      raced.repo.beginShopifyHostedCheckout.mockResolvedValue(false);
      await expect(raced.service.startCheckout(store())).rejects.toMatchObject({
        response: { code: 'SHOPIFY_CHECKOUT_UNAVAILABLE' },
      });
    });
  });

  describe('shouldRefresh', () => {
    it('reads only installed Shopify stores, and in legacy mode only hosted ones', () => {
      expect(setup().service.shouldRefresh(store())).toBe(true);
      expect(
        setup().service.shouldRefresh(store({ isActive: null as never })),
      ).toBe(false);
      expect(
        setup().service.shouldRefresh(store({ platformType: 'woocommerce' })),
      ).toBe(false);
      const legacy = setup({ mode: 'legacy' }).service;
      expect(legacy.shouldRefresh(store())).toBe(false);
      expect(legacy.shouldRefresh(store({ shopifyHostedBilling: true }))).toBe(
        true,
      );
    });
  });

  describe('refresh', () => {
    it('leaves a store with no subscription that was never hosted on the legacy path', async () => {
      const { service, repo } = setup({ remote: null });
      await expect(service.refresh(store())).resolves.toBe('legacy');
      expect(repo.applyShopifyHostedSubscription).not.toHaveBeenCalled();
    });

    it('keeps a moved Billing API subscription on the legacy path while it is the current one', async () => {
      const legacyId = 'gid://shopify/AppSubscription/77';
      const { service, repo } = setup({
        remote: subscription({
          planHandle: 'basic',
          legacySubscriptionId: legacyId,
        }),
      });
      await expect(
        service.refresh(
          store({ billingPlanId: 'basic', shopifySubscriptionId: legacyId }),
        ),
      ).resolves.toBe('legacy');
      expect(repo.applyShopifyHostedSubscription).not.toHaveBeenCalled();
    });

    it('starts a new paid period on a new plan and lets blocked orders send', async () => {
      const { service, repo, capacity } = setup();
      await expect(service.refresh(store())).resolves.toBe('hosted');
      expect(repo.applyShopifyHostedSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'int-1' }),
        expect.objectContaining({
          planHandle: 'lite',
          planId: 'lite',
          status: 'active',
          transition: 'plan_change',
          cycleStartAt: '2026-12-04T09:00:00.000Z',
          cycleEndAt: '2027-01-03T09:00:00.000Z',
        }),
      );
      expect(capacity.request).toHaveBeenCalledWith('org-1', 'plan_activated');
    });

    it('starts a new paid period when the same plan is chosen during paid-through days', async () => {
      const { service, repo, capacity } = setup({
        remote: subscription({ planHandle: 'business' }),
      });
      await service.refresh(
        store({
          billingPlanId: 'business',
          billingStatus: 'paid_through',
          paidThroughAt: '2026-12-12T22:28:12.348Z',
        }),
      );
      expect(repo.applyShopifyHostedSubscription).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          planId: 'business',
          status: 'active',
          transition: 'plan_change',
        }),
      );
      expect(capacity.request).toHaveBeenCalledWith('org-1', 'plan_activated');
    });

    it('preserves the period of the same live plan and records a waiting downgrade and cancel date', async () => {
      const { service, repo, capacity } = setup({
        remote: subscription({
          planHandle: 'pro',
          cancelAtEndOfCycle: true,
          pendingUpdate: {
            planHandle: 'lite',
            usageHandles: [],
            billingPeriod: 'EVERY_30_DAYS',
            legacySubscriptionId: null,
          },
        }),
      });
      await service.refresh(
        store({ billingPlanId: 'pro', shopifyHostedBilling: true }),
      );
      expect(repo.applyShopifyHostedSubscription).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          planId: 'pro',
          status: 'active',
          transition: 'preserve',
          pendingPlanHandle: 'lite',
          pendingAt: '2027-01-03T09:00:00.000Z',
          cancelAt: '2027-01-03T09:00:00.000Z',
        }),
      );
      expect(capacity.request).not.toHaveBeenCalled();
    });

    it('records the extra-message meter without starting a new paid period', async () => {
      const { service, repo, capacity } = setup({
        remote: subscription({
          planHandle: 'pro',
          usageHandles: ['extra-message'],
        }),
      });
      await service.refresh(
        store({ billingPlanId: 'pro', shopifyHostedBilling: true }),
      );
      expect(repo.applyShopifyHostedSubscription).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          planId: 'pro',
          transition: 'preserve',
          usageMetered: true,
        }),
      );
      expect(capacity.request).not.toHaveBeenCalled();
    });

    it('records a subscription without the meter, or with another one, as unmetered', async () => {
      for (const usageHandles of [[], ['other-meter']]) {
        const { service, repo } = setup({
          remote: subscription({ planHandle: 'pro', usageHandles }),
        });
        await service.refresh(
          store({ billingPlanId: 'pro', shopifyHostedBilling: true }),
        );
        expect(repo.applyShopifyHostedSubscription).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ usageMetered: false }),
        );
      }
    });

    it('keeps a frozen plan frozen on a plain read and applies the webhook status', async () => {
      const frozenStore = store({
        billingPlanId: 'pro',
        billingStatus: 'frozen',
        shopifyHostedBilling: true,
      });
      const plain = setup({ remote: subscription({ planHandle: 'pro' }) });
      await plain.service.refresh(frozenStore);
      expect(
        plain.repo.applyShopifyHostedSubscription.mock.calls[0][1],
      ).toMatchObject({ status: 'frozen', transition: 'preserve' });

      const unfrozen = setup({ remote: subscription({ planHandle: 'pro' }) });
      await unfrozen.service.refresh(frozenStore, 'active');
      expect(
        unfrozen.repo.applyShopifyHostedSubscription.mock.calls[0][1],
      ).toMatchObject({ status: 'active' });
      expect(unfrozen.capacity.request).toHaveBeenCalledWith(
        'org-1',
        'subscription_active',
      );

      const frozen = setup({ remote: subscription({ planHandle: 'pro' }) });
      await frozen.service.refresh(
        store({ billingPlanId: 'pro', shopifyHostedBilling: true }),
        'frozen',
      );
      expect(
        frozen.repo.applyShopifyHostedSubscription.mock.calls[0][1],
      ).toMatchObject({ status: 'frozen' });
    });

    it("does not grant Akeed's one-time Starter from Shopify's free plan", async () => {
      const remote = subscription({
        planHandle: 'starter',
        currentBillingCycle: null,
      });
      const unclaimed = setup({ remote });
      await unclaimed.service.refresh(
        store({ billingPlanId: null as never, billingStatus: null }),
      );
      expect(
        unclaimed.repo.applyShopifyHostedSubscription.mock.calls[0][1],
      ).toMatchObject({ planId: null, status: 'cancelled' });

      const granted = setup({ remote });
      await expect(granted.service.refresh(store())).resolves.toBe('legacy');
      expect(
        granted.repo.applyShopifyHostedSubscription,
      ).not.toHaveBeenCalled();
      expect(granted.repo.endShopifyHostedCheckout).not.toHaveBeenCalled();
    });

    it('ends a free Starter checkout by a store already on Akeed Starter', async () => {
      const remote = subscription({
        planHandle: 'starter',
        currentBillingCycle: null,
      });
      const pending = store({ shopifyHostedCheckoutPending: true });
      const ended = setup({ remote });
      await expect(ended.service.refresh(pending)).resolves.toBe('legacy');
      expect(ended.repo.endShopifyHostedCheckout).toHaveBeenCalledWith(pending);
      expect(ended.repo.applyShopifyHostedSubscription).not.toHaveBeenCalled();

      const changed = setup({ remote });
      changed.repo.endShopifyHostedCheckout.mockResolvedValue(false);
      await expect(changed.service.refresh(pending)).resolves.toBe(
        'unavailable',
      );

      // A store on hosted billing, or with a hosted plan, still saves it.
      const hosted = setup({ remote });
      await hosted.service.refresh(
        store({
          shopifyHostedBilling: true,
          shopifyHostedCheckoutPending: true,
          shopifyHostedPlanHandle: 'lite',
        }),
      );
      expect(hosted.repo.endShopifyHostedCheckout).not.toHaveBeenCalled();
      expect(hosted.repo.applyShopifyHostedSubscription).toHaveBeenCalled();
    });

    it('ends access when a hosted paid subscription disappears, but not before a scheduled cancel date', async () => {
      const gone = setup({ remote: null });
      await expect(
        gone.service.refresh(
          store({ billingPlanId: 'basic', shopifyHostedBilling: true }),
        ),
      ).resolves.toBe('hosted');
      expect(
        gone.repo.applyShopifyHostedSubscription.mock.calls[0][1],
      ).toMatchObject({ planId: null, status: 'cancelled' });

      const scheduled = setup({ remote: null });
      await scheduled.service.refresh(
        store({
          billingPlanId: 'basic',
          shopifyHostedBilling: true,
          shopifyHostedCancelAt: '2026-12-20T00:00:00.000Z',
          shopifyHostedCycleEndAt: '2026-12-20T00:00:00.000Z',
        }),
      );
      expect(
        scheduled.repo.applyShopifyHostedSubscription,
      ).not.toHaveBeenCalled();
    });

    it.each([
      [
        'an annual plan',
        subscription({ planHandle: 'pro', billingPeriod: 'ANNUAL' }),
      ],
      ['an unknown handle', subscription({ planHandle: 'enterprise' })],
      [
        'a paid plan without a billing period',
        subscription({ currentBillingCycle: null }),
      ],
    ])('reports %s as unavailable without saving', async (_label, remote) => {
      const { service, repo } = setup({ remote });
      await expect(service.refresh(store())).resolves.toBe('unavailable');
      expect(repo.applyShopifyHostedSubscription).not.toHaveBeenCalled();
    });

    it('reports a failed Partner read as unavailable', async () => {
      const { service } = setup({ remote: new Error('network') });
      await expect(service.refresh(store())).resolves.toBe('unavailable');
    });

    it("looks up and stores the shop GID from the store's own Shopify link once", async () => {
      const { service, shopify, repo, partner } = setup();
      await service.refresh(store({ shopifyShopGid: null }));
      expect(shopify.getShopGid).toHaveBeenCalledTimes(1);
      expect(repo.recordShopifyShopGid).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'int-1' }),
        SHOP_GID,
      );
      expect(partner.getActiveSubscription).toHaveBeenCalledWith(SHOP_GID);
    });

    it('shares one Partner read between concurrent plain refreshes', async () => {
      const { service, partner } = setup();
      const current = store();
      await Promise.all([service.refresh(current), service.refresh(current)]);
      expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);
    });
  });

  describe('isSweepDue', () => {
    const observed = (msAgo: number) => new Date(NOW - msAgo).toISOString();
    const service = () => setup().service;

    it('reads a pending checkout or a store never observed', () => {
      expect(
        service().isSweepDue(store({ shopifyHostedCheckoutPending: true })),
      ).toBe(true);
      expect(service().isSweepDue(store())).toBe(true);
    });

    it('skips a store read recently with no date passed since', () => {
      expect(
        service().isSweepDue(
          store({
            shopifyHostedObservedAt: observed(60_000),
            shopifyHostedCycleEndAt: '2027-01-03T09:00:00.000Z',
          }),
        ),
      ).toBe(false);
    });

    it('reads again once a cycle, downgrade or cancel date has passed, or after six hours', () => {
      const passed = new Date(NOW - 1_000).toISOString();
      for (const key of [
        'shopifyHostedCycleEndAt',
        'shopifyHostedPendingAt',
        'shopifyHostedCancelAt',
        'shopifyHostedTrialEndsAt',
      ] as const) {
        expect(
          service().isSweepDue(
            store({ shopifyHostedObservedAt: observed(60_000), [key]: passed }),
          ),
        ).toBe(true);
      }
      expect(
        service().isSweepDue(
          store({ shopifyHostedObservedAt: observed(6 * 60 * 60_000) }),
        ),
      ).toBe(true);
    });
  });

  describe('refreshForApp', () => {
    const observed = (msAgo: number) => new Date(NOW - msAgo).toISOString();
    const active = (overrides: Partial<Integration> = {}) =>
      store({
        shopifyHostedBilling: true,
        shopifyHostedObservedAt: observed(2 * 60_000),
        shopifyHostedCycleEndAt: '2027-01-03T09:00:00.000Z',
        ...overrides,
      });

    it('reuses an active plan read within five minutes and before any billing date', async () => {
      const { service, partner } = setup();
      const recent = active();
      await expect(service.refreshForApp(recent)).resolves.toBe(recent);
      expect(partner.getActiveSubscription).not.toHaveBeenCalled();
    });

    it('reads again once the saved read is five minutes old', async () => {
      const { service, partner, repo } = setup();
      repo.findById.mockResolvedValue(null);
      await service.refreshForApp(
        active({ shopifyHostedObservedAt: observed(5 * 60_000) }),
      );
      expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);
    });

    it('reads again once a cycle, trial, downgrade or cancel date passed after the read', async () => {
      const passed = observed(30_000);
      for (const key of [
        'shopifyHostedCycleEndAt',
        'shopifyHostedTrialEndsAt',
        'shopifyHostedPendingAt',
        'shopifyHostedCancelAt',
      ] as const) {
        const { service, partner, repo } = setup();
        repo.findById.mockResolvedValue(null);
        await service.refreshForApp(active({ [key]: passed }));
        expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);
      }
    });

    it('always reads a store without an active plan or never read', async () => {
      for (const row of [
        active({ billingStatus: 'cancelled' }),
        active({ billingStatus: 'frozen' }),
        active({ billingPlanId: null, billingStatus: null }),
        active({ shopifyHostedObservedAt: null }),
      ]) {
        const { service, partner, repo } = setup();
        repo.findById.mockResolvedValue(null);
        await service.refreshForApp(row);
        expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);
      }
    });

    it('reads live when asked, even after a recent read', async () => {
      const { service, partner, repo } = setup();
      repo.findById.mockResolvedValue(null);
      await service.refreshForApp(active(), { live: true });
      expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);
    });

    it('reads again while a checkout is pending and returns the saved row of the same org', async () => {
      const { service, partner, repo } = setup();
      const saved = store({
        billingPlanId: 'lite',
        shopifyHostedBilling: true,
      });
      repo.findById.mockResolvedValue(saved);
      const pending = store({
        shopifyHostedCheckoutPending: true,
        shopifyHostedObservedAt: new Date(NOW - 1_000).toISOString(),
      });
      await expect(service.refreshForApp(pending)).resolves.toBe(saved);
      expect(partner.getActiveSubscription).toHaveBeenCalledTimes(1);

      repo.findById.mockResolvedValue({ ...saved, orgId: 'org-2' });
      await expect(service.refreshForApp(pending)).resolves.toBe(pending);
    });
  });
});
