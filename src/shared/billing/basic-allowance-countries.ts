import { phoneRegion } from '../services/phone.service';

/**
 * Basic's Akeed-number allowance depends on the merchant's country, because
 * Meta charges each utility template by the recipient's calling code and most
 * merchants message customers in their own country. Groups follow Meta's
 * utility rate card: low-cost markets get more messages for the same price,
 * expensive ones fewer. A country not listed here gets the default.
 *
 * No country is in the expensive group today: Pakistan and the UAE cost less
 * than Morocco, which stays in the default, so they get the default too.
 *
 * Only the Akeed-number pool varies. The own-number pool, the price and every
 * other plan stay the same in every country.
 */
export type BasicAllowanceGroup = 'low' | 'default' | 'expensive';

export const BASIC_ALLOWANCE_BY_GROUP: Readonly<
  Record<BasicAllowanceGroup, number>
> = {
  low: 400,
  default: 300,
  expensive: 150,
};

/** The highest Basic allowance, shown publicly as "up to". */
export const BASIC_MAX_ALLOWANCE = Math.max(
  ...Object.values(BASIC_ALLOWANCE_BY_GROUP),
);

/**
 * Lite uses the same country groups. It has no expensive tier: a country in
 * that group gets the default.
 */
export const LITE_ALLOWANCE_BY_GROUP: Readonly<
  Record<BasicAllowanceGroup, number>
> = {
  low: 150,
  default: 100,
  expensive: 100,
};

/** The highest Lite allowance, shown publicly. */
export const LITE_MAX_ALLOWANCE = Math.max(
  ...Object.values(LITE_ALLOWANCE_BY_GROUP),
);

/** ISO 3166-1 alpha-2 codes per group; every other country is `default`. */
export const BASIC_ALLOWANCE_COUNTRIES: Readonly<
  Record<Exclude<BasicAllowanceGroup, 'default'>, readonly string[]>
> = {
  // Utility rate at or below about $0.009 a message (Mexico is the highest).
  low: ['EG', 'TR', 'IN', 'CO', 'MX'],
  // Kept for markets that cost more than the default can carry; none yet.
  expensive: [],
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

export function resolveBasicAllowance(
  country: string | null | undefined,
): number {
  return BASIC_ALLOWANCE_BY_GROUP[resolveBasicAllowanceGroup(country)];
}

export function resolveLiteAllowance(
  country: string | null | undefined,
): number {
  return LITE_ALLOWANCE_BY_GROUP[resolveBasicAllowanceGroup(country)];
}
