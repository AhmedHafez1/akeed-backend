import { BillingService } from './billing.service';

/* eslint-disable @typescript-eslint/no-unsafe-argument */

const NOW = new Date('2026-12-04T10:00:00.000Z');
const HOSTED_URL =
  'https://admin.shopify.com/store/test/charges/akeed-1/pricing_plans';

const PLANS = [
  { id: 'starter', amount: 0, includedVerifications: 40 },
  { id: 'lite', amount: 3.99, includedVerifications: 150 },
  { id: 'basic', amount: 9.99, includedVerifications: 400 },
  { id: 'pro', amount: 22.99, includedVerifications: 1000 },
].map((plan) => ({
  ...plan,
  name: `Akeed ${plan.id}`,
  currencyCode: 'USD',
  testMode: true,
}));

function shopifyStore(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: 'test.myshopify.com',
    isActive: true,
    onboardingStatus: 'completed',
    billingPlanId: 'starter',
    pendingBillingPlanId: null,
    shopifySubscriptionId: null,
    billingStatus: 'active',
    billingInitiatedAt: null,
    billingActivatedAt: '2026-11-20T10:00:00.000Z',
    billingCanceledAt: null,
    billingStatusUpdatedAt: null,
    paidThroughAt: null,
    shopifyHostedBilling: false,
    ...overrides,
  };
}

function createMocks(mode: 'legacy' | 'paused' | 'hosted') {
  const integrationsRepo = {
    findByPlatformDomain: jest.fn(),
    beginShopifyBillingCheckout: jest.fn(),
    updateById: jest.fn().mockResolvedValue(undefined),
    updateLegacyShopifyBilling: jest.fn().mockResolvedValue({ id: 'int-1' }),
  };
  const storePlatform = {
    createRecurringApplicationCharge: jest.fn().mockResolvedValue({
      confirmationUrl: 'https://shopify.com/confirm',
      subscriptionId: 'gid://shopify/AppSubscription/NEW',
    }),
    getAppSubscriptionStatus: jest.fn(),
    cancelAppSubscription: jest.fn(),
  };
  const billingConfig = {
    resolvePlan: jest.fn((planId: string) =>
      PLANS.find((plan) => plan.id === planId),
    ),
    resolveAllPlans: jest.fn().mockReturnValue(PLANS),
    isBillingRequired: jest.fn().mockReturnValue(true),
    getAppUrl: jest.fn().mockReturnValue('https://app.akeed.co'),
    shouldSkipCustomAppBillingError: jest.fn().mockReturnValue(false),
  };
  const hostedBilling = {
    mode,
    startCheckout: jest.fn().mockResolvedValue(HOSTED_URL),
    refreshForApp: jest.fn((integration: unknown) =>
      Promise.resolve(integration),
    ),
  };
  const service = new BillingService(
    integrationsRepo as any,
    {
      hasClaim: jest.fn().mockResolvedValue(true),
      createIfNew: jest.fn().mockResolvedValue(true),
    } as any,
    {
      resetCountersForPeriod: jest.fn(),
      getIntegrationUsageForPeriod: jest.fn(),
    } as any,
    storePlatform as any,
    billingConfig as any,
    { markMilestone: jest.fn(), recordEvent: jest.fn() } as any,
    { request: jest.fn() } as any,
    hostedBilling as any,
  );
  return { service, integrationsRepo, storePlatform, hostedBilling };
}

describe('BillingService — Shopify App Pricing checkout', () => {
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  describe('checkoutMode', () => {
    it('follows the configured mode for Shopify stores only', () => {
      expect(
        createMocks('hosted').service.checkoutMode(shopifyStore() as any),
      ).toBe('hosted');
      expect(
        createMocks('hosted').service.checkoutMode(
          shopifyStore({ platformType: 'standalone' }) as any,
        ),
      ).toBeUndefined();
    });

    it('pauses checkout for a hosted store if the app is switched back to legacy', () => {
      expect(
        createMocks('legacy').service.checkoutMode(
          shopifyStore({ shopifyHostedBilling: true }) as any,
        ),
      ).toBe('paused');
    });
  });

  describe('initiateBilling', () => {
    it("sends a paid plan to Shopify's plan page without creating a Billing API charge", async () => {
      const mocks = createMocks('hosted');
      await expect(
        mocks.service.initiateBilling(shopifyStore() as any, 'lite'),
      ).resolves.toEqual({ confirmationUrl: HOSTED_URL });
      expect(mocks.hostedBilling.startCheckout).toHaveBeenCalledTimes(1);
      expect(
        mocks.storePlatform.createRecurringApplicationCharge,
      ).not.toHaveBeenCalled();
    });

    it('refuses an early renewal in hosted mode', async () => {
      const mocks = createMocks('hosted');
      await expect(
        mocks.service.initiateBilling(
          shopifyStore({ billingPlanId: 'basic' }) as any,
          'basic',
          undefined,
          { renew: true },
        ),
      ).rejects.toMatchObject({
        response: { code: 'SHOPIFY_EARLY_RENEWAL_UNAVAILABLE' },
      });
      expect(mocks.hostedBilling.startCheckout).not.toHaveBeenCalled();
    });

    it("opens Shopify's plan page while paid-through days remain, for the same plan too", async () => {
      const mocks = createMocks('hosted');
      await expect(
        mocks.service.initiateBilling(
          shopifyStore({
            billingPlanId: 'pro',
            billingStatus: 'paid_through',
            paidThroughAt: '2026-12-20T00:00:00.000Z',
          }) as any,
          'pro',
        ),
      ).resolves.toEqual({ confirmationUrl: HOSTED_URL });
      expect(mocks.hostedBilling.startCheckout).toHaveBeenCalledTimes(1);
    });

    it('answers 503 for paid checkout while paused', async () => {
      const mocks = createMocks('paused');
      await expect(
        mocks.service.initiateBilling(shopifyStore() as any, 'basic'),
      ).rejects.toMatchObject({
        status: 503,
        response: { code: 'SHOPIFY_CHECKOUT_UNAVAILABLE' },
      });
      expect(
        mocks.storePlatform.createRecurringApplicationCharge,
      ).not.toHaveBeenCalled();
    });
  });

  describe('handleBillingCallback', () => {
    it('returns to the app without reading a charge once the store is hosted', async () => {
      const mocks = createMocks('hosted');
      const hosted = shopifyStore({ shopifyHostedBilling: true });
      mocks.integrationsRepo.findByPlatformDomain.mockResolvedValue(hosted);

      const url = await mocks.service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: '1',
      });

      expect(url).toContain('test.myshopify.com');
      expect(
        mocks.storePlatform.getAppSubscriptionStatus,
      ).not.toHaveBeenCalled();
      expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
    });

    it('finishes a Billing API checkout started before the switch without cancelling the old plan', async () => {
      const mocks = createMocks('paused');
      const legacy = shopifyStore({
        billingPlanId: 'basic',
        pendingBillingPlanId: 'pro',
        shopifySubscriptionId: 'gid://shopify/AppSubscription/OLD',
      });
      mocks.integrationsRepo.findByPlatformDomain.mockResolvedValue(legacy);
      mocks.storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/NEW',
        status: 'ACTIVE',
      });

      await mocks.service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/NEW',
      });

      expect(mocks.storePlatform.cancelAppSubscription).not.toHaveBeenCalled();
      expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
      expect(
        mocks.integrationsRepo.updateLegacyShopifyBilling,
      ).toHaveBeenCalledWith(
        legacy,
        expect.objectContaining({
          billingPlanId: 'pro',
          shopifySubscriptionId: 'gid://shopify/AppSubscription/NEW',
        }),
      );
    });
  });
});
