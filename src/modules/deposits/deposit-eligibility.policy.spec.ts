import {
  DEFAULT_DEPOSIT_SETTINGS,
  type DepositSettings,
} from '../../shared/deposits/deposit.types';
import {
  decideDepositEligibility,
  type DepositEligibilityFacts,
} from './deposit-eligibility.policy';

const settings: DepositSettings = {
  ...DEFAULT_DEPOSIT_SETTINGS,
  enabled: true,
  amountType: 'fixed',
  amountValue: 5000,
  accountHolderName: 'Ahmed',
  walletNumber: '01000000000',
};

const facts = (
  overrides: Partial<DepositEligibilityFacts> = {},
): DepositEligibilityFacts => ({
  switchOn: true,
  depositCurrency: 'EGP',
  settings,
  intent: 'confirmed',
  isTestOrder: false,
  orderClosed: false,
  orderTotal: '1000.00',
  orderCurrency: 'egp',
  ...overrides,
});

describe('decideDepositEligibility', () => {
  it('opens a deposit for a live EGP order above the amount', () => {
    expect(decideDepositEligibility(facts())).toEqual({
      eligible: true,
      amountMinor: 5000,
      orderTotalMinor: 100000,
      currency: 'EGP',
      amountType: 'fixed',
      amountValue: 5000,
      overdueHours: 24,
    });
  });

  it.each<[string, Partial<DepositEligibilityFacts>]>([
    ['switch_off', { switchOn: false }],
    ['plan_locked', { planAllows: false }],
    ['store_unavailable', { depositCurrency: null }],
    ['setting_off', { settings: { ...settings, enabled: false } }],
    ['setting_off', { settings: null }],
    [
      'setting_off',
      { settings: { ...settings, walletNumber: null, instapayUrl: null } },
    ],
    ['not_confirm', { intent: 'canceled' }],
    ['test_order', { isTestOrder: true }],
    ['order_closed', { orderClosed: true }],
    ['order_paid', { orderPaid: true }],
    ['currency_mismatch', { orderCurrency: 'USD' }],
    ['currency_mismatch', { orderCurrency: null }],
    ['total_missing', { orderTotal: null }],
    ['total_missing', { orderTotal: '0' }],
    [
      'below_minimum',
      { settings: { ...settings, minimumOrderTotalMinor: 200000 } },
    ],
    ['amount_not_below_total', { orderTotal: '50.00' }],
    ['amount_not_below_total', { orderTotal: '40.00' }],
  ])('skips with %s', (reason, overrides) => {
    expect(decideDepositEligibility(facts(overrides))).toEqual({
      eligible: false,
      reason,
    });
  });

  it('asks for a percentage of the total', () => {
    const result = decideDepositEligibility(
      facts({
        settings: { ...settings, amountType: 'percent', amountValue: 15 },
        orderTotal: '333.33',
      }),
    );
    expect(result).toMatchObject({ eligible: true, amountMinor: 5000 });
  });
});
