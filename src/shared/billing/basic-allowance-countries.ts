import { phoneRegion } from '../services/phone.service';

/**
 * The paid plans' Akeed-number allowance depends on the merchant's country,
 * because Meta charges each utility template by the recipient's calling code
 * and most merchants message customers in their own country. Groups follow
 * Meta's utility rate card: low-cost markets get more messages for the same
 * price, expensive ones fewer. A country not listed here gets the default.
 *
 * Only the Akeed-number pool varies. The own-number pool and the price stay
 * the same in every country, and Starter is the same everywhere.
 */
export type BasicAllowanceGroup = 'low' | 'default' | 'expensive';

/** The plans whose Akeed-number allowance is set per country group. */
export type CountryAllowancePlanId = 'lite' | 'basic' | 'pro' | 'business';

/**
 * Every country allowance, in one place. `business` is sold as Scale.
 * Stores that subscribed before a cut keep a floor; see `billing-plan.ts`.
 */
export const PLAN_ALLOWANCE_BY_GROUP: Readonly<
  Record<CountryAllowancePlanId, Readonly<Record<BasicAllowanceGroup, number>>>
> = {
  lite: { low: 150, default: 120, expensive: 60 },
  basic: { low: 400, default: 300, expensive: 150 },
  pro: { low: 1500, default: 800, expensive: 400 },
  business: { low: 3000, default: 2000, expensive: 1000 },
};

export const SCALE_EXTENDED_ALLOWANCE = {
  countries: ['EG', 'TR', 'IN', 'CO', 'DZ'],
  limit: 4000,
} as const;

const SCALE_EXTENDED_COUNTRIES: ReadonlySet<string> = new Set(
  SCALE_EXTENDED_ALLOWANCE.countries,
);

/**
 * The price of one Akeed-number message past a store's included allowance, in
 * USD micro-dollars (1 USD = 1,000,000), so amounts stay exact integers. One
 * rate per plan, the same in every country; `byCountry` lets a single country
 * be priced on its own later without changing callers. Starter has none.
 */
export interface OverageRate {
  defaultMicros: number;
  byCountry?: Readonly<Partial<Record<string, number>>>;
}

export const OVERAGE_RATE_BY_PLAN: Readonly<
  Record<CountryAllowancePlanId, OverageRate>
> = {
  lite: { defaultMicros: 40_000 },
  basic: { defaultMicros: 30_000 },
  pro: { defaultMicros: 25_000 },
  business: { defaultMicros: 20_000 },
};

/** The extra-message rate for `planId` in `country`; null without overage. */
export function resolveOverageRateMicros(
  planId: string | null | undefined,
  country: string | null | undefined,
): number | null {
  if (!isCountryAllowancePlan(planId)) return null;
  const rate = OVERAGE_RATE_BY_PLAN[planId];
  const code = normalizeAllowanceCountry(country);
  return (code && rate.byCountry?.[code]) || rate.defaultMicros;
}

const COUNTRY_ALLOWANCE_PLAN_IDS: ReadonlySet<string> = new Set(
  Object.keys(PLAN_ALLOWANCE_BY_GROUP),
);

export function isCountryAllowancePlan(
  planId: string | null | undefined,
): planId is CountryAllowancePlanId {
  return !!planId && COUNTRY_ALLOWANCE_PLAN_IDS.has(planId);
}

/** A plan's highest country allowance, shown publicly as "up to". */
export function countryPlanMaxAllowance(
  planId: CountryAllowancePlanId,
): number {
  return planId === 'business'
    ? SCALE_EXTENDED_ALLOWANCE.limit
    : Math.max(...Object.values(PLAN_ALLOWANCE_BY_GROUP[planId]));
}

export const BASIC_ALLOWANCE_BY_GROUP = PLAN_ALLOWANCE_BY_GROUP.basic;

/** The highest Basic allowance, shown publicly as "up to". */
export const BASIC_MAX_ALLOWANCE = countryPlanMaxAllowance('basic');

export const LITE_ALLOWANCE_BY_GROUP = PLAN_ALLOWANCE_BY_GROUP.lite;

/** The highest Lite allowance, shown publicly. */
export const LITE_MAX_ALLOWANCE = countryPlanMaxAllowance('lite');

/** ISO 3166-1 alpha-2 codes per group; every other country is `default`. */
export const BASIC_ALLOWANCE_COUNTRIES: Readonly<
  Record<Exclude<BasicAllowanceGroup, 'default'>, readonly string[]>
> = {
  // Utility rate at or below about $0.009 a message (Mexico is the highest).
  low: ['EG', 'TR', 'IN', 'CO', 'MX', 'DZ', 'BR', 'IQ', 'US', 'LY'],
  expensive: ['KW'],
};

const LOW_COST_COUNTRIES: ReadonlySet<string> = new Set(
  BASIC_ALLOWANCE_COUNTRIES.low,
);
const EXPENSIVE_COUNTRIES: ReadonlySet<string> = new Set(
  BASIC_ALLOWANCE_COUNTRIES.expensive,
);

export function normalizeAllowanceCountry(
  country: string | null | undefined,
): string | null {
  const code = country?.trim().toUpperCase();
  return code && /^[A-Z]{2}$/.test(code) ? code : null;
}

/**
 * The country a store's Basic allowance is based on. The stored value wins; it
 * is stamped once from the merchant's registered WhatsApp number and never
 * rewritten, so editing the number later does not change the allowance. Until
 * it is stamped, the number decides, then the Shopify shop country.
 */
export function resolveAllowanceCountry(source: {
  allowanceCountryCode?: string | null;
  merchantWhatsappPhone?: string | null;
  countryCode?: string | null;
}): string | null {
  return (
    normalizeAllowanceCountry(source.allowanceCountryCode) ??
    normalizeAllowanceCountry(phoneRegion(source.merchantWhatsappPhone)) ??
    normalizeAllowanceCountry(source.countryCode)
  );
}

export function resolveBasicAllowanceGroup(
  country: string | null | undefined,
): BasicAllowanceGroup {
  const code = normalizeAllowanceCountry(country);
  if (!code) return 'default';
  if (LOW_COST_COUNTRIES.has(code)) return 'low';
  if (EXPENSIVE_COUNTRIES.has(code)) return 'expensive';
  return 'default';
}

/** The allowance a new subscription to `planId` gets in `country`. */
export function resolveCountryPlanAllowance(
  planId: CountryAllowancePlanId,
  country: string | null | undefined,
): number {
  const code = normalizeAllowanceCountry(country);
  if (planId === 'business' && code && SCALE_EXTENDED_COUNTRIES.has(code))
    return SCALE_EXTENDED_ALLOWANCE.limit;
  return PLAN_ALLOWANCE_BY_GROUP[planId][resolveBasicAllowanceGroup(country)];
}

export function resolveBasicAllowance(
  country: string | null | undefined,
): number {
  return resolveCountryPlanAllowance('basic', country);
}

export function resolveLiteAllowance(
  country: string | null | undefined,
): number {
  return resolveCountryPlanAllowance('lite', country);
}
