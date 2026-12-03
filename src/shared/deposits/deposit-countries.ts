import { resolveAllowanceCountry } from '../billing/basic-allowance-countries';

/**
 * Where COD deposit requests are offered. Adding a country is one entry here:
 * its currency and the hosts an online payment link may point at.
 */
export interface DepositCountry {
  /** ISO 4217 code; an order in any other currency is never asked. */
  currency: string;
  /** Hosts an InstaPay link may use (exact match, https only). */
  instapayHosts: readonly string[];
}

export const DEPOSIT_COUNTRIES: Readonly<Record<string, DepositCountry>> = {
  EG: { currency: 'EGP', instapayHosts: ['ipn.eg'] },
};

/** The store platforms that have a deposit flow. */
export const DEPOSIT_PLATFORMS: readonly string[] = ['shopify'];

export interface DepositStoreFacts {
  platformType: string | null | undefined;
  allowanceCountryCode?: string | null;
  merchantWhatsappPhone?: string | null;
  countryCode?: string | null;
}

/**
 * The deposit country of a store, or null when the store's platform or
 * country has no deposit flow. Does not look at the env switch.
 */
export function resolveDepositCountry(
  store: DepositStoreFacts,
): { code: string; country: DepositCountry } | null {
  if (!store.platformType || !DEPOSIT_PLATFORMS.includes(store.platformType))
    return null;
  const code = resolveAllowanceCountry(store);
  const country = code ? DEPOSIT_COUNTRIES[code] : undefined;
  return code && country ? { code, country } : null;
}
