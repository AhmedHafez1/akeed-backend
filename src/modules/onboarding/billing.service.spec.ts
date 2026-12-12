import { BillingService } from './billing.service';
import { hashClaimPhone } from '../../shared/billing/free-plan-claim-phone';
import { resolveBillingPlans } from '../../shared/billing/billing-plan';
import type { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import { ShopifyBillingWebhookService } from '../../infrastructure/spokes/shopify/services/shopify-billing-webhook.service';
import { RENEWAL_CHECKOUT_METADATA_KEY } from '../../shared/billing/subscription-renewal.policy';

/* eslint-disable @typescript-eslint/no-unsafe-argument */

function makeIntegration(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: 'test.myshopify.com',
    storeName: 'Test Store',
    defaultLanguage: 'auto',
    isAutoVerifyEnabled: true,
    isActive: true,
    onboardingStatus: 'completed',
    billingPlanId: 'starter',
    pendingBillingPlanId: null,
    shopifySubscriptionId: 'gid://shopify/AppSubscription/OLD',
    billingStatus: 'active',
    billingInitiatedAt: null,
    billingActivatedAt: '2026-01-01T00:00:00Z',
    billingCanceledAt: null as string | null,
    billingStatusUpdatedAt: null,
    merchantWhatsappPhone: '+201001234567',
    ...overrides,
  };
}

function createMocks() {
  const integrationsRepo = {
    findByPlatformDomain: jest.fn(),
    beginShopifyBillingCheckout: jest.fn<
      ReturnType<IntegrationsRepository['beginShopifyBillingCheckout']>,
      Parameters<IntegrationsRepository['beginShopifyBillingCheckout']>
    >(),
    updateById: jest.fn<
      ReturnType<IntegrationsRepository['updateById']>,
      Parameters<IntegrationsRepository['updateById']>
    >(),
  };
  const freePlanClaimsRepo = {
    hasClaim: jest.fn().mockResolvedValue(false),
    createIfNew: jest.fn().mockResolvedValue(true),
    deleteByPlatformAndShop: jest.fn(),
  };
  const monthlyUsageRepo = {
    resetCountersForPeriod: jest.fn(),
    getIntegrationUsageForPeriod: jest
      .fn()
      .mockResolvedValue({ consumedCount: 0, includedLimit: 60 }),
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
    resolvePlan: jest.fn().mockImplementation((planId: string) => ({
      id: planId,
      name: `Akeed ${planId}`,
      amount: planId === 'starter' ? 0 : 22.99,
      currencyCode: 'USD',
      testMode: true,
      includedVerifications: planId === 'starter' ? 60 : 1000,
    })),
    resolveAllPlans: jest.fn().mockReturnValue([]),
    isBillingRequired: jest.fn().mockReturnValue(true),
    getApiUrl: jest.fn().mockReturnValue('https://api.akeed.co'),
    getAppUrl: jest.fn().mockReturnValue('https://app.akeed.co'),
    getApiKey: jest.fn().mockReturnValue('key'),
    getApiSecret: jest.fn().mockReturnValue('secret'),
    getFreePlanClaimPhoneKey: jest.fn().mockReturnValue('k'.repeat(32)),
  };

  const capacityRecovery = { request: jest.fn() };

  const service = new BillingService(
    integrationsRepo as any,
    freePlanClaimsRepo as any,
    monthlyUsageRepo as any,
    storePlatform as any,
    billingConfig as any,
    undefined,
    capacityRecovery as any,
  );

  return {
    capacityRecovery,
    service,
    integrationsRepo,
    freePlanClaimsRepo,
    monthlyUsageRepo,
    storePlatform,
    billingConfig,
  };
}

describe('BillingService', () => {
  it.each(['starter', 'pro'])(
    'blocks manual %s billing at the service boundary',
    async (planId) => {
      const mocks = createMocks();
      mocks.billingConfig.isBillingRequired.mockReturnValue(false);
      await expect(
        mocks.service.initiateBilling(
          makeIntegration({
            platformType: 'standalone',
            billingStatus: 'not_required',
          }) as never,
          planId as 'starter' | 'pro',
        ),
      ).rejects.toThrow('unavailable');
      expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
      expect(mocks.freePlanClaimsRepo.createIfNew).not.toHaveBeenCalled();
      expect(
        mocks.storePlatform.createRecurringApplicationCharge,
      ).not.toHaveBeenCalled();
      expect(mocks.storePlatform.cancelAppSubscription).not.toHaveBeenCalled();
    },
  );

  describe('activateStarterSilently — onboarding v2', () => {
    const starterPlan = {
      id: 'starter',
      name: 'Akeed Starter',
      amount: 0,
      currencyCode: 'USD',
      testMode: true,
      includedVerifications: 60,
    };
    const planless = {
      billingPlanId: null,
      billingStatus: null,
      shopifySubscriptionId: null,
    };

    it('claims and activates Starter for a planless store', async () => {
      const { service, freePlanClaimsRepo, integrationsRepo, billingConfig } =
        createMocks();
      billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
      integrationsRepo.updateById.mockResolvedValue(makeIntegration() as never);

      await expect(
        service.activateStarterSilently(makeIntegration(planless) as any),
      ).resolves.toBe('activated');
      expect(freePlanClaimsRepo.createIfNew).toHaveBeenCalled();
      expect(integrationsRepo.updateById).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({
          billingPlanId: 'starter',
          billingStatus: 'active',
        }),
      );
    });

    it('stamps the allowance country from the WhatsApp number when claiming Starter', async () => {
      const { service, integrationsRepo, billingConfig } = createMocks();
      billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);

      await service.activateStarterSilently(
        makeIntegration({ ...planless, countryCode: 'MA' }) as any,
      );
      expect(integrationsRepo.updateById).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({ allowanceCountryCode: 'EG' }),
      );
    });

    it('never rewrites an allowance country already stamped', async () => {
      const { service, integrationsRepo, billingConfig } = createMocks();
      billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);

      await service.activateStarterSilently(
        makeIntegration({ ...planless, allowanceCountryCode: 'MA' }) as any,
      );
      const [, updates] = integrationsRepo.updateById.mock.calls[0];
      expect(updates).not.toHaveProperty('allowanceCountryCode');
    });

    it('leaves a reinstalled store planless instead of failing setup', async () => {
      const { service, freePlanClaimsRepo, integrationsRepo, billingConfig } =
        createMocks();
      billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
      freePlanClaimsRepo.createIfNew.mockResolvedValue(false);

      await expect(
        service.activateStarterSilently(makeIntegration(planless) as any),
      ).resolves.toBe('already_claimed');
      expect(integrationsRepo.updateById).not.toHaveBeenCalled();
    });

    describe('reinstall with the free claim already used', () => {
      const cancelledStarter = {
        billingPlanId: 'starter',
        billingStatus: 'cancelled',
        shopifySubscriptionId: null,
        onboardingStatus: 'pending',
      };

      it('resumes Starter capped under the old allowance without resetting usage', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);
        mocks.monthlyUsageRepo.getIntegrationUsageForPeriod.mockResolvedValue({
          consumedCount: 30,
          includedLimit: 30,
        });

        await expect(
          mocks.service.activateStarterSilently(
            makeIntegration(cancelledStarter) as any,
          ),
        ).resolves.toBe('resumed');

        expect(
          mocks.monthlyUsageRepo.getIntegrationUsageForPeriod,
        ).toHaveBeenCalledWith({
          integrationId: 'int-1',
          periodStart: '2026-01-01',
        });
        const [, updates] = mocks.integrationsRepo.updateById.mock.calls[0];
        expect(updates).toMatchObject({
          billingStatus: 'active',
          billingCanceledAt: null,
        });
        // The activation date keys the one-time allowance; moving it or
        // resetting the counters would hand out a second grant.
        expect(updates).not.toHaveProperty('billingActivatedAt');
        expect(updates).not.toHaveProperty('billingPlanId');
        expect(
          mocks.monthlyUsageRepo.resetCountersForPeriod,
        ).not.toHaveBeenCalled();
      });

      it('does not resume a Starter claimed after the change once its 40 are used', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);
        mocks.monthlyUsageRepo.getIntegrationUsageForPeriod.mockResolvedValue({
          consumedCount: 40,
          includedLimit: 40,
        });

        await expect(
          mocks.service.activateStarterSilently(
            makeIntegration({
              ...cancelledStarter,
              billingActivatedAt: '2026-12-10T00:00:00Z',
            }) as any,
          ),
        ).resolves.toBe('already_claimed');
      });

      it('leaves the store planless once the allowance is spent', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);
        mocks.monthlyUsageRepo.getIntegrationUsageForPeriod.mockResolvedValue({
          consumedCount: 60,
          includedLimit: 60,
        });

        await expect(
          mocks.service.activateStarterSilently(
            makeIntegration(cancelledStarter) as any,
          ),
        ).resolves.toBe('already_claimed');
        expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
      });

      it('does not resume a store that left on a paid plan', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);

        await expect(
          mocks.service.activateStarterSilently(
            makeIntegration({
              ...cancelledStarter,
              billingPlanId: 'pro',
            }) as any,
          ),
        ).resolves.toBe('already_claimed');
        expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
      });

      it('lets the store pick Starter again from the plan list', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.hasClaim.mockResolvedValue(true);
        mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);
        const integration = makeIntegration(cancelledStarter);

        await expect(
          mocks.service.getBillingPlans(integration as any),
        ).resolves.toMatchObject({ isFreePlanClaimed: false });
        const result = await mocks.service.initiateBilling(
          integration as any,
          'starter',
        );
        expect(result.confirmationUrl).toContain('app.akeed.co');
        expect(mocks.integrationsRepo.updateById).toHaveBeenCalledWith(
          'int-1',
          expect.objectContaining({ billingStatus: 'active' }),
        );
      });

      it('reports the free plan as claimed once the allowance is spent', async () => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue([starterPlan]);
        mocks.freePlanClaimsRepo.hasClaim.mockResolvedValue(true);
        mocks.monthlyUsageRepo.getIntegrationUsageForPeriod.mockResolvedValue({
          consumedCount: 60,
          includedLimit: 60,
        });

        await expect(
          mocks.service.getBillingPlans(
            makeIntegration(cancelledStarter) as any,
          ),
        ).resolves.toMatchObject({ isFreePlanClaimed: true });
      });
    });

    it('keeps an already active plan untouched', async () => {
      const { service, freePlanClaimsRepo } = createMocks();

      await expect(
        service.activateStarterSilently(
          makeIntegration({ billingPlanId: 'pro' }) as any,
        ),
      ).resolves.toBe('already_active');
      expect(freePlanClaimsRepo.createIfNew).not.toHaveBeenCalled();
    });
  });

  describe('initiateBilling — free plan claimed once per store', () => {
    it('rejects a second starter claim with a stable code', async () => {
      const mocks = createMocks();
      mocks.freePlanClaimsRepo.createIfNew.mockResolvedValue(false);

      await expect(
        mocks.service.initiateBilling(
          makeIntegration({
            billingPlanId: 'starter',
            billingStatus: 'cancelled',
            onboardingStatus: 'pending',
          }) as never,
          'starter',
        ),
      ).rejects.toMatchObject({
        response: { code: 'BILLING_FREE_PLAN_ALREADY_CLAIMED' },
      });
      expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
      expect(
        mocks.freePlanClaimsRepo.deleteByPlatformAndShop,
      ).not.toHaveBeenCalled();
    });

    it('claims with a keyed hash of the WhatsApp number, never the number', async () => {
      const mocks = createMocks();
      mocks.integrationsRepo.updateById.mockResolvedValue(
        makeIntegration() as never,
      );

      await mocks.service.initiateBilling(
        makeIntegration({ billingPlanId: null, billingStatus: null }) as never,
        'starter',
      );

      const calls = mocks.freePlanClaimsRepo.createIfNew.mock
        .calls as unknown[][];
      const claim = calls[0][0] as Record<string, unknown>;
      expect(claim).toMatchObject({
        orgId: 'org-1',
        platformType: 'shopify',
        shopDomain: 'test.myshopify.com',
        phoneHash: hashClaimPhone('+201001234567', 'k'.repeat(32)),
      });
      expect(JSON.stringify(claim)).not.toContain('201001234567');
    });

    it('requires a WhatsApp number before Starter can be claimed', async () => {
      const mocks = createMocks();

      await expect(
        mocks.service.initiateBilling(
          makeIntegration({
            billingPlanId: null,
            billingStatus: null,
            merchantWhatsappPhone: null,
          }) as never,
          'starter',
        ),
      ).rejects.toMatchObject({
        response: { code: 'BILLING_FREE_PLAN_PHONE_REQUIRED' },
      });
      expect(mocks.freePlanClaimsRepo.createIfNew).not.toHaveBeenCalled();
      expect(mocks.integrationsRepo.updateById).not.toHaveBeenCalled();
    });

    it('still resumes its own unused Starter when the store has no number', async () => {
      const mocks = createMocks();
      mocks.billingConfig.resolveAllPlans.mockReturnValue([
        {
          id: 'starter',
          name: 'Akeed Starter',
          amount: 0,
          currencyCode: 'USD',
          testMode: true,
          includedVerifications: 60,
        },
      ]);
      mocks.monthlyUsageRepo.getIntegrationUsageForPeriod.mockResolvedValue({
        consumedCount: 5,
        includedLimit: 60,
      });
      mocks.integrationsRepo.updateById.mockResolvedValue(
        makeIntegration() as never,
      );

      await expect(
        mocks.service.initiateBilling(
          makeIntegration({
            billingStatus: 'cancelled',
            merchantWhatsappPhone: null,
          }) as never,
          'starter',
        ),
      ).resolves.toHaveProperty('confirmationUrl');
      expect(mocks.freePlanClaimsRepo.createIfNew).not.toHaveBeenCalled();
      expect(mocks.integrationsRepo.updateById).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({ billingStatus: 'active' }),
      );
    });
  });

  describe('getBillingPlans — free plan claimed by number', () => {
    it('shows Starter as used when the number claimed on another store', async () => {
      const mocks = createMocks();
      mocks.freePlanClaimsRepo.hasClaim.mockResolvedValue(true);

      const result = await mocks.service.getBillingPlans(
        makeIntegration({ billingPlanId: null, billingStatus: null }) as never,
      );

      expect(result.isFreePlanClaimed).toBe(true);
      expect(mocks.freePlanClaimsRepo.hasClaim).toHaveBeenCalledWith({
        platformType: 'shopify',
        shopDomain: 'test.myshopify.com',
        phoneHash: hashClaimPhone('+201001234567', 'k'.repeat(32)),
      });
    });
  });

  describe('initiateBilling — same-plan guard', () => {
    it('returns redirect without Shopify call when plan is already active', async () => {
      const { service, storePlatform } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'pro',
        billingStatus: 'active',
      });

      const result = await service.initiateBilling(integration as any, 'pro');

      expect(result.confirmationUrl).toContain('app.akeed.co');
      expect(
        storePlatform.createRecurringApplicationCharge,
      ).not.toHaveBeenCalled();
    });

    it('proceeds when plan differs from current', async () => {
      const { service, storePlatform } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'starter',
        billingStatus: 'active',
      });

      await service.initiateBilling(integration as any, 'pro');

      expect(storePlatform.createRecurringApplicationCharge).toHaveBeenCalled();
    });

    it('proceeds when billing status is not active', async () => {
      const { service, storePlatform } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'pro',
        billingStatus: 'declined',
      });

      await service.initiateBilling(integration as any, 'pro');

      expect(storePlatform.createRecurringApplicationCharge).toHaveBeenCalled();
    });

    it('renews the active paid plan, replacing it immediately', async () => {
      const { service, storePlatform, integrationsRepo } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'pro',
        billingStatus: 'active',
      });

      const result = await service.initiateBilling(
        integration as any,
        'pro',
        undefined,
        { renew: true },
      );

      expect(result.confirmationUrl).toBe('https://shopify.com/confirm');
      expect(
        storePlatform.createRecurringApplicationCharge,
      ).toHaveBeenCalledWith(
        integration,
        expect.objectContaining({ replaceImmediately: true }),
      );
      expect(
        integrationsRepo.beginShopifyBillingCheckout.mock.calls[0]?.[0],
      ).toMatchObject({
        integrationId: 'int-1',
        orgId: 'org-1',
        planId: 'pro',
        renewal: {
          planId: 'pro',
          previousSubscriptionId: integration.shopifySubscriptionId,
          replacementSubscriptionId: 'gid://shopify/AppSubscription/NEW',
        },
      });
    });

    it('never renews the one-time Starter allowance', async () => {
      const { service, storePlatform } = createMocks();

      await service.initiateBilling(
        makeIntegration({ billingPlanId: 'starter' }) as any,
        'starter',
        undefined,
        { renew: true },
      );

      expect(
        storePlatform.createRecurringApplicationCharge,
      ).not.toHaveBeenCalled();
    });

    it('subscribes again, not renews, once the plan is canceled', async () => {
      const { service, storePlatform } = createMocks();

      await service.initiateBilling(
        makeIntegration({
          billingPlanId: 'pro',
          billingStatus: 'cancelled',
        }) as any,
        'pro',
        undefined,
        { renew: true },
      );

      expect(
        storePlatform.createRecurringApplicationCharge,
      ).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ replaceImmediately: false }),
      );
    });

    it('keeps the default replacement for a plan change', async () => {
      const { service, storePlatform } = createMocks();

      await service.initiateBilling(
        makeIntegration({ billingPlanId: 'basic' }) as any,
        'pro',
        undefined,
        { renew: true },
      );

      expect(
        storePlatform.createRecurringApplicationCharge,
      ).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ replaceImmediately: false }),
      );
    });
  });

  describe('getBillingPlans — own-number allowance', () => {
    it('lists each plan with its separate own-number allowance', async () => {
      const mocks = createMocks();
      // The real plan config, so the response is pinned to it.
      mocks.billingConfig.resolveAllPlans.mockReturnValue(
        resolveBillingPlans({ currencyCode: 'USD', testMode: true }),
      );

      const result = await mocks.service.getBillingPlans(
        makeIntegration({ billingPlanId: 'basic' }) as any,
      );

      expect(
        result.plans.map((plan) => [
          plan.id,
          plan.includedVerifications,
          plan.ownNumberIncludedVerifications,
        ]),
      ).toEqual([
        // Starter is not this store's plan, so it would be a new claim.
        ['starter', 40, 100],
        ['lite', 150, 0],
        ['basic', 400, 2000],
        ['pro', 1500, 30000],
        ['business', 4000, 30000],
      ]);
      const byId = new Map(result.plans.map((plan) => [plan.id, plan]));
      expect(byId.get('lite')).toMatchObject({
        allowanceVariesByCountry: true,
        features: [],
        ownNumberUnlimited: false,
      });
      expect(byId.get('basic')).toMatchObject({
        features: ['reminder', 'thank_you', 'deposits', 'own_number'],
        ownNumberUnlimited: false,
      });
      expect(byId.get('pro')).toMatchObject({ ownNumberUnlimited: true });
      expect(byId.get('pro')?.features).toContain('shipping');
      for (const id of ['lite', 'basic', 'pro', 'business'] as const)
        expect(byId.get(id)?.allowanceVariesByCountry).toBe(true);
      expect(byId.get('starter')).not.toHaveProperty(
        'allowanceVariesByCountry',
      );
    });

    it.each([
      [{ merchantWhatsappPhone: '+212612345678' }, 300],
      [{ merchantWhatsappPhone: '+923001234567' }, 300],
      [{ merchantWhatsappPhone: null, countryCode: 'TR' }, 400],
      [{ merchantWhatsappPhone: null, countryCode: null }, 300],
      [
        { allowanceCountryCode: 'MA', merchantWhatsappPhone: '+201001234567' },
        300,
      ],
    ])(
      'shows a new Basic store its own allowance (%j)',
      async (store, basic) => {
        const mocks = createMocks();
        mocks.billingConfig.resolveAllPlans.mockReturnValue(
          resolveBillingPlans({ currencyCode: 'USD', testMode: true }),
        );
        const result = await mocks.service.getBillingPlans(
          makeIntegration({
            ...store,
            billingActivatedAt: '2026-12-10T00:00:00Z',
          }) as any,
        );
        expect(
          result.plans.find((plan) => plan.id === 'basic')
            ?.includedVerifications,
        ).toBe(basic);
      },
    );

    it('shows each paid Shopify plan its extra-message rate', async () => {
      const mocks = createMocks();
      mocks.billingConfig.resolveAllPlans.mockReturnValue(
        resolveBillingPlans({ currencyCode: 'USD', testMode: true }),
      );
      const rates = async (store: Record<string, unknown>) =>
        Object.fromEntries(
          (
            await mocks.service.getBillingPlans(makeIntegration(store) as any)
          ).plans.map((plan) => [plan.id, plan.extraMessageRateMicros]),
        );
      expect(await rates({ billingPlanId: 'basic' })).toEqual({
        starter: undefined,
        lite: 40_000,
        basic: 30_000,
        pro: 25_000,
        business: 20_000,
      });
    });

    it('shows a grandfathered Starter its 60 + 200', async () => {
      const mocks = createMocks();
      mocks.billingConfig.resolveAllPlans.mockReturnValue(
        resolveBillingPlans({ currencyCode: 'USD', testMode: true }),
      );
      const result = await mocks.service.getBillingPlans(
        makeIntegration({ billingPlanId: 'starter' }) as any,
      );
      const starter = result.plans.find((plan) => plan.id === 'starter');
      expect([
        starter?.includedVerifications,
        starter?.ownNumberIncludedVerifications,
      ]).toEqual([60, 200]);
    });

    const planAllowances = async (store: Record<string, unknown>) => {
      const mocks = createMocks();
      mocks.billingConfig.resolveAllPlans.mockReturnValue(
        resolveBillingPlans({ currencyCode: 'USD', testMode: true }),
      );
      const result = await mocks.service.getBillingPlans(
        makeIntegration(store) as any,
      );
      return Object.fromEntries(
        result.plans.map((plan) => [plan.id, plan.includedVerifications]),
      );
    };

    it('shows a Moroccan Pro store from before the change its 1,000, and other plans as new subscriptions', async () => {
      expect(
        await planAllowances({
          billingPlanId: 'pro',
          allowanceCountryCode: 'MA',
          billingActivatedAt: '2026-11-01T00:00:00Z',
        }),
      ).toMatchObject({ basic: 300, pro: 1000, business: 2000 });
    });

    it('shows a Moroccan Scale store from before the change its 2,500', async () => {
      expect(
        await planAllowances({
          billingPlanId: 'business',
          allowanceCountryCode: 'MA',
          billingActivatedAt: '2026-11-01T00:00:00Z',
        }),
      ).toMatchObject({ pro: 800, business: 2500 });
    });

    it('raises an Egyptian Pro store from before the change to 1,500', async () => {
      expect(
        await planAllowances({
          billingPlanId: 'pro',
          allowanceCountryCode: 'EG',
          billingActivatedAt: '2026-11-01T00:00:00Z',
        }),
      ).toMatchObject({ pro: 1500, business: 4000 });
    });

    it('keeps the Mexican Scale allowance at 3,000', async () => {
      expect(
        await planAllowances({ allowanceCountryCode: 'MX' }),
      ).toMatchObject({ pro: 1500, business: 3000 });
    });

    it('shows a Kuwaiti store the new Pro and Scale allowances', async () => {
      expect(
        await planAllowances({
          billingPlanId: 'basic',
          allowanceCountryCode: 'KW',
          billingActivatedAt: '2027-01-10T00:00:00Z',
        }),
      ).toMatchObject({ lite: 60, basic: 150, pro: 400, business: 1000 });
    });
  });

  describe('getBillingPlans — current plan', () => {
    it('names the active plan', async () => {
      const { service } = createMocks();

      await expect(
        service.getBillingPlans(
          makeIntegration({ billingPlanId: 'basic' }) as any,
        ),
      ).resolves.toMatchObject({ currentPlanId: 'basic' });
    });

    it('names no plan once the subscription is canceled', async () => {
      const { service } = createMocks();

      await expect(
        service.getBillingPlans(
          makeIntegration({
            billingPlanId: 'basic',
            billingStatus: 'cancelled',
          }) as any,
        ),
      ).resolves.toMatchObject({ currentPlanId: null });
    });
  });

  describe('initiatePaidPlan — does not overwrite active billing state', () => {
    it('writes pendingBillingPlanId and preserves billingPlanId and billingStatus', async () => {
      const { service, integrationsRepo } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'starter',
        billingStatus: 'active',
      });

      await service.initiateBilling(integration as any, 'pro');

      expect(
        integrationsRepo.beginShopifyBillingCheckout.mock.calls[0]?.[0],
      ).toMatchObject({
        integrationId: 'int-1',
        orgId: 'org-1',
        planId: 'pro',
        observedStatusAt: null,
        renewal: null,
      });
      expect(integrationsRepo.updateById).not.toHaveBeenCalled();
    });
  });

  describe('handleBillingCallback — active approval', () => {
    it.each([
      {
        status: 'cancelled',
        delay: 30_000,
        matches: true,
        event: 'plan_renewed',
      },
      {
        status: 'cancelled',
        delay: 121_000,
        matches: true,
        event: 'plan_upgraded',
      },
      {
        status: 'cancelled',
        delay: 30_000,
        matches: false,
        event: 'plan_upgraded',
      },
      {
        status: 'expired',
        delay: 30_000,
        matches: true,
        event: 'plan_upgraded',
      },
      {
        status: 'declined',
        delay: 30_000,
        matches: true,
        event: 'plan_upgraded',
      },
      {
        status: 'frozen',
        delay: 30_000,
        matches: true,
        event: 'plan_upgraded',
      },
    ])(
      'records $event if the old $status webhook arrives $delay ms before callback (match $matches)',
      async ({ status, delay, matches, event }) => {
        const mocks = createMocks();
        const adminLifecycles = {
          markMilestone: jest.fn(),
          recordEvent: jest.fn(),
        };
        const service = new BillingService(
          mocks.integrationsRepo as any,
          mocks.freePlanClaimsRepo as any,
          mocks.monthlyUsageRepo as any,
          mocks.storePlatform as any,
          mocks.billingConfig as any,
          adminLifecycles as any,
        );
        const oldId = 'gid://shopify/AppSubscription/OLD';
        const newId = 'gid://shopify/AppSubscription/NEW';
        const initiatedAt = new Date(Date.now() - delay - 30_000).toISOString();
        const canceledAt = new Date(Date.now() - delay).toISOString();
        let integration = makeIntegration({
          billingPlanId: 'pro',
          pendingBillingPlanId: 'pro',
          billingInitiatedAt: initiatedAt,
          metadata: {
            [RENEWAL_CHECKOUT_METADATA_KEY]: {
              previousSubscriptionId: oldId,
              replacementSubscriptionId: matches
                ? newId
                : 'gid://shopify/AppSubscription/OTHER',
              planId: 'pro',
              initiatedAt,
            },
          },
        });
        mocks.integrationsRepo.findByPlatformDomain.mockImplementation(
          () => integration,
        );
        const webhook = new ShopifyBillingWebhookService(
          {
            ...mocks.integrationsRepo,
            updateCurrentShopifySubscriptionStatus: jest.fn(
              (_, __, updates: Record<string, unknown>) => {
                integration = {
                  ...integration,
                  ...updates,
                  billingCanceledAt: canceledAt,
                };
                return true;
              },
            ),
          } as any,
          { insertIfNew: jest.fn().mockResolvedValue(true) } as any,
          {} as any,
          {} as any,
        );
        await webhook.handleAppSubscriptionUpdate(
          {
            app_subscription: {
              admin_graphql_api_id: oldId,
              status: status.toUpperCase(),
            },
          },
          'test.myshopify.com',
          'old-webhook-id',
          'app_subscriptions/update',
        );
        mocks.storePlatform.getAppSubscriptionStatus.mockResolvedValue({
          id: newId,
          status: 'ACTIVE',
        });

        await service.handleBillingCallback({
          shop: 'test.myshopify.com',
          chargeId: newId,
        });

        expect(adminLifecycles.recordEvent).toHaveBeenCalledWith(
          'int-1',
          event,
          { planId: 'pro' },
        );
        expect(
          mocks.storePlatform.cancelAppSubscription,
        ).not.toHaveBeenCalled();
        expect(
          mocks.monthlyUsageRepo.resetCountersForPeriod,
        ).toHaveBeenCalledTimes(1);
      },
    );

    it('promotes pendingBillingPlanId to billingPlanId and resets usage', async () => {
      const { service, integrationsRepo, monthlyUsageRepo, storePlatform } =
        createMocks();
      const integration = makeIntegration({
        billingPlanId: 'starter',
        pendingBillingPlanId: 'pro',
        billingStatus: 'active',
        shopifySubscriptionId: 'gid://shopify/AppSubscription/OLD',
      });

      integrationsRepo.findByPlatformDomain.mockResolvedValue(integration);
      storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/NEW',
        status: 'ACTIVE',
      });

      await service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/NEW',
      });

      // Should have called cancelAppSubscription for the old subscription
      expect(storePlatform.cancelAppSubscription).toHaveBeenCalledWith(
        integration,
        'gid://shopify/AppSubscription/OLD',
      );

      // Find the persistBillingState update (the one with planId)
      const activationCall = integrationsRepo.updateById.mock.calls.find(
        (call) => call[1].billingPlanId !== undefined,
      );
      expect(activationCall).toBeDefined();
      const updates = activationCall![1];
      expect(updates.billingPlanId).toBe('pro');
      expect(updates.pendingBillingPlanId).toBeNull();
      expect(updates.billingStatus).toBe('active');
      expect(updates.shopifySubscriptionId).toBe(
        'gid://shopify/AppSubscription/NEW',
      );

      // Should reset usage
      expect(monthlyUsageRepo.resetCountersForPeriod).toHaveBeenCalled();
    });

    it('leaves the live subscription and its period alone on a replayed callback', async () => {
      const { service, integrationsRepo, monthlyUsageRepo, storePlatform } =
        createMocks();
      integrationsRepo.findByPlatformDomain.mockResolvedValue(
        makeIntegration({
          billingPlanId: 'pro',
          billingStatus: 'active',
          shopifySubscriptionId: 'gid://shopify/AppSubscription/LIVE',
        }),
      );
      storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/LIVE',
        status: 'ACTIVE',
      });

      await service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/LIVE',
      });

      expect(storePlatform.cancelAppSubscription).not.toHaveBeenCalled();
      expect(monthlyUsageRepo.resetCountersForPeriod).not.toHaveBeenCalled();
      for (const [, updates] of integrationsRepo.updateById.mock.calls) {
        expect(updates).not.toHaveProperty('billingActivatedAt');
      }
    });

    it.each([
      ['starter', 'pro', 'plan_upgraded'],
      ['pro', 'pro', 'plan_renewed'],
    ])(
      'records %s → %s as %s',
      async (billingPlanId, pendingBillingPlanId, event) => {
        const mocks = createMocks();
        const adminLifecycles = {
          markMilestone: jest.fn(),
          recordEvent: jest.fn(),
        };
        const service = new BillingService(
          mocks.integrationsRepo as any,
          mocks.freePlanClaimsRepo as any,
          mocks.monthlyUsageRepo as any,
          mocks.storePlatform as any,
          mocks.billingConfig as any,
          adminLifecycles as any,
          mocks.capacityRecovery as any,
        );
        mocks.integrationsRepo.findByPlatformDomain.mockResolvedValue(
          makeIntegration({ billingPlanId, pendingBillingPlanId }),
        );
        mocks.storePlatform.getAppSubscriptionStatus.mockResolvedValue({
          id: 'gid://shopify/AppSubscription/NEW',
          status: 'ACTIVE',
        });

        await service.handleBillingCallback({
          shop: 'test.myshopify.com',
          chargeId: 'gid://shopify/AppSubscription/NEW',
        });

        expect(adminLifecycles.recordEvent).toHaveBeenCalledWith(
          'int-1',
          event,
          { planId: pendingBillingPlanId },
        );
      },
    );
  });

  describe('handleBillingCallback — declined with existing active plan', () => {
    it('preserves current billingPlanId and billingStatus, clears pendingBillingPlanId', async () => {
      const { service, integrationsRepo, monthlyUsageRepo, storePlatform } =
        createMocks();
      const integration = makeIntegration({
        billingPlanId: 'starter',
        pendingBillingPlanId: 'pro',
        billingStatus: 'active',
      });

      integrationsRepo.findByPlatformDomain.mockResolvedValue(integration);
      storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/NEW',
        status: 'DECLINED',
      });

      await service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/NEW',
      });

      const updateCall = integrationsRepo.updateById.mock.calls[0];
      const updates = updateCall[1];

      // Should clear pendingBillingPlanId
      expect(updates.pendingBillingPlanId).toBeNull();
      // Should NOT overwrite billingStatus or billingPlanId
      expect(updates.billingStatus).toBeUndefined();
      expect(updates.billingPlanId).toBeUndefined();
      // Should NOT reset usage
      expect(monthlyUsageRepo.resetCountersForPeriod).not.toHaveBeenCalled();
    });
  });

  describe('handleBillingCallback — declined during first onboarding (no active plan)', () => {
    it('writes declined status when there is no existing active plan', async () => {
      const { service, integrationsRepo, storePlatform } = createMocks();
      const integration = makeIntegration({
        billingPlanId: null,
        pendingBillingPlanId: 'pro',
        billingStatus: null,
      });

      integrationsRepo.findByPlatformDomain.mockResolvedValue(integration);
      storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/NEW',
        status: 'DECLINED',
      });

      await service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/NEW',
      });

      const updateCall = integrationsRepo.updateById.mock.calls[0];
      const updates = updateCall[1];

      expect(updates.pendingBillingPlanId).toBeNull();
      // Should write the declined status since there's no active plan
      expect(updates.billingStatus).toBe('declined');
    });
  });

  describe('free plan dead-end scenario — resolved by pendingBillingPlanId', () => {
    it('starter user upgrading to pro keeps billingPlanId=starter, so decline does not cause dead-end', async () => {
      const { service, integrationsRepo, storePlatform } = createMocks();

      // Step 1: Starter user initiates upgrade to pro
      const integration = makeIntegration({
        billingPlanId: 'starter',
        billingStatus: 'active',
      });

      await service.initiateBilling(integration as any, 'pro');

      // Verify billingPlanId was NOT changed
      expect(integrationsRepo.updateById).not.toHaveBeenCalled();
      expect(integrationsRepo.beginShopifyBillingCheckout).toHaveBeenCalledWith(
        expect.objectContaining({ planId: 'pro', renewal: null }),
      );

      // Step 2: Merchant declines
      const integrationAfterInitiate = makeIntegration({
        billingPlanId: 'starter',
        pendingBillingPlanId: 'pro',
        billingStatus: 'active',
      });

      integrationsRepo.findByPlatformDomain.mockResolvedValue(
        integrationAfterInitiate,
      );
      integrationsRepo.updateById.mockClear();
      storePlatform.getAppSubscriptionStatus.mockResolvedValue({
        id: 'gid://shopify/AppSubscription/NEW',
        status: 'DECLINED',
      });

      await service.handleBillingCallback({
        shop: 'test.myshopify.com',
        chargeId: 'gid://shopify/AppSubscription/NEW',
      });

      // Verify billingPlanId remains starter, billingStatus remains active
      const declineUpdate = integrationsRepo.updateById.mock.calls[0][1];
      expect(declineUpdate.billingPlanId).toBeUndefined();
      expect(declineUpdate.billingStatus).toBeUndefined();
      expect(declineUpdate.pendingBillingPlanId).toBeNull();
    });
  });

  describe('usage reset prevention', () => {
    it('does not reset usage when initiatePaidPlan is called (only on activation)', async () => {
      const { service, monthlyUsageRepo } = createMocks();
      const integration = makeIntegration({
        billingPlanId: 'starter',
        billingStatus: 'active',
      });

      await service.initiateBilling(integration as any, 'pro');

      expect(monthlyUsageRepo.resetCountersForPeriod).not.toHaveBeenCalled();
    });
  });
});

/* eslint-enable @typescript-eslint/no-unsafe-argument */

describe('BillingService capacity recovery', () => {
  it('resumes blocked orders once a new plan is active', async () => {
    const { service, integrationsRepo, storePlatform, capacityRecovery } =
      createMocks();
    integrationsRepo.findByPlatformDomain.mockResolvedValue(
      makeIntegration({
        billingPlanId: 'starter',
        pendingBillingPlanId: 'pro',
        billingStatus: 'active',
        shopifySubscriptionId: 'gid://shopify/AppSubscription/OLD',
      }),
    );
    storePlatform.getAppSubscriptionStatus.mockResolvedValue({
      id: 'gid://shopify/AppSubscription/NEW',
      status: 'ACTIVE',
    });

    await service.handleBillingCallback({
      shop: 'test.myshopify.com',
      chargeId: 'gid://shopify/AppSubscription/NEW',
    });

    expect(capacityRecovery.request).toHaveBeenCalledWith(
      'org-1',
      'plan_activated',
    );
  });

  it('resumes nothing when the merchant declines the plan', async () => {
    const { service, integrationsRepo, storePlatform, capacityRecovery } =
      createMocks();
    integrationsRepo.findByPlatformDomain.mockResolvedValue(
      makeIntegration({
        billingPlanId: 'starter',
        pendingBillingPlanId: 'pro',
        billingStatus: 'active',
      }),
    );
    storePlatform.getAppSubscriptionStatus.mockResolvedValue({
      id: 'gid://shopify/AppSubscription/NEW',
      status: 'DECLINED',
    });

    await service.handleBillingCallback({
      shop: 'test.myshopify.com',
      chargeId: 'gid://shopify/AppSubscription/NEW',
    });

    expect(capacityRecovery.request).not.toHaveBeenCalled();
  });
});
