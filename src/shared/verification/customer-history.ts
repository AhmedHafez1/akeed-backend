/**
 * A customer's track record, as shown beside an order: their other real
 * orders with this merchant, plus their orders at other Akeed stores once
 * there are enough of those to show (`addOtherStores`).
 *
 * A customer is a phone number. The counts describe the customer's other real
 * orders, so a first order reads as "new" rather than as a history of one.
 */

export interface CustomerHistory {
  other_orders: number;
  confirmed: number;
  canceled: number;
  no_reply: number;
  /** Other Akeed stores counted in the totals; 0 when only this store's. */
  other_stores: number;
}

export interface CustomerOrderTotals {
  orders: number;
  confirmed: number;
  canceled: number;
  noReply: number;
}

/**
 * The phone's totals with the row's own order taken out.
 *
 * `countsItself` is false for rows the totals never included (a held order has
 * no verification yet), so nothing is subtracted for them.
 */
export function resolveCustomerHistory(
  totals: CustomerOrderTotals | undefined,
  own: { status: string | null; countsItself: boolean },
): CustomerHistory {
  const self = own.countsItself ? 1 : 0;
  const minus = (value: number, status: string) =>
    Math.max(value - (self === 1 && own.status === status ? 1 : 0), 0);
  return {
    other_orders: Math.max((totals?.orders ?? 0) - self, 0),
    confirmed: minus(totals?.confirmed ?? 0, 'confirmed'),
    canceled: minus(totals?.canceled ?? 0, 'canceled'),
    no_reply: minus(totals?.noReply ?? 0, 'no_reply'),
    other_stores: 0,
  };
}

/**
 * Orders a customer needs at other stores before those stores count: one
 * order elsewhere would show what happened at a single other store.
 */
export const CROSS_STORE_HISTORY_MIN_ORDERS = 2;

/** A phone's counted orders at other Akeed stores, live and deleted. */
export interface OtherStoresHistory {
  orders: number;
  confirmed: number;
  canceled_by_customer: number;
  canceled_other: number;
  no_reply: number;
  stores: number;
}

/**
 * Adds the customer's orders at other stores to their history with this
 * merchant, once there are at least `CROSS_STORE_HISTORY_MIN_ORDERS` of them.
 * Every cancel counts as canceled, as it does for this store. Other stores
 * count a no-reply cancel as no reply, and an order not on WhatsApp only in
 * the order count.
 */
export function addOtherStores(
  own: CustomerHistory,
  other: OtherStoresHistory | undefined,
): CustomerHistory {
  if (!other || other.orders < CROSS_STORE_HISTORY_MIN_ORDERS) return own;
  return {
    other_orders: own.other_orders + other.orders,
    confirmed: own.confirmed + other.confirmed,
    canceled: own.canceled + other.canceled_by_customer + other.canceled_other,
    no_reply: own.no_reply + other.no_reply,
    other_stores: other.stores,
  };
}
