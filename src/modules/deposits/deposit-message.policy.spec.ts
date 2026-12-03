import {
  DEPOSIT_REQUEST_BODY_MAX_LENGTH,
  fillDepositRequestText,
  type DepositRequestValues,
} from './deposit-message.policy';

const BODY = [
  'Order {{order}} from {{store}}.',
  'Deposit: {{amount}}.',
  'InstaPay: use the button below{{instapay}}',
  'Wallet: {{wallet}}',
  'Name: {{holder}}',
  '{{note}}',
  'Unpaid after {{hours}} hours, the order is canceled.',
].join('\n');

const values = (
  overrides: Partial<DepositRequestValues> = {},
): DepositRequestValues => ({
  order: '#1001',
  store: 'Cairo Store',
  amount: 'EGP 50',
  holder: 'Ahmed',
  wallet: '01000000000',
  note: 'Thanks',
  hours: '24',
  instapay: '',
  ...overrides,
});

describe('fillDepositRequestText', () => {
  it('fills every line', () => {
    expect(fillDepositRequestText(BODY, values())).toBe(
      [
        'Order #1001 from Cairo Store.',
        'Deposit: EGP 50.',
        'InstaPay: use the button below',
        'Wallet: 01000000000',
        'Name: Ahmed',
        'Thanks',
        'Unpaid after 24 hours, the order is canceled.',
      ].join('\n'),
    );
  });

  it('drops the line of each optional value that is missing', () => {
    const text = fillDepositRequestText(
      BODY,
      values({ wallet: null, note: null, hours: null, instapay: null }),
    );
    expect(text).toBe(
      'Order #1001 from Cairo Store.\nDeposit: EGP 50.\nName: Ahmed',
    );
  });

  it('sends nothing when a required value is empty', () => {
    expect(fillDepositRequestText(BODY, values({ holder: ' ' }))).toBeNull();
  });

  it('sends nothing for an unknown placeholder or a stray brace', () => {
    expect(fillDepositRequestText('{{order}} {{iban}}', values())).toBeNull();
    expect(fillDepositRequestText('{{order}} }}', values())).toBeNull();
  });

  it('sends nothing past the interactive body limit', () => {
    const long = 'x'.repeat(DEPOSIT_REQUEST_BODY_MAX_LENGTH) + ' {{order}}';
    expect(fillDepositRequestText(long, values())).toBeNull();
  });
});
