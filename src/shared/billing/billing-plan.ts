import {
  countryPlanMaxAllowance,
  isCountryAllowancePlan,
  resolveCountryPlanAllowance,
  type CountryAllowancePlanId,
} from './basic-allowance-countries';
import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';

export const BILLING_PLAN_IDS = [
  'starter',
  'lite',
  'basic',
  'pro',
  'business',
] as const;
export type BillingPlanId = (typeof BILLING_PLAN_IDS)[number];

interface BillingPlanTemplate {
  name: string;
  amount: number;
  includedVerifications: number;
  /** The plan's own-number pool, set per plan rather than as a multiple. */
  ownNumberIncludedVerifications: number;
}

export interface BillingPlanConfig {
  id: BillingPlanId;
  name: string;
  amount: number;
  currencyCode: string;
  testMode: boolean;
  includedVerifications: number;
  ownNumberIncludedVerifications: number;
}

/**
 * Pro and Scale show messages from the merchant's own number as unlimited.
 * Meta bills those messages to the merchant, so this cap only guards against
 * abuse or a sending loop; it is never shown. Past it, sends draw from the
 * Akeed pool like any own-number send whose pool is empty.
 */
export const OWN_NUMBER_FAIR_USE_CAP = 30000;

const BILLING_PLAN_TEMPLATES: Record<BillingPlanId, BillingPlanTemplate> = {
  starter: {
    name: 'Akeed Starter',
    amount: 0,
    includedVerifications: 40,
    ownNumberIncludedVerifications: 100,
  },
  lite: {
    name: 'Akeed Lite',
    amount: 3.99,
    // The highest country allowance; a store's own is resolved per country.
    includedVerifications: countryPlanMaxAllowance('lite'),
    // Lite has no own number.
    ownNumberIncludedVerifications: 0,
  },
  basic: {
    name: 'Akeed Basic',
    amount: 9.99,
    // The highest country allowance; a store's own is resolved per country.
    includedVerifications: countryPlanMaxAllowance('basic'),
    ownNumberIncludedVerifications: 2000,
  },
  pro: {
    name: 'Akeed Pro',
    amount: 22.99,
    // The highest country allowance; a store's own is resolved per country.
    includedVerifications: countryPlanMaxAllowance('pro'),
    ownNumberIncludedVerifications: OWN_NUMBER_FAIR_USE_CAP,
  },
  business: {
    name: 'Akeed Scale',
    amount: 49.99,
    // The highest country allowance; a store's own is resolved per country.
    includedVerifications: countryPlanMaxAllowance('business'),
    ownNumberIncludedVerifications: OWN_NUMBER_FAIR_USE_CAP,
  },
};

const LEGACY_PERIODIC_ALLOWANCES: Partial<
  Record<
    BillingPlanId,
    {
      includedLimit: number;
      ownNumberIncludedLimit: number;
    }
  >
> = {
  starter: { includedLimit: 30, ownNumberIncludedLimit: 90 },
  basic: { includedLimit: 300, ownNumberIncludedLimit: 1000 },
  // Country allowances apply to Shopify only; other sources keep these.
  pro: { includedLimit: 1000, ownNumberIncludedLimit: OWN_NUMBER_FAIR_USE_CAP },
  business: {
    includedLimit: 2500,
    ownNumberIncludedLimit: OWN_NUMBER_FAIR_USE_CAP,
  },
};

/**
 * Whether a plan is charged through a Shopify subscription (amount > 0). Reads
 * the plan templates, so it also works where `BillingConfigService` is not
 * available (the uninstall path in the repository).
 */
export function isPaidBillingPlan(planId: string | null | undefined): boolean {
  if (!planId || !isBillingPlanId(planId)) return false;
  return BILLING_PLAN_TEMPLATES[planId].amount > 0;
}

export const DEFAULT_BILLING_PLAN_ID: BillingPlanId = 'starter';

/**
 * Entitlement grant for a Standalone source.
 *
 * Standalone tenants settle no external billing, but `resolveEntitlement` still
 * demands a status, a valid plan and an activation anchor before it hands out a
 * limit — there is no default-plan fallback for them the way there is for
 * Shopify. Provisioning and the admin pilot grant must agree on these exact
 * values, so they live here rather than being restated at each write site.
 */
export const STANDALONE_BILLING_STATUS = 'not_required';
export const STANDALONE_DEFAULT_PLAN_ID: BillingPlanId = 'starter';

/**
 * Plans whose included verifications are a one-time allowance rather than a
 * 30-day rolling quota. Their usage lives in a single period that never rolls
 * over, so consuming the allowance is permanent until the store upgrades.
 */
export const ONE_TIME_BILLING_PLAN_IDS: readonly BillingPlanId[] = ['starter'];

/** Whether a plan shows own-number messages as unlimited (Pro and Scale). */
export function isOwnNumberUnlimited(planId: BillingPlanId | null): boolean {
  return (
    planId !== null &&
    BILLING_PLAN_TEMPLATES[planId].ownNumberIncludedVerifications >=
      OWN_NUMBER_FAIR_USE_CAP
  );
}

/**
 * A connected own number adds a separate pool of messages, set per plan
 * (Basic: 2,000 own number in every country; Lite: none). The pool shares the plan's
 * period, so Starter's one-time 40 come with a one-time 100. No plan, no pool.
 */
export function resolveOwnNumberIncludedVerifications(
  planId: BillingPlanId | null,
): number {
  return planId
    ? BILLING_PLAN_TEMPLATES[planId].ownNumberIncludedVerifications
    : 0;
}

export function isOneTimeBillingPlan(planId: BillingPlanId | null): boolean {
  return planId !== null && ONE_TIME_BILLING_PLAN_IDS.includes(planId);
}

export function isBillingPlanId(value: string): value is BillingPlanId {
  return BILLING_PLAN_IDS.includes(value as BillingPlanId);
}

export function resolveIncludedVerificationsLimit(
  planId: BillingPlanId,
): number {
  const planTemplate = BILLING_PLAN_TEMPLATES[planId];
  if (!planTemplate) {
    throw new BadRequestException(`Unsupported billing plan: ${planId}`);
  }

  return planTemplate.includedVerifications;
}

/**
 * Shopify stores whose plan was activated before this moment keep the
 * allowances they were given: Starter keeps 60 + 200 for its one-time period,
 * and Basic never drops below 300 while that subscription lasts. Both are read
 * from `billingActivatedAt`, which does not move when a 30-day period rolls
 * over, so the grant survives every monthly reset.
 */
export const ALLOWANCE_CHANGE_EFFECTIVE_AT = '2026-12-02T07:30:00.000Z';

export const GRANDFATHERED_STARTER_ALLOWANCE = {
  includedLimit: 60,
  ownNumberIncludedLimit: 200,
};
export const GRANDFATHERED_BASIC_MIN_ALLOWANCE = 300;

/**
 * Pro and Scale moved from one allowance everywhere (1,000 and 2,500) to the
 * country table. A Pro or Scale subscription activated before this moment
 * never drops below its old allowance; a low-cost country still rises.
 *
 * Set it to the production release time or later, never earlier: a store
 * that subscribed between this moment and the release would otherwise lose
 * messages mid-subscription. A later value only protects a few more stores.
 * A trial-anchored `billingActivatedAt` can sit up to 30 days ahead, so check
 * the preview (`scripts/preview-pro-scale-allowances.sql`) before choosing it.
 */
export const PRO_SCALE_ALLOWANCE_EFFECTIVE_AT = '2026-12-15T00:00:00.000Z';
export const GRANDFATHERED_PRO_MIN_ALLOWANCE = 1000;
export const GRANDFATHERED_SCALE_MIN_ALLOWANCE = 2500;

/** Shopify plans whose allowance is read from the country table. */
export const COUNTRY_PRICED_PLAN_IDS: readonly CountryAllowancePlanId[] = [
  'lite',
  'basic',
  'pro',
  'business',
];

/** Whether a Shopify store's allowance on this plan depends on its country. */
export function isCountryPricedPlan(
  planId: string | null | undefined,
): planId is CountryAllowancePlanId {
  return (
    isCountryAllowancePlan(planId) && COUNTRY_PRICED_PLAN_IDS.includes(planId)
  );
}

/**
 * A store keeps at least `min` while it holds the subscription it activated
 * before `activatedBefore`. The floor only ever raises the country allowance.
 */
export interface AllowanceFloor {
  planId: CountryAllowancePlanId;
  activatedBefore: string;
  min: number;
}

export const ALLOWANCE_FLOORS: readonly AllowanceFloor[] = [
  {
    planId: 'basic',
    activatedBefore: ALLOWANCE_CHANGE_EFFECTIVE_AT,
    min: GRANDFATHERED_BASIC_MIN_ALLOWANCE,
  },
  {
    planId: 'pro',
    activatedBefore: PRO_SCALE_ALLOWANCE_EFFECTIVE_AT,
    min: GRANDFATHERED_PRO_MIN_ALLOWANCE,
  },
  {
    planId: 'business',
    activatedBefore: PRO_SCALE_ALLOWANCE_EFFECTIVE_AT,
    min: GRANDFATHERED_SCALE_MIN_ALLOWANCE,
  },
];

function activatedBefore(
  billingActivatedAt: string | Date | null | undefined,
  cutoff: string,
): boolean {
  if (!billingActivatedAt) return false;
  const activated = new Date(billingActivatedAt).getTime();
  return Number.isFinite(activated) && activated < new Date(cutoff).getTime();
}

/** The grandfathered minimum for this plan and activation; 0 when none. */
export function resolveAllowanceFloor(
  planId: CountryAllowancePlanId,
  billingActivatedAt: string | Date | null | undefined,
): number {
  return ALLOWANCE_FLOORS.reduce(
    (floor, rule) =>
      rule.planId === planId &&
      activatedBefore(billingActivatedAt, rule.activatedBefore)
        ? Math.max(floor, rule.min)
        : floor,
    0,
  );
}

/** What a store's own allowance depends on, besides its plan. */
export interface PlanAllowanceTerms {
  /** ISO-2 country the Basic allowance is based on; null means default. */
  allowanceCountryCode?: string | null;
  billingActivatedAt?: string | Date | null;
}

export function isActivatedBeforeAllowanceChange(
  billingActivatedAt: string | Date | null | undefined,
): boolean {
  return activatedBefore(billingActivatedAt, ALLOWANCE_CHANGE_EFFECTIVE_AT);
}

/** Non-Shopify sources keep their legacy allowances when billed periodically. */
export function resolvePeriodicPlanAllowances(
  planId: BillingPlanId | null,
  billing: 'shopify' | 'legacy',
  terms: PlanAllowanceTerms = {},
): { includedLimit: number; ownNumberIncludedLimit: number } {
  const legacyAllowance =
    billing === 'legacy' && planId
      ? LEGACY_PERIODIC_ALLOWANCES[planId]
      : undefined;
  if (legacyAllowance) return legacyAllowance;
  const grandfathered = isActivatedBeforeAllowanceChange(
    terms.billingActivatedAt,
  );
  if (billing === 'shopify' && planId === 'starter' && grandfathered)
    return GRANDFATHERED_STARTER_ALLOWANCE;
  const ownNumberIncludedLimit = resolveOwnNumberIncludedVerifications(planId);
  if (billing === 'shopify' && isCountryPricedPlan(planId)) {
    return {
      includedLimit: Math.max(
        resolveCountryPlanAllowance(planId, terms.allowanceCountryCode),
        resolveAllowanceFloor(planId, terms.billingActivatedAt),
      ),
      ownNumberIncludedLimit,
    };
  }
  return {
    includedLimit: planId ? resolveIncludedVerificationsLimit(planId) : 0,
    ownNumberIncludedLimit,
  };
}

export function resolveBillingPlan(params: {
  planId: BillingPlanId;
  currencyCode: string;
  testMode: boolean;
}): BillingPlanConfig {
  const planTemplate = BILLING_PLAN_TEMPLATES[params.planId];
  if (!planTemplate) {
    throw new BadRequestException(`Unsupported billing plan: ${params.planId}`);
  }

  const billingPlan: BillingPlanConfig = {
    id: params.planId,
    name: planTemplate.name,
    amount: planTemplate.amount,
    currencyCode: params.currencyCode,
    testMode: params.testMode,
    includedVerifications: planTemplate.includedVerifications,
    ownNumberIncludedVerifications: planTemplate.ownNumberIncludedVerifications,
  };

  validateBillingPlan(billingPlan);
  return billingPlan;
}

export function resolveBillingPlans(params: {
  currencyCode: string;
  testMode: boolean;
}): BillingPlanConfig[] {
  return BILLING_PLAN_IDS.map((planId) =>
    resolveBillingPlan({
      planId,
      currencyCode: params.currencyCode,
      testMode: params.testMode,
    }),
  );
}

function validateBillingPlan(plan: BillingPlanConfig): void {
  if (!Number.isFinite(plan.amount) || plan.amount < 0) {
    throw new InternalServerErrorException(
      `Invalid billing amount for plan: ${plan.id}`,
    );
  }

  if (plan.includedVerifications <= 0) {
    throw new InternalServerErrorException(
      `Invalid included verification limit for plan: ${plan.id}`,
    );
  }

  // Lite has no own number, so its pool may be 0.
  if (plan.ownNumberIncludedVerifications < 0) {
    throw new InternalServerErrorException(
      `Invalid own-number limit for plan: ${plan.id}`,
    );
  }
}
