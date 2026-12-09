import {
  OVERAGE_RATE_BY_PLAN,
  resolveOverageRateMicros,
} from './basic-allowance-countries';
import { resolvePeriodicPlanAllowances } from './billing-plan';
import {
  OVERAGE_CAP_BY_PLAN,
  decideOverageCharge,
  effectiveOverageCapMicros,
  overageStoreState,
  extraMessageAlertLevels,
  formatUsdRate,
  formatMicrosAsUsd,
  overageReportKey,
  overageReversalKey,
  validateOverageCap,
} from './overage.policy';

const ready = {
  available: true,
  authorized: true,
  subscriptionActive: true,
  consentedRateMicros: 40_000,
  periodOverageMicros: 0,
};

describe('extra-message rates', () => {
  it.each([
    ['lite', 40_000],
    ['basic', 30_000],
    ['pro', 25_000],
    ['business', 20_000],
  ])('prices %s the same in every country group', (planId, micros) => {
    // Egypt is low-cost, Morocco default, Kuwait expensive.
    for (const country of ['EG', 'MA', 'KW', null])
      expect(resolveOverageRateMicros(planId, country)).toBe(micros);
  });

  it('gives Starter, unknown plans and no plan no rate', () => {
    for (const planId of ['starter', 'gold', null])
      expect(resolveOverageRateMicros(planId, 'EG')).toBeNull();
  });

  it('keeps every rate an exact integer number of micro-dollars', () => {
    for (const rate of Object.values(OVERAGE_RATE_BY_PLAN))
      expect(Number.isSafeInteger(rate.defaultMicros)).toBe(true);
  });
});

describe('extra-message caps', () => {
  it('defaults to the approved caps and allows up to 4x', () => {
    expect(OVERAGE_CAP_BY_PLAN).toEqual({
      lite: { defaultMicros: 5_000_000, maxMicros: 20_000_000 },
      basic: { defaultMicros: 10_000_000, maxMicros: 40_000_000 },
      pro: { defaultMicros: 25_000_000, maxMicros: 100_000_000 },
      business: { defaultMicros: 50_000_000, maxMicros: 200_000_000 },
    });
  });

  it.each([
    ['pro', 25_000_000, null],
    ['pro', 100_000_000, null],
    ['pro', 100_010_000, 'above_max'],
    ['pro', 990_000, 'below_minimum'],
    ['lite', 1_000_000, null],
    ['pro', 25_005_000, 'not_whole_cents'],
    ['starter', 5_000_000, 'plan_without_overage'],
  ])('validates %s cap %i as %s', (planId, cap, expected) => {
    expect(validateOverageCap(planId, 'MA', cap)).toBe(expected);
  });

  it('lowers a cap above the new plan maximum after a downgrade', () => {
    expect(effectiveOverageCapMicros('lite', 100_000_000)).toBe(20_000_000);
    expect(effectiveOverageCapMicros('pro', 10_000_000)).toBe(10_000_000);
    expect(effectiveOverageCapMicros('starter', 10_000_000)).toBe(0);
  });
});

describe('decideOverageCharge', () => {
  it('bills the plan rate while the cap has room', () => {
    expect(
      decideOverageCharge({
        ...ready,
        planId: 'pro',
        country: 'KW',
        capMicros: 25_000_000,
      }),
    ).toEqual({ allowed: true, rateMicros: 25_000 });
  });

  it('allows the message that lands exactly on the cap, not the next', () => {
    const at = { ...ready, planId: 'pro', country: 'MA', capMicros: 50_000 };
    expect(decideOverageCharge({ ...at, periodOverageMicros: 25_000 })).toEqual(
      { allowed: true, rateMicros: 25_000 },
    );
    expect(decideOverageCharge({ ...at, periodOverageMicros: 50_000 })).toEqual(
      { allowed: false, reason: 'cap_reached' },
    );
  });

  it.each([
    [{ planId: 'starter' }, 'plan_without_overage'],
    [{ authorized: false }, 'not_authorized'],
    [{ capMicros: null }, 'not_authorized'],
    [{ subscriptionActive: false }, 'subscription_inactive'],
  ])('refuses %o with %s', (override, reason) => {
    expect(
      decideOverageCharge({
        ...ready,
        planId: 'basic',
        country: 'EG',
        capMicros: 10_000_000,
        ...override,
      }),
    ).toEqual({ allowed: false, reason });
  });

  it('pauses after a downgrade raises the rate above the agreed one', () => {
    const pro = { ...ready, country: 'EG', capMicros: 10_000_000 };
    expect(
      decideOverageCharge({
        ...pro,
        planId: 'lite',
        consentedRateMicros: 25_000,
      }),
    ).toEqual({ allowed: false, reason: 'rate_not_consented' });
    expect(
      decideOverageCharge({
        ...pro,
        planId: 'business',
        consentedRateMicros: 25_000,
      }),
    ).toEqual({ allowed: true, rateMicros: 20_000 });
    expect(
      decideOverageCharge({ ...pro, planId: 'pro', consentedRateMicros: null }),
    ).toEqual({ allowed: false, reason: 'rate_not_consented' });
  });

  it('applies a downgraded plan maximum to an older, higher cap', () => {
    expect(
      decideOverageCharge({
        ...ready,
        planId: 'lite',
        country: 'EG',
        capMicros: 100_000_000,
        periodOverageMicros: 20_000_000,
      }),
    ).toEqual({ allowed: false, reason: 'cap_reached' });
  });
});

describe('Shopify report keys and amounts', () => {
  const id = '9b2f3d1e-4c5a-4b6d-8e7f-0a1b2c3d4e5f';

  it('fits the 64-character App Events limit and differs for a reversal', () => {
    expect(overageReportKey(id).length).toBeLessThanOrEqual(64);
    expect(overageReversalKey(id).length).toBeLessThanOrEqual(64);
    expect(overageReportKey(id)).not.toBe(overageReversalKey(id));
  });

  it('adds up Pro half-cents exactly and rounds only for display', () => {
    const three = 3 * 25_000;
    expect(three).toBe(75_000);
    expect(formatMicrosAsUsd(three)).toBe('0.08');
    expect(formatMicrosAsUsd(1000 * 25_000)).toBe('25.00');
    expect(formatMicrosAsUsd(0)).toBe('0.00');
  });
});

describe('Phase 1 allowances are untouched by overage', () => {
  it('keeps a Moroccan Pro store activated before the cut at 1,000', () => {
    expect(
      resolvePeriodicPlanAllowances('pro', 'shopify', {
        allowanceCountryCode: 'MA',
        billingActivatedAt: '2026-12-01T00:00:00Z',
      }).includedLimit,
    ).toBe(1000);
    expect(
      resolvePeriodicPlanAllowances('pro', 'shopify', {
        allowanceCountryCode: 'MA',
        billingActivatedAt: '2026-12-10T00:00:00Z',
      }).includedLimit,
    ).toBe(800);
  });
});

describe('overageStoreState', () => {
  const store = {
    platformType: 'shopify',
    isActive: true,
    billingStatus: 'active',
    paidThroughAt: null,
    shopifyHostedBilling: true,
    shopifyHostedUsageMetered: true,
    shopifyHostedTrialEndsAt: null,
  };
  const on = {
    status: 'on' as const,
    capMicros: 25_000_000,
    consentedRateMicros: 25_000,
  };

  it('authorizes an active App Pricing store with the meter and the switch on', () => {
    expect(overageStoreState(store, on)).toEqual({
      authorized: true,
      subscriptionActive: true,
      capMicros: 25_000_000,
      consentedRateMicros: 25_000,
    });
  });

  it.each([
    [
      'paid-through',
      { billingStatus: 'paid_through', paidThroughAt: '2026-12-20T00:00:00Z' },
    ],
    ['frozen', { billingStatus: 'frozen' }],
    ['cancelled', { billingStatus: 'cancelled' }],
    ['pending', { billingStatus: 'pending' }],
    ['legacy Billing API', { shopifyHostedBilling: false }],
    ['standalone', { platformType: 'standalone' }],
    ['uninstalled', { isActive: false }],
    [
      'in its Shopify free trial',
      { shopifyHostedTrialEndsAt: '2999-01-01T00:00:00Z' },
    ],
  ])('treats a %s store as inactive', (_name, override) => {
    expect(
      overageStoreState({ ...store, ...override }, on).subscriptionActive,
    ).toBe(false);
  });

  it('allows extra messages once the trial has ended', () => {
    expect(
      overageStoreState(
        { ...store, shopifyHostedTrialEndsAt: '2026-12-01T00:00:00Z' },
        on,
        new Date('2026-12-09T00:00:00Z'),
      ).subscriptionActive,
    ).toBe(true);
  });

  it('needs the meter on the subscription and the merchant switch', () => {
    expect(
      overageStoreState({ ...store, shopifyHostedUsageMetered: false }, on),
    ).toMatchObject({ authorized: false, capMicros: null });
    expect(overageStoreState(store, { ...on, status: 'off' })).toMatchObject({
      authorized: false,
    });
    expect(overageStoreState(store, null)).toMatchObject({ authorized: false });
  });

  it('refuses everything while the rollout switch excludes the store', () => {
    expect(
      decideOverageCharge({
        ...ready,
        available: false,
        planId: 'pro',
        country: 'EG',
        capMicros: 25_000_000,
      }),
    ).toEqual({ allowed: false, reason: 'unavailable' });
  });
});

describe('formatUsdRate', () => {
  it.each([
    [25_000, '0.025'],
    [40_000, '0.04'],
    [20_000, '0.02'],
    [30_000, '0.03'],
  ])('shows %i micros as %s', (micros, text) => {
    expect(formatUsdRate(micros)).toBe(text);
  });
});

describe('extraMessageAlertLevels', () => {
  const on = {
    offered: true,
    subscriptionActive: true,
    metered: true,
    enabled: true,
    rateMicros: 25_000,
    consentedRateMicros: 25_000,
    capMicros: 1_000_000,
    allowanceUsedUp: true,
    periodCount: 0,
    periodMicros: 0,
  };

  it('stays quiet before the first extra message, but speaks for the plan limit', () => {
    expect(extraMessageAlertLevels(on)).toEqual({
      replacesPlanLimit: true,
      levels: [],
      pause: null,
    });
  });

  it.each([
    [1, 25_000, ['started']],
    [36, 900_000, ['started', 'cap_near']],
    [39, 975_000, ['started', 'cap_near']],
    [40, 1_000_000, ['started', 'cap_near', 'cap_reached']],
  ])('after %i extra messages reaches %j', (count, micros, levels) => {
    expect(
      extraMessageAlertLevels({
        ...on,
        periodCount: count,
        periodMicros: micros,
      }).levels,
    ).toEqual(levels);
  });

  it('invites a store that has not switched on, only once its allowance is used', () => {
    const off = { ...on, enabled: false, capMicros: null };
    expect(extraMessageAlertLevels(off)).toEqual({
      replacesPlanLimit: true,
      levels: ['not_authorized'],
      pause: 'off',
    });
    expect(
      extraMessageAlertLevels({ ...off, allowanceUsedUp: false }).levels,
    ).toEqual([]);
  });

  it('asks again when the rate rose above the agreed one', () => {
    expect(
      extraMessageAlertLevels({ ...on, rateMicros: 40_000 }),
    ).toMatchObject({ levels: ['not_authorized'], pause: 'rate_raised' });
  });

  it.each([
    ['not offered', { offered: false }],
    ['in a trial or inactive', { subscriptionActive: false }],
    ['without the Shopify meter', { metered: false }],
  ])('leaves the plan alerts alone when %s', (_name, override) => {
    expect(extraMessageAlertLevels({ ...on, ...override })).toEqual({
      replacesPlanLimit: false,
      levels: [],
      pause: null,
    });
  });
});
