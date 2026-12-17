import {
  isCurrencyCode,
  moneySaved,
  resolveRefusedOrderCost,
} from './refused-order-cost.policy';

describe('resolveRefusedOrderCost', () => {
  it('uses the merchant cost when it is set', () => {
    expect(
      resolveRefusedOrderCost({
        merchantCost: '95.500',
        merchantCurrency: 'EGP',
        orderCurrency: 'MAD',
      }),
    ).toEqual({ amount: 95.5, currency: 'EGP', source: 'merchant' });
  });

  it('falls back to the default for the order currency', () => {
    expect(
      resolveRefusedOrderCost({
        merchantCost: null,
        merchantCurrency: null,
        orderCurrency: 'egp',
      }),
    ).toEqual({ amount: 80, currency: 'EGP', source: 'default' });
  });

  it.each([
    ['MAD', 40],
    ['TRY', 150],
    ['SAR', 30],
    ['AED', 25],
    ['PKR', 300],
    ['DZD', 700],
  ])('defaults %s to %d', (currency, amount) => {
    expect(
      resolveRefusedOrderCost({
        merchantCost: null,
        merchantCurrency: null,
        orderCurrency: currency,
      }),
    ).toEqual({ amount, currency, source: 'default' });
  });

  it('has no cost for a currency without a default', () => {
    expect(
      resolveRefusedOrderCost({
        merchantCost: null,
        merchantCurrency: null,
        orderCurrency: 'USD',
      }),
    ).toBeNull();
    expect(
      resolveRefusedOrderCost({
        merchantCost: undefined,
        merchantCurrency: undefined,
        orderCurrency: null,
      }),
    ).toBeNull();
  });

  it('ignores an unusable merchant cost', () => {
    expect(
      resolveRefusedOrderCost({
        merchantCost: '0',
        merchantCurrency: 'EGP',
        orderCurrency: 'EGP',
      }),
    ).toEqual({ amount: 80, currency: 'EGP', source: 'default' });
    expect(
      resolveRefusedOrderCost({
        merchantCost: '50',
        merchantCurrency: 'egp',
        orderCurrency: null,
      }),
    ).toBeNull();
  });
});

describe('moneySaved', () => {
  it('multiplies the orders by the cost', () => {
    expect(
      moneySaved(60, { amount: 80, currency: 'EGP', source: 'default' }),
    ).toBe(4800);
    expect(
      moneySaved(3, { amount: 1.105, currency: 'LYD', source: 'merchant' }),
    ).toBe(3.315);
  });

  it('is null without a cost', () => {
    expect(moneySaved(10, null)).toBeNull();
  });
});

describe('isCurrencyCode', () => {
  it('accepts three capital letters only', () => {
    expect(isCurrencyCode('EGP')).toBe(true);
    expect(isCurrencyCode('egp')).toBe(false);
    expect(isCurrencyCode('EGPX')).toBe(false);
    expect(isCurrencyCode(null)).toBe(false);
  });
});
