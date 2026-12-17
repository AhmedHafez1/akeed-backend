import {
  hashCustomerPhone,
  LOCAL_CUSTOMER_PHONE_HASH_KEY,
} from './customer-phone-hash';
import { recordsCustomerOutcome } from './customer-outcome.policy';

const key = 'k'.repeat(32);

describe('hashCustomerPhone', () => {
  it('hashes the digits, so formatting does not matter', () => {
    const hash = hashCustomerPhone('+20 100 123 4567', key);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashCustomerPhone('201001234567', key)).toBe(hash);
  });

  it('depends on the key', () => {
    expect(hashCustomerPhone('+201001234567', key)).not.toBe(
      hashCustomerPhone('+201001234567', LOCAL_CUSTOMER_PHONE_HASH_KEY),
    );
  });

  it('gives null for an empty or erased phone', () => {
    expect(hashCustomerPhone('', key)).toBeNull();
    expect(hashCustomerPhone(null, key)).toBeNull();
    expect(hashCustomerPhone(' + ', key)).toBeNull();
  });
});

describe('recordsCustomerOutcome', () => {
  const real = {
    customerPhone: '+201001234567',
    isTest: false,
    externalOrderId: '1001',
  };

  it('records real orders with a phone', () => {
    expect(recordsCustomerOutcome(real)).toBe(true);
  });

  it('skips test orders, synthetic tests and erased phones', () => {
    expect(recordsCustomerOutcome({ ...real, isTest: true })).toBe(false);
    expect(
      recordsCustomerOutcome({ ...real, externalOrderId: 'akeed-test-1' }),
    ).toBe(false);
    expect(recordsCustomerOutcome({ ...real, customerPhone: '' })).toBe(false);
  });
});
