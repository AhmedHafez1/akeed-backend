import { createHmac } from 'node:crypto';

/**
 * The value customer history keeps for a customer's phone: a keyed hash of
 * its digits. A plain hash would not do, since phone numbers are few enough
 * to reverse by brute force. Digits only, so `+20 100…` and `20100…` are the
 * same customer. The key must never change, or old history stops matching.
 */
export function hashCustomerPhone(
  phone: string | null | undefined,
  key: string,
): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (!digits) return null;
  return createHmac('sha256', key).update(digits).digest('hex');
}

/** Development and tests use this when `CUSTOMER_PHONE_HASH_KEY` is unset. */
export const LOCAL_CUSTOMER_PHONE_HASH_KEY =
  'akeed-local-customer-phone-hash-key';
