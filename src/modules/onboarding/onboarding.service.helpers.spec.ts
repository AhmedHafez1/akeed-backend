import {
  resolveIncludedVerificationsLimit,
  resolveBillingPlan,
  resolveBillingPlans,
  isOnboardingBillingPlanId,
  DEFAULT_BILLING_PLAN_ID,
  buildBillingReturnUrl,
  buildPostBillingRedirectUrl,
} from './onboarding.service.helpers';

describe('onboarding.service.helpers', () => {
  describe('isOnboardingBillingPlanId', () => {
    it.each(['starter', 'basic', 'pro', 'business'])(
      'returns true for valid plan id: %s',
      (planId) => {
        expect(isOnboardingBillingPlanId(planId)).toBe(true);
      },
    );

    it.each(['free', 'premium', 'enterprise', '', 'BASIC', 'Pro'])(
      'returns false for invalid plan id: %s',
      (planId) => {
        expect(isOnboardingBillingPlanId(planId)).toBe(false);
      },
    );
  });

  describe('DEFAULT_BILLING_PLAN_ID', () => {
    it('defaults to starter', () => {
      expect(DEFAULT_BILLING_PLAN_ID).toBe('starter');
    });
  });

  describe('resolveIncludedVerificationsLimit', () => {
    it('returns 40 for starter', () => {
      expect(resolveIncludedVerificationsLimit('starter')).toBe(40);
    });

    it('returns the highest country allowance, 400, for basic', () => {
      expect(resolveIncludedVerificationsLimit('basic')).toBe(400);
    });

    it("returns Pro's highest country allowance", () => {
      expect(resolveIncludedVerificationsLimit('pro')).toBe(1500);
    });

    it("returns Scale's highest country allowance", () => {
      expect(resolveIncludedVerificationsLimit('business')).toBe(4000);
    });
  });

  describe('resolveBillingPlan', () => {
    const defaultParams = { currencyCode: 'USD', testMode: false };

    it('resolves starter plan correctly', () => {
      const plan = resolveBillingPlan({
        planId: 'starter',
        ...defaultParams,
      });
      expect(plan).toEqual({
        id: 'starter',
        name: 'Akeed Starter',
        amount: 0,
        currencyCode: 'USD',
        testMode: false,
        includedVerifications: 40,
        ownNumberIncludedVerifications: 100,
      });
    });

    it('resolves basic plan without usage billing', () => {
      const plan = resolveBillingPlan({
        planId: 'basic',
        ...defaultParams,
      });
      expect(plan.id).toBe('basic');
      expect(plan.name).toBe('Akeed Basic');
      expect(plan.amount).toBe(9.99);
      expect(plan.includedVerifications).toBe(400);
    });

    it('resolves pro plan without usage billing', () => {
      const plan = resolveBillingPlan({
        planId: 'pro',
        ...defaultParams,
      });
      expect(plan.id).toBe('pro');
      expect(plan.name).toBe('Akeed Pro');
      expect(plan.amount).toBe(22.99);
      expect(plan.includedVerifications).toBe(1500);
    });

    it('resolves business plan as public Scale plan without usage billing', () => {
      const plan = resolveBillingPlan({
        planId: 'business',
        ...defaultParams,
      });
      expect(plan.id).toBe('business');
      expect(plan.name).toBe('Akeed Scale');
      expect(plan.amount).toBe(49.99);
      expect(plan.includedVerifications).toBe(4000);
    });

    it('passes testMode through', () => {
      const plan = resolveBillingPlan({
        planId: 'basic',
        currencyCode: 'USD',
        testMode: true,
      });
      expect(plan.testMode).toBe(true);
    });

    it('passes currencyCode through', () => {
      const plan = resolveBillingPlan({
        planId: 'pro',
        currencyCode: 'SAR',
        testMode: false,
      });
      expect(plan.currencyCode).toBe('SAR');
    });
  });

  describe('resolveBillingPlans', () => {
    it('returns all five plans in order', () => {
      const plans = resolveBillingPlans({
        currencyCode: 'USD',
        testMode: false,
      });
      expect(plans).toHaveLength(5);
      expect(plans.map((p) => p.id)).toEqual([
        'starter',
        'lite',
        'basic',
        'pro',
        'business',
      ]);
    });

    it('each plan has valid structure', () => {
      const plans = resolveBillingPlans({
        currencyCode: 'USD',
        testMode: false,
      });
      for (const plan of plans) {
        expect(plan.amount).toBeGreaterThanOrEqual(0);
        expect(plan.includedVerifications).toBeGreaterThan(0);
        expect(plan.currencyCode).toBe('USD');
      }
    });
  });

  describe('buildBillingReturnUrl', () => {
    it('builds correct return URL with shop', () => {
      const url = buildBillingReturnUrl(
        'https://api.akeed.co',
        'test.myshopify.com',
      );
      expect(url).toBe(
        'https://api.akeed.co/api/onboarding/billing/callback?shop=test.myshopify.com',
      );
    });

    it('includes host parameter when provided', () => {
      const url = buildBillingReturnUrl(
        'https://api.akeed.co',
        'test.myshopify.com',
        'abc123',
      );
      expect(url).toContain('shop=test.myshopify.com');
      expect(url).toContain('host=abc123');
    });
  });

  describe('buildPostBillingRedirectUrl', () => {
    it('builds URL with shop param', () => {
      const url = buildPostBillingRedirectUrl('https://app.akeed.co', {
        shop: 'test.myshopify.com',
      });
      expect(url).toContain('shop=test.myshopify.com');
    });

    it('includes host when provided', () => {
      const url = buildPostBillingRedirectUrl('https://app.akeed.co', {
        shop: 'test.myshopify.com',
        host: 'abc123',
      });
      expect(url).toContain('shop=test.myshopify.com');
      expect(url).toContain('host=abc123');
    });
  });
});
