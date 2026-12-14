import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  OrderEditMoney,
  ProductOrderEditDraft,
} from '../../shared/ports/customer-order-editor.port';

type ReviewedTotals = {
  originalTotal: OrderEditMoney;
  updatedTotal: OrderEditMoney;
};
type ReviewReceipt = ReviewedTotals & { expiresAt: number };

export function orderEditDifference({
  originalTotal,
  updatedTotal,
}: ReviewedTotals): OrderEditMoney | null {
  const currencyCode = updatedTotal.currencyCode;
  const format = /^\d{1,24}(?:\.\d{1,12})?$/;
  if (
    !/^[A-Z]{3}$/.test(currencyCode) ||
    originalTotal.currencyCode !== currencyCode ||
    !format.test(originalTotal.amount) ||
    !format.test(updatedTotal.amount)
  )
    return null;
  const [originalWhole, originalFraction = ''] =
    originalTotal.amount.split('.');
  const [updatedWhole, updatedFraction = ''] = updatedTotal.amount.split('.');
  const scale = Math.max(originalFraction.length, updatedFraction.length);
  const original = BigInt(originalWhole + originalFraction.padEnd(scale, '0'));
  const updated = BigInt(updatedWhole + updatedFraction.padEnd(scale, '0'));
  const difference = updated - original;
  const digits = (difference < 0n ? -difference : difference)
    .toString()
    .padStart(scale + 1, '0');
  const amount = scale
    ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
    : digits;
  return { amount: difference < 0n ? `-${amount}` : amount, currencyCode };
}

function signature(
  secret: string,
  linkId: string,
  draft: ProductOrderEditDraft,
  payload: string,
) {
  const data = [
    'customer-order-edit-review/v1',
    linkId,
    draft.revision,
    draft.variants.map(({ lineId, variantId }) => [lineId, variantId]),
    draft.removals,
    draft.additions.map(({ variantId, quantity }) => [variantId, quantity]),
    payload,
  ];
  return createHmac('sha256', secret).update(JSON.stringify(data)).digest();
}

export function signOrderEditReview(
  secret: string,
  linkId: string,
  draft: ProductOrderEditDraft,
  totals: ReviewedTotals,
  now = Date.now(),
) {
  const payload = Buffer.from(
    JSON.stringify({ ...totals, expiresAt: now + 5 * 60_000 }),
  ).toString('base64url');
  return `${payload}.${signature(secret, linkId, draft, payload).toString('base64url')}`;
}

export function readOrderEditReview(
  secret: string,
  linkId: string,
  draft: ProductOrderEditDraft,
  token: string,
  now = Date.now(),
): ReviewedTotals | null {
  if (!/^[A-Za-z0-9_-]{1,500}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [payload, signed] = token.split('.');
  const supplied = Buffer.from(signed, 'base64url');
  const expected = signature(secret, linkId, draft, payload);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    return null;
  try {
    const receipt = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as ReviewReceipt;
    return receipt.expiresAt > now && orderEditDifference(receipt)
      ? receipt
      : null;
  } catch {
    return null;
  }
}
