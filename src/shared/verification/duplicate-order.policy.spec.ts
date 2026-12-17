import {
  DUPLICATE_ORDER_WINDOW_HOURS,
  shouldCheckForDuplicate,
  type DuplicateCheckInput,
} from './duplicate-order.policy';

describe('shouldCheckForDuplicate', () => {
  const base: DuplicateCheckInput = {
    explicitlyRequested: false,
    isTestOrder: false,
    duplicateReviewed: false,
    customerPhone: '+201001234567',
    totalPrice: '450.00',
  };

  it('checks an ordinary incoming order', () => {
    expect(shouldCheckForDuplicate(base)).toBe(true);
  });

  it.each<[string, Partial<DuplicateCheckInput>]>([
    ['an explicit merchant send', { explicitlyRequested: true }],
    ['a synthetic test order', { isTestOrder: true }],
    ['an order the channel already reviewed', { duplicateReviewed: true }],
    ['an order without a phone', { customerPhone: '  ' }],
    ['an order with a null phone', { customerPhone: null }],
    ['an order without a total', { totalPrice: '' }],
    ['an order with an undefined total', { totalPrice: undefined }],
  ])('skips %s', (_label, change) => {
    expect(shouldCheckForDuplicate({ ...base, ...change })).toBe(false);
  });

  it('looks back 24 hours', () => {
    expect(DUPLICATE_ORDER_WINDOW_HOURS).toBe(24);
  });
});
