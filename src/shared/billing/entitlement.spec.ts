import {
  getBillingManagement,
  resolveEntitlement,
  type EntitlementSource,
} from './entitlement';

const source: EntitlementSource = {
  id: 'integration-1',
  orgId: 'org-1',
  platformType: 'standalone',
  isActive: true,
  billingStatus: 'not_required',
  billingPlanId: 'starter',
  billingActivatedAt: '2026-05-01T00:00:00Z',
};
const now = new Date('2026-05-15T00:00:00Z');

describe('provider-neutral entitlement policy', () => {
  it.each([
    ['basic', 300, 1000],
    ['pro', 1000, 30000],
    ['business', 2500, 30000],
  ])(
    'uses the existing %s quota',
    (billingPlanId, includedLimit, ownNumberIncludedLimit) => {
      expect(
        resolveEntitlement(
          { ...source, billingPlanId: String(billingPlanId) },
          source,
          now,
        ),
      ).toMatchObject({
        allowed: true,
        reason: null,
        includedLimit,
        ownNumberIncludedLimit,
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
      });
    },
  );

  it.each(['basic', 'pro', 'business'])(
    'rolls the paid %s quota into a new 30-day period',
    (billingPlanId) => {
      expect(
        resolveEntitlement(
          { ...source, billingPlanId },
          source,
          new Date('2026-06-05T00:00:00Z'),
        ),
      ).toMatchObject({ periodStart: '2026-05-31', periodEnd: '2026-06-30' });
    },
  );

  it.each([
    '2026-05-01T00:00:00Z',
    '2026-06-01T00:00:00Z',
    '2026-07-05T00:00:00Z',
    '2027-06-05T00:00:00Z',
  ])(
    'keeps the starter allowance one-time instead of renewing it (at %s)',
    (at) => {
      expect(resolveEntitlement(source, source, new Date(at))).toMatchObject({
        allowed: true,
        planId: 'starter',
        includedLimit: 30,
        ownNumberIncludedLimit: 90,
        periodStart: '2026-05-01',
        periodEnd: null,
      });
    },
  );

  it.each(['shopify', 'standalone'])(
    'gives a %s starter source without an activation date a fixed one-time period',
    (platformType) => {
      for (const at of ['2026-05-15T00:00:00Z', '2026-09-18T00:00:00Z']) {
        expect(
          resolveEntitlement(
            {
              ...source,
              platformType,
              billingStatus: 'active',
              billingPlanId: platformType === 'shopify' ? null : 'starter',
              billingActivatedAt: null,
            },
            source,
            new Date(at),
          ),
        ).toMatchObject({ periodStart: '2000-01-01', periodEnd: null });
      }
    },
  );

  const legacyPlanFieldGaps = [
    { billingStatus: null },
    { billingStatus: 'active' },
    { billingStatus: 'pending' },
    { billingStatus: 'cancelled' },
    { billingStatus: 'frozen' },
    { billingStatus: 'expired' },
    { billingPlanId: null },
    { billingPlanId: 'unknown' },
    { billingActivatedAt: null },
    { billingActivatedAt: 'invalid' },
  ];

  it.each(legacyPlanFieldGaps)(
    'leaves prepaid credit eligibility independent of legacy plan fields %j',
    (overrides) => {
      expect(
        resolveEntitlement(
          { ...source, ...overrides },
          source,
          now,
          'prepaid_credit',
        ),
      ).toMatchObject({ allowed: true, reason: null });
    },
  );

  // With credit billing off a Standalone source is billed on the periodic plan
  // so the plan columns gate it.
  it.each(legacyPlanFieldGaps)(
    'does not infer periodic Standalone provisioning from %j',
    (overrides) => {
      expect(
        resolveEntitlement({ ...source, ...overrides }, source, now),
      ).toMatchObject({ allowed: false, reason: 'billing_not_active' });
    },
  );

  it('rejects missing, mismatched, and inactive sources', () => {
    expect(resolveEntitlement(undefined, source, now).reason).toBe(
      'missing_linked_integration',
    );
    expect(
      resolveEntitlement(source, { ...source, orgId: 'other' }, now).reason,
    ).toBe('source_identity_mismatch');
    expect(
      resolveEntitlement({ ...source, isActive: false }, source, now).reason,
    ).toBe('integration_inactive');
  });

  it.each(['active', 'not_required', ' ACTIVE '])(
    'preserves Shopify %s and legacy starter fallback',
    (billingStatus) => {
      expect(
        resolveEntitlement(
          {
            ...source,
            platformType: 'shopify',
            billingStatus,
            billingPlanId: null,
            billingActivatedAt: null,
          },
          source,
          now,
        ),
      ).toMatchObject({
        allowed: true,
        planId: 'starter',
        includedLimit: 40,
        ownNumberIncludedLimit: 100,
      });
    },
  );

  describe('Shopify allowances by store', () => {
    const shopify: EntitlementSource = {
      ...source,
      platformType: 'shopify',
      billingStatus: 'active',
      billingActivatedAt: '2026-12-10T00:00:00Z',
    };
    const at = new Date('2026-12-20T00:00:00Z');
    const limits = (overrides: Partial<EntitlementSource>, when = at) => {
      const { includedLimit, ownNumberIncludedLimit } = resolveEntitlement(
        { ...shopify, ...overrides },
        shopify,
        when,
      );
      return [includedLimit, ownNumberIncludedLimit];
    };

    it('gives a new Starter 40 + 100 and keeps 60 + 200 for one claimed before the change', () => {
      expect(limits({ billingPlanId: 'starter' })).toEqual([40, 100]);
      expect(
        limits({
          billingPlanId: 'starter',
          billingActivatedAt: '2026-11-25T00:00:00Z',
        }),
      ).toEqual([60, 200]);
    });

    it('keeps a grandfathered Starter one-time grant however much later it sends', () => {
      expect(
        limits(
          {
            billingPlanId: 'starter',
            billingActivatedAt: '2026-11-25T00:00:00Z',
          },
          new Date('2027-06-01T00:00:00Z'),
        ),
      ).toEqual([60, 200]);
    });

    it.each([
      ['EG', 400],
      ['TR', 400],
      ['IN', 400],
      ['MA', 300],
      ['SA', 300],
      ['FR', 300],
      ['PK', 300],
      ['AE', 300],
      [null, 300],
      ['', 300],
      ['XX1', 300],
    ])(
      'gives a new Basic in %p %i messages and 2,000 own-number',
      (country, akeed) => {
        expect(
          limits({ billingPlanId: 'basic', allowanceCountryCode: country }),
        ).toEqual([akeed, 2000]);
      },
    );

    it('uses the frozen country over the phone, then the phone over the shop country', () => {
      expect(
        limits({
          billingPlanId: 'basic',
          allowanceCountryCode: 'MA',
          merchantWhatsappPhone: '+201001234567',
          countryCode: 'EG',
        })[0],
      ).toBe(300);
      expect(
        limits({
          billingPlanId: 'basic',
          merchantWhatsappPhone: '+201001234567',
          countryCode: 'MA',
        })[0],
      ).toBe(400);
      expect(limits({ billingPlanId: 'basic', countryCode: 'TR' })[0]).toBe(
        400,
      );
    });

    it('keeps at least 300 for a Basic subscription from before the change, across monthly resets', () => {
      const old = {
        billingPlanId: 'basic',
        billingActivatedAt: '2026-11-20T00:00:00Z',
      };
      for (const when of ['2026-12-05', '2027-01-04', '2027-03-10'])
        expect(
          limits({ ...old, allowanceCountryCode: 'PK' }, new Date(when)),
        ).toEqual([300, 2000]);
      expect(limits({ ...old, allowanceCountryCode: 'EG' })).toEqual([
        400, 2000,
      ]);
      expect(limits({ ...old, allowanceCountryCode: 'MA' })).toEqual([
        300, 2000,
      ]);
    });

    // Pro and Scale moved to country allowances at PRO_SCALE_ALLOWANCE_EFFECTIVE_AT.
    const beforeProScaleChange = '2026-11-01T00:00:00Z';
    const afterProScaleChange = '2027-01-10T00:00:00Z';
    const afterChangeAt = new Date('2027-01-20T00:00:00Z');

    it.each([
      ['lite', 'EG', 150, 0],
      ['lite', 'MA', 120, 0],
      ['lite', 'KW', 60, 0],
      ['basic', 'EG', 400, 2000],
      ['basic', 'MA', 300, 2000],
      ['basic', 'KW', 150, 2000],
      ['pro', 'EG', 1500, 30000],
      ['pro', 'MA', 800, 30000],
      ['pro', 'KW', 400, 30000],
      ['pro', null, 800, 30000],
      ['business', 'EG', 4000, 30000],
      ['business', 'TR', 4000, 30000],
      ['business', 'IN', 4000, 30000],
      ['business', ' co ', 4000, 30000],
      ['business', 'DZ', 4000, 30000],
      ['business', 'BR', 3000, 30000],
      ['business', 'IQ', 3000, 30000],
      ['business', 'US', 3000, 30000],
      ['business', 'LY', 3000, 30000],
      ['business', 'MX', 3000, 30000],
      ['business', 'MA', 2000, 30000],
      ['business', 'KW', 1000, 30000],
      ['business', null, 2000, 30000],
    ])(
      'gives a new %s subscription in %p %i messages and %i own-number',
      (plan, country, akeed, own) => {
        expect(
          limits(
            {
              billingPlanId: plan,
              allowanceCountryCode: country,
              billingActivatedAt: afterProScaleChange,
            },
            afterChangeAt,
          ),
        ).toEqual([akeed, own]);
      },
    );

    it.each([
      ['pro', 'EG', 1500],
      ['pro', 'MA', 1000],
      ['pro', 'KW', 1000],
      ['pro', null, 1000],
      ['business', 'EG', 4000],
      ['business', 'MA', 2500],
      ['business', 'KW', 2500],
      ['business', null, 2500],
    ])(
      'never lowers a %s subscription from before the change in %p (%i), across monthly resets',
      (plan, country, akeed) => {
        for (const when of [
          '2026-11-20',
          '2026-12-20',
          '2027-01-20',
          '2027-06-01',
        ])
          expect(
            limits(
              {
                billingPlanId: plan,
                allowanceCountryCode: country,
                billingActivatedAt: beforeProScaleChange,
              },
              new Date(when),
            ),
          ).toEqual([akeed, 30000]);
      },
    );

    it('gives the latest allowance once a store activates again after the change', () => {
      // An upgrade, downgrade, resubscription or early renewal re-stamps the
      // activation, so the old floor no longer applies.
      for (const plan of ['pro', 'business'] as const)
        expect(
          limits(
            {
              billingPlanId: plan,
              allowanceCountryCode: 'MA',
              billingActivatedAt: afterProScaleChange,
            },
            afterChangeAt,
          )[0],
        ).toBe(plan === 'pro' ? 800 : 2000);
    });

    it('does not carry a Pro floor onto another plan with the same activation', () => {
      expect(
        limits({
          billingPlanId: 'basic',
          allowanceCountryCode: 'KW',
          billingActivatedAt: '2026-12-10T00:00:00Z',
        })[0],
      ).toBe(150);
    });

    it('keeps the legacy Pro and Scale allowances for non-Shopify sources', () => {
      for (const [plan, akeed] of [
        ['pro', 1000],
        ['business', 2500],
      ] as const)
        expect(
          limits({
            platformType: 'standalone',
            billingStatus: 'not_required',
            billingPlanId: plan,
            allowanceCountryCode: 'KW',
            billingActivatedAt: afterProScaleChange,
          }),
        ).toEqual([akeed, 30000]);
    });

    it('keeps the legacy allowances for non-Shopify sources', () => {
      expect(
        limits({
          platformType: 'standalone',
          billingStatus: 'not_required',
          billingPlanId: 'basic',
          allowanceCountryCode: 'EG',
        }),
      ).toEqual([300, 1000]);
    });
  });

  it('resolves both Basic pools for Shopify', () => {
    expect(
      resolveEntitlement(
        { ...source, platformType: 'shopify', billingPlanId: 'basic' },
        source,
        now,
      ),
    ).toMatchObject({
      allowed: true,
      includedLimit: 300,
      ownNumberIncludedLimit: 2000,
    });
  });

  it('keeps management capability distinct from entitlement access', () => {
    expect(getBillingManagement(source)).toEqual({
      mode: 'manual',
      canManageBilling: false,
    });
    expect(
      getBillingManagement({ ...source, platformType: 'shopify' }),
    ).toEqual({ mode: 'shopify', canManageBilling: true });
    expect(
      getBillingManagement({
        ...source,
        platformType: 'shopify',
        isActive: false,
      }).canManageBilling,
    ).toBe(false);
  });
});
