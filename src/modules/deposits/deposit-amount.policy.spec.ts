import {
  computeDepositMinor,
  fromMinorUnits,
  toMinorUnits,
} from './deposit-amount.policy';

describe('deposit amounts', () => {
  it('reads decimal totals exactly as minor units', () => {
    expect(toMinorUnits('1000.00', 'EGP')).toBe(100000);
    expect(toMinorUnits('150.5', 'EGP')).toBe(15050);
    expect(toMinorUnits(150.5, 'EGP')).toBe(15050);
    expect(toMinorUnits('0', 'EGP')).toBe(0);
  });

  it('refuses extra decimals, negatives and text', () => {
    expect(toMinorUnits('1.005', 'EGP')).toBeNull();
    expect(toMinorUnits(-5, 'EGP')).toBeNull();
    expect(toMinorUnits('abc', 'EGP')).toBeNull();
    expect(toMinorUnits('1e3', 'EGP')).toBeNull();
    expect(toMinorUnits(null, 'EGP')).toBeNull();
  });

  it('writes minor units back as whole units', () => {
    expect(fromMinorUnits(15050, 'EGP')).toBe('150.50');
    expect(fromMinorUnits(5, 'EGP')).toBe('0.05');
  });

  it('uses a fixed amount as it is', () => {
    expect(
      computeDepositMinor({
        amountType: 'fixed',
        amountValue: 5000,
        orderTotalMinor: 100000,
        currency: 'EGP',
      }),
    ).toBe(5000);
  });

  it('rounds a percentage up to a whole pound with integer math', () => {
    const percent = (total: number, value: number) =>
      computeDepositMinor({
        amountType: 'percent',
        amountValue: value,
        orderTotalMinor: total,
        currency: 'EGP',
      });
    expect(percent(100000, 20)).toBe(20000);
    expect(percent(99999, 10)).toBe(10000);
    expect(percent(12345, 10)).toBe(1300);
    expect(percent(100, 1)).toBe(100);
  });
});
