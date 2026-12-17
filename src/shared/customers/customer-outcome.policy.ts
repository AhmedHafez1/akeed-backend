/**
 * Which orders customer history records: real orders with a phone. Test
 * orders and the synthetic `akeed-test-` orders are never a customer's
 * record; an order whose phone was erased has nothing to record.
 */
export function recordsCustomerOutcome(order: {
  customerPhone: string | null;
  isTest: boolean | null;
  externalOrderId: string | null;
}): boolean {
  if (order.isTest) return false;
  if ((order.externalOrderId ?? '').startsWith('akeed-test-')) return false;
  return /\d/.test(order.customerPhone ?? '');
}
