import {
  DEFAULT_DEPOSIT_SETTINGS,
  type DepositSettings,
} from '../../shared/deposits/deposit.types';
import {
  applyDepositSettingsInput,
  isAllowedPaymentLink,
  toDepositSettingsView,
  type DepositSettingsInput,
} from './deposit-settings.policy';

const RULES = { currency: 'EGP', instapayHosts: ['ipn.eg'] };
const LINK = 'https://ipn.eg/S/merchant/instapay/AbC123';

const complete: DepositSettingsInput = {
  enabled: true,
  amountType: 'fixed',
  amountValue: 50,
  accountHolderName: '  Ahmed  ',
  instapayUrl: LINK,
};

const apply = (
  input: DepositSettingsInput,
  current: DepositSettings = DEFAULT_DEPOSIT_SETTINGS,
) => applyDepositSettingsInput(current, input, RULES);

describe('applyDepositSettingsInput', () => {
  it('saves fixed amounts and the minimum in minor units', () => {
    const result = apply({ ...complete, minimumOrderTotal: 300.5 });
    expect(result).toMatchObject({
      ok: true,
      settings: {
        enabled: true,
        amountType: 'fixed',
        amountValue: 5000,
        minimumOrderTotalMinor: 30050,
        accountHolderName: 'Ahmed',
        instapayUrl: LINK,
      },
    });
  });

  it('normalizes the wallet number', () => {
    const result = apply({
      ...complete,
      instapayUrl: null,
      walletNumber: '010 0000-0000',
    });
    expect(result).toMatchObject({
      ok: true,
      settings: { walletNumber: '01000000000', instapayUrl: null },
    });
  });

  it.each<[string, string, DepositSettingsInput]>([
    [
      'SETTINGS_DEPOSIT_PAYEE_REQUIRED',
      'accountHolderName',
      { ...complete, accountHolderName: null },
    ],
    [
      'SETTINGS_DEPOSIT_PAYEE_REQUIRED',
      'payee',
      { ...complete, instapayUrl: null },
    ],
    [
      'SETTINGS_DEPOSIT_LINK_INVALID',
      'instapayUrl',
      { ...complete, instapayUrl: 'https://evil.example/pay' },
    ],
    [
      'SETTINGS_DEPOSIT_LINK_INVALID',
      'instapayUrl',
      { ...complete, instapayUrl: 'http://ipn.eg/S/x' },
    ],
    [
      'SETTINGS_DEPOSIT_LINK_INVALID',
      'instapayUrl',
      { ...complete, instapayUrl: 'https://ipn.eg:8443/S/x' },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountValue',
      { ...complete, amountValue: 0 },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountValue',
      { ...complete, amountValue: 10.005 },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountValue',
      { ...complete, amountType: 'percent', amountValue: 91 },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountValue',
      { ...complete, amountType: 'percent', amountValue: 12.5 },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountType',
      { ...complete, amountType: 'half' },
    ],
    [
      'SETTINGS_DEPOSIT_AMOUNT_INVALID',
      'amountValue',
      { enabled: true, accountHolderName: 'A', instapayUrl: LINK },
    ],
    ['SETTINGS_DEPOSIT_INVALID', 'enabled', { ...complete, enabled: 'yes' }],
    [
      'SETTINGS_DEPOSIT_INVALID',
      'overdueHours',
      { ...complete, overdueHours: 7 },
    ],
    [
      'SETTINGS_DEPOSIT_INVALID',
      'walletNumber',
      { ...complete, walletNumber: 'call me' },
    ],
    [
      'SETTINGS_DEPOSIT_INVALID',
      'note',
      { ...complete, note: 'pay at www.example.com' },
    ],
    [
      'SETTINGS_DEPOSIT_INVALID',
      'note',
      { ...complete, note: 'x'.repeat(201) },
    ],
    [
      'SETTINGS_DEPOSIT_INVALID',
      'accountHolderName',
      { ...complete, accountHolderName: 'x'.repeat(61) },
    ],
  ])('refuses with %s on %s', (code, field, input) => {
    expect(apply(input)).toEqual({ ok: false, code, field });
  });

  it('needs a new value when the amount type changes', () => {
    const current = {
      ...DEFAULT_DEPOSIT_SETTINGS,
      amountType: 'fixed' as const,
      amountValue: 5000,
    };
    expect(apply({ amountType: 'percent' }, current)).toMatchObject({
      ok: false,
      field: 'amountValue',
    });
  });

  it('keeps saved fields the input leaves out and saves while off', () => {
    const current = { ...DEFAULT_DEPOSIT_SETTINGS, note: 'Kept' };
    expect(apply({ overdueHours: 48 }, current)).toMatchObject({
      ok: true,
      settings: { note: 'Kept', overdueHours: 48, enabled: false },
    });
  });
});

describe('isAllowedPaymentLink', () => {
  it('accepts only https links on an allowed host', () => {
    expect(isAllowedPaymentLink(LINK, ['ipn.eg'])).toBe(true);
    expect(isAllowedPaymentLink('https://IPN.EG/S/x', ['ipn.eg'])).toBe(true);
    expect(isAllowedPaymentLink('https://user:pw@ipn.eg/S/x', ['ipn.eg'])).toBe(
      false,
    );
    expect(
      isAllowedPaymentLink('https://ipn.eg.evil.example/x', ['ipn.eg']),
    ).toBe(false);
    expect(isAllowedPaymentLink('not a link', ['ipn.eg'])).toBe(false);
  });
});

describe('toDepositSettingsView', () => {
  it('shows money in whole units and a percentage as is', () => {
    const view = toDepositSettingsView(
      {
        ...DEFAULT_DEPOSIT_SETTINGS,
        amountType: 'fixed',
        amountValue: 5050,
        minimumOrderTotalMinor: 30000,
      },
      'EGP',
    );
    expect(view).toMatchObject({
      currency: 'EGP',
      amountValue: 50.5,
      minimumOrderTotal: 300,
    });
    expect(
      toDepositSettingsView(
        { ...DEFAULT_DEPOSIT_SETTINGS, amountType: 'percent', amountValue: 20 },
        'EGP',
      ).amountValue,
    ).toBe(20);
  });
});
