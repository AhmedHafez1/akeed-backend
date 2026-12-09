import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { ExtraMessagesService } from './extra-messages.service';
import type { OnboardingStateService } from './onboarding-state.service';
import type { ShopifyOverageAuthorizationsRepository } from '../../infrastructure/database/repositories/shopify-overage-authorizations.repository';
import type { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import type { CapacityRecoveryProducer } from '../capacity-recovery/capacity-recovery.producer';
import type { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from '../../shared/config/shopify-overage.config';

const SHOP = 'pilot-store.myshopify.com';

function store(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: SHOP,
    isActive: true,
    billingPlanId: 'pro',
    billingStatus: 'active',
    allowanceCountryCode: 'EG',
    shopifyHostedBilling: true,
    shopifyHostedUsageMetered: true,
    shopifyHostedTrialEndsAt: null,
    ...overrides,
  };
}

const owner: AuthenticatedUser = {
  userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  orgId: 'org-1',
  role: 'owner',
  source: 'shopify',
  shop: SHOP,
};

function setup(
  options: {
    store?: Record<string, unknown>;
    pilot?: string;
    authorization?: Record<string, unknown> | null;
  } = {},
) {
  const state = {
    resolveCurrentIntegration: jest
      .fn()
      .mockResolvedValue(store(options.store)),
  };
  const authorizations = {
    find: jest.fn().mockResolvedValue(options.authorization ?? null),
    periodUsage: jest.fn().mockResolvedValue({ consumed: 3, micros: 75_000 }),
    enable: jest.fn().mockResolvedValue(undefined),
    disable: jest.fn().mockResolvedValue(undefined),
    dismissPrompt: jest.fn().mockResolvedValue(undefined),
  };
  const entitlements = {
    readEntitlement: jest.fn().mockResolvedValue({
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      consumedCount: 1000,
      includedLimit: 1000,
    }),
  };
  const recovery = { request: jest.fn().mockResolvedValue(undefined) };
  const config = new ConfigService({
    [SHOPIFY_OVERAGE_CONFIG]: parseShopifyOverageConfig({
      SHOPIFY_OVERAGE_ENABLED: 'true',
      SHOPIFY_OVERAGE_PILOT_SHOPS: options.pilot ?? SHOP,
    }),
  });
  const service = new ExtraMessagesService(
    state as unknown as OnboardingStateService,
    authorizations as unknown as ShopifyOverageAuthorizationsRepository,
    entitlements as unknown as BillingEntitlementService,
    config,
    {
      countBlocked: jest.fn().mockResolvedValue(4),
    } as unknown as VerificationsRepository,
    recovery as unknown as CapacityRecoveryProducer,
  );
  return { service, authorizations, recovery };
}

describe('ExtraMessagesService', () => {
  it('shows the rate, cap range and this period for an offered store', async () => {
    const { service } = setup({
      authorization: {
        status: 'on',
        capMicros: 25_000_000,
        consentedRateMicros: 25_000,
        promptDismissedAt: null,
      },
    });
    await expect(service.read(owner)).resolves.toEqual({
      offered: true,
      planId: 'pro',
      rateMicros: 25_000,
      capLimits: {
        minMicros: 1_000_000,
        defaultMicros: 25_000_000,
        maxMicros: 100_000_000,
      },
      enabled: true,
      capMicros: 25_000_000,
      consentedRateMicros: 25_000,
      needsConsent: false,
      metered: true,
      inTrial: false,
      trialEndsAt: null,
      heldOrders: 4,
      period: {
        start: '2026-12-01',
        end: '2026-12-31',
        count: 3,
        micros: 75_000,
        allowanceUsed: 1000,
        allowanceLimit: 1000,
      },
      promptDismissedAt: null,
    });
  });

  it.each([
    ['outside the pilot list', { pilot: 'other.myshopify.com' }],
    ['on Starter', { store: { billingPlanId: 'starter' } }],
    ['on the legacy Billing API', { store: { shopifyHostedBilling: false } }],
    [
      'whose subscription predates the meter',
      { store: { shopifyHostedUsageMetered: false } },
    ],
    ['uninstalled', { store: { isActive: false } }],
    ['standalone', { store: { platformType: 'standalone' } }],
  ])('offers nothing to a store %s and refuses changes', async (_n, opts) => {
    const { service, authorizations } = setup(opts);
    await expect(service.read(owner)).resolves.toMatchObject({
      offered: false,
      rateMicros: null,
      period: null,
    });
    await expect(
      service.update(owner, { enabled: true, capMicros: 5_000_000 }),
    ).rejects.toMatchObject({
      response: { code: 'SHOPIFY_EXTRA_MESSAGES_UNAVAILABLE' },
    });
    expect(authorizations.enable).not.toHaveBeenCalled();
  });

  it('records the agreed rate, cap and member, then lets held orders send', async () => {
    const { service, authorizations, recovery } = setup();
    await service.update(owner, { enabled: true, capMicros: 40_000_000 });
    expect(authorizations.enable).toHaveBeenCalledWith(
      { integrationId: 'int-1', orgId: 'org-1' },
      expect.objectContaining({
        capMicros: 40_000_000,
        rateMicros: 25_000,
        userId: owner.userId,
      }),
    );
    expect(recovery.request).toHaveBeenCalledWith('org-1', 'overage_enabled');
  });

  it.each([
    [undefined, 'missing'],
    [500_000, 'below_minimum'],
    [100_010_000, 'above_max'],
    [25_005_000, 'not_whole_cents'],
  ])('refuses cap %p as %s', async (capMicros, reason) => {
    const { service, authorizations, recovery } = setup();
    await expect(
      service.update(owner, { enabled: true, capMicros }),
    ).rejects.toMatchObject({
      response: { code: 'SHOPIFY_EXTRA_MESSAGES_CAP_INVALID', reason },
    });
    expect(authorizations.enable).not.toHaveBeenCalled();
    expect(recovery.request).not.toHaveBeenCalled();
  });

  it('switches off without needing a cap', async () => {
    const { service, authorizations, recovery } = setup();
    await service.update(owner, { enabled: false });
    expect(authorizations.disable).toHaveBeenCalledWith(
      { integrationId: 'int-1', orgId: 'org-1' },
      expect.objectContaining({ userId: owner.userId }),
    );
    expect(recovery.request).not.toHaveBeenCalled();
  });

  it('lets a viewer read but not change anything', async () => {
    const { service, authorizations } = setup();
    const viewer = { ...owner, role: 'viewer' as const };
    await expect(service.read(viewer)).resolves.toMatchObject({
      offered: true,
    });
    for (const change of [
      () => service.update(viewer, { enabled: true, capMicros: 5_000_000 }),
      () => service.update(viewer, { enabled: false }),
      () => service.dismissPrompt(viewer),
    ])
      await expect(change()).rejects.toMatchObject({
        response: { code: 'SHOPIFY_EXTRA_MESSAGES_READ_ONLY' },
      });
    expect(authorizations.enable).not.toHaveBeenCalled();
    expect(authorizations.disable).not.toHaveBeenCalled();
    expect(authorizations.dismissPrompt).not.toHaveBeenCalled();
  });

  it('asks again after a downgrade raises the rate, and lowers the cap to the new maximum', async () => {
    const { service } = setup({
      store: { billingPlanId: 'lite' },
      authorization: {
        status: 'on',
        capMicros: 100_000_000,
        consentedRateMicros: 25_000,
        promptDismissedAt: null,
      },
    });
    await expect(service.read(owner)).resolves.toMatchObject({
      rateMicros: 40_000,
      capMicros: 20_000_000,
      needsConsent: true,
    });
  });

  it('shows a running Shopify trial', async () => {
    const { service } = setup({
      store: { shopifyHostedTrialEndsAt: '2999-01-01T00:00:00Z' },
    });
    await expect(service.read(owner)).resolves.toMatchObject({
      inTrial: true,
    });
  });

  it('stores a dismissal only for an offered store', async () => {
    const offered = setup();
    await offered.service.dismissPrompt(owner);
    expect(offered.authorizations.dismissPrompt).toHaveBeenCalled();
    const notOffered = setup({ pilot: 'other.myshopify.com' });
    await notOffered.service.dismissPrompt(owner);
    expect(notOffered.authorizations.dismissPrompt).not.toHaveBeenCalled();
  });
});
