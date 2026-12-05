import type { DepositOrderSnapshot } from '../../shared/commerce/deposit-commerce-outcome';
import { calculateDepositBalance } from './deposit-workflow.policy';

describe('deposit COD balance', () => {
  const order: DepositOrderSnapshot = {
    revision: 'initial',
    currency: 'EGP',
    totalMinor: 100000,
    outstandingMinor: 100000,
    unpaid: true,
    paid: false,
    canceled: false,
    unshipped: true,
    hasDepositDiscount: false,
  };

  it('retains the before-edit total, including on a replay of the Shopify edit', () => {
    const balance = calculateDepositBalance(order, 'EGP', 20000, null);
    expect(balance?.codToCollectMinor).toBe(80000);
    const after = {
      ...order,
      revision: 'after-edit',
      totalMinor: 80000,
      outstandingMinor: 80000,
      hasDepositDiscount: true,
    };
    expect(calculateDepositBalance(after, 'EGP', 20000, balance)).toEqual({
      ...balance,
      orderRevision: 'after-edit',
    });
    expect(
      calculateDepositBalance(order, 'EGP', 0, null)?.codToCollectMinor,
    ).toBe(100000);
  });

  it('blocks a different currency, another payment, or a total below the deposit', () => {
    expect(calculateDepositBalance(order, 'USD', 20000, null)).toBeNull();
    expect(
      calculateDepositBalance({ ...order, unpaid: false }, 'EGP', 20000, null),
    ).toBeNull();
    expect(
      calculateDepositBalance(
        { ...order, totalMinor: 10000 },
        'EGP',
        20000,
        null,
      ),
    ).toBeNull();
  });
});
