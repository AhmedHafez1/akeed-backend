import {
  isCountryAllowancePlan,
  resolveOverageRateMicros,
  type CountryAllowancePlanId,
} from './basic-allowance-countries';
import type { OverageAlertLevel } from './usage-alert.policy';

/**
 * Extra messages for Shopify stores: Akeed-number messages past the included
 * allowance, billed through Shopify's usage meter. Shopify App Pricing has no
 * usage cap, so Akeed owns the merchant's spending cap and enforces it here,
 * per Akeed billing period. Pure rules; the repository reserves under locks.
 */

export type ShopifyOverageAuthorizationStatus = 'off' | 'on';
export type ShopifyOverageChargeStatus = 'reserved' | 'settled' | 'released';
/**
 * Delivery of a charge to Shopify App Events. `not_due` until the send is
 * settled; `absorbed` when Shopify can no longer take it (its cycle closed)
 * and Akeed keeps the cost.
 */
export type ShopifyOverageReportStatus =
  | 'not_due'
  | 'pending'
  | 'reported'
  | 'failed'
  | 'reversal_pending'
  | 'reversed'
  | 'absorbed';

export const MICROS_PER_USD = 1_000_000;
const MICROS_PER_CENT = 10_000;

/** The lowest cap a merchant can set, on every plan. */
export const OVERAGE_CAP_MIN_MICROS = MICROS_PER_USD;

export interface OverageCapLimits {
  defaultMicros: number;
  maxMicros: number;
}

/** A new merchant's cap, and the most a merchant can raise it to (4×). */
export const OVERAGE_CAP_BY_PLAN: Readonly<
  Record<CountryAllowancePlanId, OverageCapLimits>
> = {
  lite: { defaultMicros: 5 * MICROS_PER_USD, maxMicros: 20 * MICROS_PER_USD },
  basic: { defaultMicros: 10 * MICROS_PER_USD, maxMicros: 40 * MICROS_PER_USD },
  pro: { defaultMicros: 25 * MICROS_PER_USD, maxMicros: 100 * MICROS_PER_USD },
  business: {
    defaultMicros: 50 * MICROS_PER_USD,
    maxMicros: 200 * MICROS_PER_USD,
  },
};

export function overageCapLimits(
  planId: string | null | undefined,
): OverageCapLimits | null {
  return isCountryAllowancePlan(planId) ? OVERAGE_CAP_BY_PLAN[planId] : null;
}

export type OverageCapRejection =
  | 'plan_without_overage'
  | 'not_whole_cents'
  | 'below_minimum'
  | 'above_max';

/**
 * Whether a merchant may set `capMicros` on `planId`: whole cents, enough for
 * at least the minimum, and no more than the plan's maximum.
 */
export function validateOverageCap(
  planId: string | null | undefined,
  country: string | null | undefined,
  capMicros: number,
): OverageCapRejection | null {
  const limits = overageCapLimits(planId);
  const rate = resolveOverageRateMicros(planId, country);
  if (!limits || rate === null) return 'plan_without_overage';
  if (!Number.isSafeInteger(capMicros) || capMicros % MICROS_PER_CENT !== 0)
    return 'not_whole_cents';
  if (capMicros < Math.max(OVERAGE_CAP_MIN_MICROS, rate))
    return 'below_minimum';
  if (capMicros > limits.maxMicros) return 'above_max';
  return null;
}

/**
 * A cap that is no longer valid for the store's plan (after a downgrade, for
 * example) is lowered to that plan's maximum, never raised.
 */
export function effectiveOverageCapMicros(
  planId: string | null | undefined,
  capMicros: number,
): number {
  const limits = overageCapLimits(planId);
  return limits ? Math.min(capMicros, limits.maxMicros) : 0;
}

export type OverageRefusal =
  /** The rollout switch or pilot list does not include the store. */
  | 'unavailable'
  | 'plan_without_overage'
  | 'not_authorized'
  /** The plan's rate is above the one the merchant agreed to (a downgrade). */
  | 'rate_not_consented'
  | 'subscription_inactive'
  | 'cap_reached';

export type OverageDecision =
  | { allowed: true; rateMicros: number }
  | { allowed: false; reason: OverageRefusal };

/**
 * Whether one more message may be billed as an extra message. Called only
 * once the included Akeed-number allowance is used up, inside the same lock
 * that guards the period's usage row, so `periodOverageMicros` is exact.
 */
export function decideOverageCharge(input: {
  planId: string | null | undefined;
  country: string | null | undefined;
  /** The rollout switch and pilot list include this store. */
  available: boolean;
  /** The merchant switched extra messages on and Shopify shows the meter. */
  authorized: boolean;
  /** An active Shopify subscription: not paid-through, frozen or pending. */
  subscriptionActive: boolean;
  capMicros: number | null;
  /** The per-message rate the merchant agreed to when switching on. */
  consentedRateMicros: number | null;
  /** Reserved and settled extra-message charges in this Akeed period. */
  periodOverageMicros: number;
}): OverageDecision {
  if (!input.available) return { allowed: false, reason: 'unavailable' };
  const rateMicros = resolveOverageRateMicros(input.planId, input.country);
  if (rateMicros === null)
    return { allowed: false, reason: 'plan_without_overage' };
  if (!input.authorized || input.capMicros === null)
    return { allowed: false, reason: 'not_authorized' };
  if (
    input.consentedRateMicros === null ||
    rateMicros > input.consentedRateMicros
  )
    return { allowed: false, reason: 'rate_not_consented' };
  if (!input.subscriptionActive)
    return { allowed: false, reason: 'subscription_inactive' };
  const cap = effectiveOverageCapMicros(input.planId, input.capMicros);
  if (input.periodOverageMicros + rateMicros > cap)
    return { allowed: false, reason: 'cap_reached' };
  return { allowed: true, rateMicros };
}

/**
 * Shopify App Events idempotency keys (at most 64 characters, deduplicated
 * permanently). A charge's report and its reversal use different keys.
 */
export function overageReportKey(chargeId: string): string {
  return `akeed-ovg-${chargeId}`;
}

export function overageReversalKey(chargeId: string): string {
  return `akeed-ovr-${chargeId}`;
}

/** Micro-dollars as a USD amount string with whole cents, rounded half up. */
export function formatMicrosAsUsd(micros: number): string {
  const cents = Math.floor((micros + MICROS_PER_CENT / 2) / MICROS_PER_CENT);
  return (cents / 100).toFixed(2);
}

/** A per-message rate in USD: 25000 micros reads 0.025, 40000 reads 0.04. */
export function formatUsdRate(micros: number): string {
  const fixed = (micros / MICROS_PER_USD).toFixed(3);
  return fixed.endsWith('0') ? fixed.slice(0, -1) : fixed;
}

export type ExtraMessageAlertLevel = OverageAlertLevel;

/** Why a store that is offered extra messages cannot use them right now. */
export type ExtraMessagePause = 'off' | 'rate_raised';

/**
 * Which extra-message alerts a store has reached this Akeed period, lowest
 * first, and whether they speak for the plan's 100% alert. They do whenever
 * the store can use extra messages or could by switching them on: its orders
 * keep confirming, or the merchant is told how to make them. A store on a
 * plan or subscription without them keeps the plan's own 100% alert.
 */
export function extraMessageAlertLevels(input: {
  /** The rollout includes the store and its plan has a rate. */
  offered: boolean;
  /** Active App Pricing subscription, not in a free trial. */
  subscriptionActive: boolean;
  /** Shopify shows the meter: without it, switching on changes nothing. */
  metered: boolean;
  enabled: boolean;
  rateMicros: number;
  consentedRateMicros: number | null;
  capMicros: number | null;
  allowanceUsedUp: boolean;
  periodCount: number;
  periodMicros: number;
}): {
  replacesPlanLimit: boolean;
  levels: ExtraMessageAlertLevel[];
  pause: ExtraMessagePause | null;
} {
  if (!input.offered || !input.subscriptionActive || !input.metered)
    return { replacesPlanLimit: false, levels: [], pause: null };
  const pause: ExtraMessagePause | null =
    !input.enabled || input.capMicros === null
      ? 'off'
      : input.consentedRateMicros === null ||
          input.rateMicros > input.consentedRateMicros
        ? 'rate_raised'
        : null;
  if (pause)
    return {
      replacesPlanLimit: true,
      levels: input.allowanceUsedUp ? ['not_authorized'] : [],
      pause,
    };
  const cap = input.capMicros!;
  const levels: ExtraMessageAlertLevel[] = [];
  if (input.periodCount > 0) levels.push('started');
  if (input.periodCount > 0 && input.periodMicros * 10 >= cap * 9)
    levels.push('cap_near');
  if (input.periodCount > 0 && input.periodMicros + input.rateMicros > cap)
    levels.push('cap_reached');
  return { replacesPlanLimit: true, levels, pause: null };
}

/** What the overage gate reads from the store's integration row. */
export interface OverageStore {
  platformType: string;
  isActive: boolean | null;
  billingStatus: string | null;
  paidThroughAt: string | null;
  shopifyHostedBilling: boolean;
  shopifyHostedUsageMetered: boolean;
  /** Shopify bills no usage during a free trial: it has no billing cycle. */
  shopifyHostedTrialEndsAt: string | null;
}

/**
 * The store-side half of `decideOverageCharge`. Extra messages need an
 * installed Shopify store whose App Pricing subscription is active (not
 * paid-through, frozen, cancelled, pending or in its free trial) and lists the
 * usage meter, plus
 * the merchant's own switch with a cap. Legacy Billing API stores have no
 * meter, so they stay on today's limit until their move to App Pricing.
 */
export function overageStoreState(
  store: OverageStore,
  authorization: {
    status: ShopifyOverageAuthorizationStatus;
    capMicros: number | null;
    consentedRateMicros: number | null;
  } | null,
  now: Date = new Date(),
): {
  authorized: boolean;
  subscriptionActive: boolean;
  capMicros: number | null;
  consentedRateMicros: number | null;
} {
  const subscriptionActive =
    store.platformType === 'shopify' &&
    store.isActive !== false &&
    store.shopifyHostedBilling &&
    store.billingStatus?.trim().toLowerCase() === 'active' &&
    !store.paidThroughAt &&
    !(
      store.shopifyHostedTrialEndsAt &&
      new Date(store.shopifyHostedTrialEndsAt).getTime() > now.getTime()
    );
  const authorized =
    authorization?.status === 'on' &&
    authorization.capMicros !== null &&
    store.shopifyHostedUsageMetered;
  return {
    authorized,
    subscriptionActive,
    capMicros: authorized ? authorization.capMicros : null,
    consentedRateMicros: authorized ? authorization.consentedRateMicros : null,
  };
}
