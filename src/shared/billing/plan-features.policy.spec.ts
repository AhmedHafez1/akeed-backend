import { ForbiddenException } from '@nestjs/common';
import {
  assertPlanFeatureAvailable,
  isPlanFeatureAvailable,
  planFeatures,
  requiredPlanFor,
  resolveAllPlanFeatureAccess,
  PLAN_FEATURE_LOCKED_CODE,
  type PlanFeatureSource,
} from './plan-features.policy';
import {
  isOwnNumberUnlimited,
  OWN_NUMBER_FAIR_USE_CAP,
  resolveBillingPlans,
  resolvePeriodicPlanAllowances,
} from './billing-plan';

function shopify(
  billingPlanId: string | null,
  legacyPlanFeatures: string[] = [],
): PlanFeatureSource {
  return { platformType: 'shopify', billingPlanId, legacyPlanFeatures };
}

describe('plan features', () => {
  it('lists what each plan includes', () => {
    expect(planFeatures('starter')).toEqual(['reminder']);
    expect(planFeatures('lite')).toEqual([]);
    expect(planFeatures('basic')).toEqual([
      'reminder',
      'thank_you',
      'deposits',
      'own_number',
    ]);
    expect(planFeatures('pro')).toEqual([
      'reminder',
      'thank_you',
      'deposits',
      'own_number',
      'shipping',
    ]);
    expect(planFeatures('business')).toEqual(planFeatures('pro'));
  });

  it('offers the cheapest paid plan that unlocks a feature', () => {
    expect(requiredPlanFor('reminder')).toBe('basic');
    expect(requiredPlanFor('thank_you')).toBe('basic');
    expect(requiredPlanFor('deposits')).toBe('basic');
    expect(requiredPlanFor('own_number')).toBe('basic');
    expect(requiredPlanFor('shipping')).toBe('pro');
  });

  it('gives Lite confirmation only', () => {
    const access = resolveAllPlanFeatureAccess(shopify('lite'));
    expect(access.reminder).toEqual({
      available: false,
      requiredPlanId: 'basic',
    });
    expect(access.shipping).toEqual({
      available: false,
      requiredPlanId: 'pro',
    });
  });

  it('gives Starter the reminder and nothing else', () => {
    expect(isPlanFeatureAvailable(shopify('starter'), 'reminder')).toBe(true);
    expect(isPlanFeatureAvailable(shopify('starter'), 'thank_you')).toBe(false);
    expect(isPlanFeatureAvailable(shopify(null), 'reminder')).toBe(true);
    expect(isPlanFeatureAvailable(shopify(null), 'own_number')).toBe(false);
  });

  it('keeps the features a Starter store had on, only while on Starter', () => {
    const legacy = ['thank_you', 'own_number', 'shipping'];
    expect(
      isPlanFeatureAvailable(shopify('starter', legacy), 'thank_you'),
    ).toBe(true);
    expect(isPlanFeatureAvailable(shopify('starter', legacy), 'shipping')).toBe(
      true,
    );
    expect(isPlanFeatureAvailable(shopify('starter', legacy), 'deposits')).toBe(
      false,
    );
    // Moving to Lite ends them; Basic gives its own set back.
    expect(isPlanFeatureAvailable(shopify('lite', legacy), 'own_number')).toBe(
      false,
    );
    expect(isPlanFeatureAvailable(shopify('basic', legacy), 'shipping')).toBe(
      false,
    );
  });

  it('never locks a store that is not on Shopify', () => {
    for (const platformType of ['standalone', 'easyorders', 'woocommerce'])
      expect(
        Object.values(
          resolveAllPlanFeatureAccess({
            platformType,
            billingPlanId: 'starter',
            legacyPlanFeatures: [],
          }),
        ).every((access) => access.available),
      ).toBe(true);
  });

  it('refuses switching on a locked feature with a coded error', () => {
    expect(() =>
      assertPlanFeatureAvailable(shopify('lite'), 'reminder'),
    ).toThrow(ForbiddenException);
    try {
      assertPlanFeatureAvailable(shopify('basic'), 'shipping');
    } catch (error) {
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: PLAN_FEATURE_LOCKED_CODE,
        feature: 'shipping',
        requiredPlanId: 'pro',
      });
    }
    expect(() =>
      assertPlanFeatureAvailable(shopify('pro'), 'shipping'),
    ).not.toThrow();
  });
});

describe('Lite plan and allowances', () => {
  it('lists Lite between Starter and Basic at $3.99', () => {
    const plans = resolveBillingPlans({ currencyCode: 'USD', testMode: true });
    expect(plans.map((plan) => plan.id)).toEqual([
      'starter',
      'lite',
      'basic',
      'pro',
      'business',
    ]);
    const lite = plans.find((plan) => plan.id === 'lite')!;
    expect(lite.amount).toBe(3.99);
    expect(lite.includedVerifications).toBe(150);
    expect(lite.ownNumberIncludedVerifications).toBe(0);
  });

  it.each([
    ['EG', 150],
    ['TR', 150],
    ['IN', 150],
    ['CO', 150],
    ['MX', 150],
    ['DZ', 150],
    ['BR', 150],
    ['IQ', 150],
    ['US', 150],
    ['LY', 150],
    ['KW', 60],
    ['MA', 120],
    ['PK', 120],
    ['CL', 120],
    [null, 120],
  ])('gives Lite in %s %i messages', (country, limit) => {
    expect(
      resolvePeriodicPlanAllowances('lite', 'shopify', {
        allowanceCountryCode: country,
      }),
    ).toEqual({ includedLimit: limit, ownNumberIncludedLimit: 0 });
  });

  it.each([
    ['CO', 400],
    ['MX', 400],
    ['DZ', 400],
    ['BR', 400],
    ['IQ', 400],
    ['US', 400],
    ['LY', 400],
    ['KW', 150],
    ['CL', 300],
  ])('gives Basic in %s %i messages', (country, limit) => {
    expect(
      resolvePeriodicPlanAllowances('basic', 'shopify', {
        allowanceCountryCode: country,
      }).includedLimit,
    ).toBe(limit);
  });

  it('caps own-number messages on Pro and Scale at the hidden fair-use cap', () => {
    for (const planId of ['pro', 'business'] as const) {
      expect(
        resolvePeriodicPlanAllowances(planId, 'shopify').ownNumberIncludedLimit,
      ).toBe(OWN_NUMBER_FAIR_USE_CAP);
      expect(isOwnNumberUnlimited(planId)).toBe(true);
    }
    expect(OWN_NUMBER_FAIR_USE_CAP).toBe(30000);
    expect(
      resolvePeriodicPlanAllowances('basic', 'shopify').ownNumberIncludedLimit,
    ).toBe(2000);
    expect(isOwnNumberUnlimited('basic')).toBe(false);
    expect(isOwnNumberUnlimited('lite')).toBe(false);
  });
});
