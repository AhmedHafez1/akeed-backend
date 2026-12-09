import { ConfigService } from '@nestjs/config';
import { ShopifyExtraMessages } from './shopify-extra-messages';
import type { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import type { ShopifyOverageAuthorizationsRepository } from '../../../database/repositories/shopify-overage-authorizations.repository';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from '../../../../shared/config/shopify-overage.config';

const SHOP = 'pilot-store.myshopify.com';
const STORE = { id: 'int-1', orgId: 'org-1' };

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
  } = {},
) {
  const integrations = {
    findById: jest
      .fn()
      .mockResolvedValue(options.row === null ? undefined : row(options.row)),
  };
  const authorizations = {
    find: jest
      .fn()
      .mockResolvedValue(
        options.authorization === undefined
          ? { status: 'on', capMicros: 25_000_000, consentedRateMicros: 25_000 }
          : options.authorization,
      ),
  };
  const config = new ConfigService({
    [SHOPIFY_OVERAGE_CONFIG]: parseShopifyOverageConfig({
      SHOPIFY_OVERAGE_ENABLED: 'true',
      SHOPIFY_OVERAGE_PILOT_SHOPS: options.pilot ?? SHOP,
    }),
  });
  return {
    extra: new ShopifyExtraMessages(
      integrations as unknown as IntegrationsRepository,
      authorizations as unknown as ShopifyOverageAuthorizationsRepository,
      config,
    ),
    authorizations,
  };
}

describe('ShopifyExtraMessages', () => {
  it('carries on past the plan for a store switched on at its rate', async () => {
    const { extra, authorizations } = setup();
    await expect(extra.continuesPastPlanLimit(STORE, 'pro')).resolves.toBe(
      true,
    );
    expect(authorizations.find).toHaveBeenCalledWith({
      integrationId: 'int-1',
      orgId: 'org-1',
    });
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
    ['never switched on', { authorization: null }],
    [
      'switched off',
      {
        authorization: {
          status: 'off',
          capMicros: 25_000_000,
          consentedRateMicros: 25_000,
        },
      },
    ],
  ])('stops a store %s at its plan limit', async (_name, options) => {
    const { extra } = setup(options);
    await expect(extra.continuesPastPlanLimit(STORE, 'pro')).resolves.toBe(
      false,
    );
  });

  it('stops a store whose plan rate rose above the agreed one', async () => {
    const { extra } = setup();
    await expect(extra.continuesPastPlanLimit(STORE, 'lite')).resolves.toBe(
      false,
    );
  });

  it('stops Starter, which has no extra messages', async () => {
    const { extra } = setup();
    await expect(extra.continuesPastPlanLimit(STORE, 'starter')).resolves.toBe(
      false,
    );
  });
});
