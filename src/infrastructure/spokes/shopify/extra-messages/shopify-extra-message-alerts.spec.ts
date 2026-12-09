import { ConfigService } from '@nestjs/config';
import { ShopifyExtraMessageAlerts } from './shopify-extra-message-alerts';
import type { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import type { ShopifyOverageAuthorizationsRepository } from '../../../database/repositories/shopify-overage-authorizations.repository';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from '../../../../shared/config/shopify-overage.config';

const SHOP = 'pilot-store.myshopify.com';
const STORE = { id: 'int-1', orgId: 'org-1' };
const PLAN = {
  planId: 'pro',
  periodStart: '2026-12-01',
  consumedCount: 1000,
  includedLimit: 1000,
};

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: SHOP,
    isActive: true,
    billingPlanId: 'pro',
    billingStatus: 'active',
    paidThroughAt: null,
    allowanceCountryCode: 'EG',
    shopifyHostedBilling: true,
    shopifyHostedUsageMetered: true,
    shopifyHostedTrialEndsAt: null,
    ...overrides,
  };
}

function setup(
  options: {
    row?: Record<string, unknown> | null;
    pilot?: string;
    authorization?: Record<string, unknown> | null;
    usage?: { consumed: number; micros: number };
  } = {},
) {
  const integrations = {
    findById: jest
      .fn()
      .mockResolvedValue(options.row === null ? undefined : row(options.row)),
  };
  const authorizations = {
    find: jest.fn().mockResolvedValue(
      options.authorization === undefined
        ? {
            status: 'on',
            capMicros: 25_000_000,
            consentedRateMicros: 25_000,
          }
        : options.authorization,
    ),
    periodUsage: jest
      .fn()
      .mockResolvedValue(options.usage ?? { consumed: 0, micros: 0 }),
  };
  const config = new ConfigService({
    [SHOPIFY_OVERAGE_CONFIG]: parseShopifyOverageConfig({
      SHOPIFY_OVERAGE_ENABLED: 'true',
      SHOPIFY_OVERAGE_PILOT_SHOPS: options.pilot ?? SHOP,
    }),
  });
  return {
    alerts: new ShopifyExtraMessageAlerts(
      integrations as unknown as IntegrationsRepository,
      authorizations as unknown as ShopifyOverageAuthorizationsRepository,
      config,
    ),
    authorizations,
  };
}

describe('ShopifyExtraMessageAlerts', () => {
  it('reports the levels reached this period with the rate and cap', async () => {
    const { alerts, authorizations } = setup({
      usage: { consumed: 900, micros: 22_500_000 },
    });
    await expect(alerts.evaluate(STORE, PLAN)).resolves.toEqual({
      replacesPlanLimit: true,
      levels: ['started', 'cap_near'],
      facts: {
        rateMicros: 25_000,
        capMicros: 25_000_000,
        periodCount: 900,
        periodMicros: 22_500_000,
        pause: null,
      },
    });
    expect(authorizations.periodUsage).toHaveBeenCalledWith(
      { integrationId: 'int-1', orgId: 'org-1' },
      '2026-12-01',
    );
  });

  it('invites a store that never switched on', async () => {
    const { alerts } = setup({ authorization: null });
    await expect(alerts.evaluate(STORE, PLAN)).resolves.toMatchObject({
      replacesPlanLimit: true,
      levels: ['not_authorized'],
      facts: { capMicros: null, pause: 'off' },
    });
  });

  it('reports a cap above a downgraded plan maximum as that maximum', async () => {
    const { alerts } = setup({
      authorization: {
        status: 'on',
        capMicros: 100_000_000,
        consentedRateMicros: 40_000,
      },
    });
    await expect(
      alerts.evaluate(STORE, { ...PLAN, planId: 'lite' }),
    ).resolves.toMatchObject({ facts: { capMicros: 20_000_000 } });
  });

  it.each([
    ['not found', { row: null }],
    ['of another organization', { row: { orgId: 'org-2' } }],
    ['outside the pilot list', { pilot: 'other.myshopify.com' }],
    ['on the legacy Billing API', { row: { shopifyHostedBilling: false } }],
    ['without the meter', { row: { shopifyHostedUsageMetered: false } }],
    [
      'in a Shopify free trial',
      { row: { shopifyHostedTrialEndsAt: '2999-01-01T00:00:00Z' } },
    ],
    ['frozen', { row: { billingStatus: 'frozen' } }],
    ['standalone', { row: { platformType: 'standalone' } }],
  ])('leaves a store %s to the plan alerts', async (_name, options) => {
    const { alerts } = setup(options);
    await expect(alerts.evaluate(STORE, PLAN)).resolves.toBeNull();
  });

  it('leaves Starter to the plan alerts', async () => {
    const { alerts } = setup();
    await expect(
      alerts.evaluate(STORE, { ...PLAN, planId: 'starter' }),
    ).resolves.toBeNull();
  });
});
