/**
 * What one refused cash-on-delivery order costs a store (shipping out and
 * back), used by the dashboard's money saved card.
 *
 * The merchant's own figure wins. Until they set one, the card uses a typical
 * cost for the currency of the store's latest orders; a currency without a
 * default has no cost, and the card asks for one.
 */

/** Typical cost of one refused COD order, by order currency. */
export const DEFAULT_REFUSED_ORDER_COSTS: Readonly<Record<string, number>> = {
  EGP: 80,
  MAD: 40,
  TRY: 150,
  SAR: 30,
  AED: 25,
  PKR: 300,
  DZD: 700,
};

/** The largest cost a merchant can enter, in their currency. */
export const MAX_REFUSED_ORDER_COST = 1_000_000;

export type RefusedOrderCostSource = 'merchant' | 'default';

export interface RefusedOrderCost {
  amount: number;
  currency: string;
  source: RefusedOrderCostSource;
}

const CURRENCY = /^[A-Z]{3}$/;

/** Whether `value` is a three-letter currency code such as EGP. */
export function isCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY.test(value);
}

/**
 * The cost the card uses: the merchant's own, else the default for the
 * store's order currency, else none.
 */
export function resolveRefusedOrderCost(input: {
  merchantCost: string | number | null | undefined;
  merchantCurrency: string | null | undefined;
  orderCurrency: string | null | undefined;
}): RefusedOrderCost | null {
  const merchantAmount = Number(input.merchantCost);
  if (
    input.merchantCost !== null &&
    input.merchantCost !== undefined &&
    Number.isFinite(merchantAmount) &&
    merchantAmount > 0 &&
    isCurrencyCode(input.merchantCurrency)
  )
    return {
      amount: merchantAmount,
      currency: input.merchantCurrency,
      source: 'merchant',
    };

  const currency = input.orderCurrency?.trim().toUpperCase();
  const amount = currency ? DEFAULT_REFUSED_ORDER_COSTS[currency] : undefined;
  return currency && amount !== undefined
    ? { amount, currency, source: 'default' }
    : null;
}

/** What the canceled orders saved, rounded to three decimals. */
export function moneySaved(
  orders: number,
  cost: RefusedOrderCost | null,
): number | null {
  if (!cost) return null;
  return Math.round(orders * cost.amount * 1000) / 1000;
}
