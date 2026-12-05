import type {
  DepositAmountType,
  DepositSettings,
} from '../../shared/deposits/deposit.types';
import { computeDepositMinor, toMinorUnits } from './deposit-amount.policy';

/** Why a confirmed order is not asked for a deposit. Logged, never shown. */
export type DepositSkipReason =
  | 'switch_off'
  | 'plan_locked'
  | 'store_unavailable'
  | 'setting_off'
  | 'not_confirm'
  | 'test_order'
  | 'order_closed'
  | 'order_paid'
  | 'total_missing'
  | 'currency_mismatch'
  | 'below_minimum'
  | 'amount_not_below_total';

export interface DepositEligibilityFacts {
  /** `DEPOSIT_REQUESTS_ENABLED`. */
  switchOn: boolean;
  /** The store's plan includes deposits. Omitted means it does. */
  planAllows?: boolean;
  /** The store's deposit currency; null when its platform or country has none. */
  depositCurrency: string | null;
  settings: DepositSettings | null;
  intent: 'confirmed' | 'canceled';
  isTestOrder: boolean;
  orderPaid?: boolean;
  /** The verification already holds an outcome, or the merchant canceled it. */
  orderClosed: boolean;
  orderTotal: string | null;
  orderCurrency: string | null;
}

export type DepositEligibility =
  | {
      eligible: true;
      amountMinor: number;
      orderTotalMinor: number;
      currency: string;
      amountType: DepositAmountType;
      amountValue: number;
      overdueHours: number;
    }
  | { eligible: false; reason: DepositSkipReason };

/**
 * Whether a customer's Confirm opens a deposit, and for how much. Every
 * condition must hold; the first that fails is the reason.
 */
export function decideDepositEligibility(
  facts: DepositEligibilityFacts,
): DepositEligibility {
  const skip = (reason: DepositSkipReason): DepositEligibility => ({
    eligible: false,
    reason,
  });
  if (!facts.switchOn) return skip('switch_off');
  if (facts.planAllows === false) return skip('plan_locked');
  if (!facts.depositCurrency) return skip('store_unavailable');
  const settings = facts.settings;
  if (
    !settings?.enabled ||
    !settings.amountType ||
    settings.amountValue === null ||
    !settings.accountHolderName ||
    (!settings.instapayUrl && !settings.walletNumber)
  )
    return skip('setting_off');
  if (facts.intent !== 'confirmed') return skip('not_confirm');
  if (facts.isTestOrder) return skip('test_order');
  if (facts.orderClosed) return skip('order_closed');
  if (facts.orderPaid) return skip('order_paid');
  const currency = facts.depositCurrency;
  if ((facts.orderCurrency ?? '').trim().toUpperCase() !== currency)
    return skip('currency_mismatch');
  const orderTotalMinor = toMinorUnits(facts.orderTotal, currency);
  if (orderTotalMinor === null || orderTotalMinor <= 0)
    return skip('total_missing');
  if (
    settings.minimumOrderTotalMinor !== null &&
    orderTotalMinor < settings.minimumOrderTotalMinor
  )
    return skip('below_minimum');
  const amountMinor = computeDepositMinor({
    amountType: settings.amountType,
    amountValue: settings.amountValue,
    orderTotalMinor,
    currency,
  });
  if (amountMinor <= 0 || amountMinor >= orderTotalMinor)
    return skip('amount_not_below_total');
  return {
    eligible: true,
    amountMinor,
    orderTotalMinor,
    currency,
    amountType: settings.amountType,
    amountValue: settings.amountValue,
    overdueHours: settings.overdueHours,
  };
}
