import {
  orderEditDifference,
  readOrderEditReview,
  signOrderEditReview,
} from './customer-order-edit-review';

const key = 'synthetic-review-signing-key';
const draft = {
  revision: 'a'.repeat(64),
  additions: [{ variantId: 'tote', quantity: 1 }],
  removals: ['old-line'],
  variants: [],
};
const originalTotal = { amount: '540.00', currencyCode: 'EGP' };
const updatedTotal = { amount: '539.99', currencyCode: 'EGP' };
const totals = { originalTotal, updatedTotal };

it('subtracts decimal totals exactly and rejects a currency mismatch', () => {
  expect(orderEditDifference(totals)).toEqual({
    amount: '-0.01',
    currencyCode: 'EGP',
  });
  expect(
    orderEditDifference({
      originalTotal: updatedTotal,
      updatedTotal: originalTotal,
    }),
  ).toEqual({ amount: '0.01', currencyCode: 'EGP' });
  expect(
    orderEditDifference({
      originalTotal,
      updatedTotal: { ...updatedTotal, currencyCode: 'USD' },
    }),
  ).toBeNull();
});

it('authenticates the totals for the exact link and draft only until expiry', () => {
  const token = signOrderEditReview(key, 'order-link-1', draft, totals, 0);
  expect(
    readOrderEditReview(key, 'order-link-1', draft, token, 1),
  ).toMatchObject(totals);
  expect(readOrderEditReview(key, 'order-link-2', draft, token, 1)).toBeNull();
  expect(
    readOrderEditReview(
      key,
      'order-link-1',
      { ...draft, removals: [] },
      token,
      1,
    ),
  ).toBeNull();
  expect(
    readOrderEditReview(
      key,
      'order-link-1',
      { ...draft, revision: 'b'.repeat(64) },
      token,
      1,
    ),
  ).toBeNull();
  expect(
    readOrderEditReview(key, 'order-link-1', draft, token, 300_000),
  ).toBeNull();
  expect(
    readOrderEditReview(key, 'order-link-1', draft, `X${token.slice(1)}`, 1),
  ).toBeNull();
});
