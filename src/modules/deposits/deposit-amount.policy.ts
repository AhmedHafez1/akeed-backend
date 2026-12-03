import { currencyMinorUnits } from '../../shared/messaging/message-values';
import type { DepositAmountType } from '../../shared/deposits/deposit.types';

const PLAIN_DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** Minor units in one whole unit of the currency (EGP: 100). */
export function minorPerUnit(currency: string): number {
  return 10 ** currencyMinorUnits(currency);
}

/**
 * A decimal amount in whole units as integer minor units, exactly. Null when
 * it is not a plain non-negative decimal, has more decimals than the currency
 * allows, or is too large to hold exactly.
 */
export function toMinorUnits(
  value: string | number | null | undefined,
  currency: string,
): number | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'number' ? numberText(value) : value.trim();
  const match = text === null ? null : PLAIN_DECIMAL.exec(text);
  if (!match) return null;
  const digits = currencyMinorUnits(currency);
  const [, whole, fraction = ''] = match;
  const trimmed = fraction.replace(/0+$/, '');
  if (trimmed.length > digits) return null;
  const minor =
    Number(whole) * 10 ** digits + Number(trimmed.padEnd(digits, '0') || '0');
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Integer minor units as a plain decimal string in whole units. */
export function fromMinorUnits(minor: number, currency: string): string {
  const digits = currencyMinorUnits(currency);
  if (digits === 0) return String(minor);
  const text = String(minor).padStart(digits + 1, '0');
  return `${text.slice(0, -digits)}.${text.slice(-digits)}`;
}

function numberText(value: number): string | null {
  if (!Number.isFinite(value) || value < 0) return null;
  // Avoids exponent notation; more decimals than the currency allows are
  // refused by the caller rather than rounded.
  const text = value.toFixed(10).replace(/\.?0+$/, '');
  return text;
}

/**
 * The deposit for an order, in minor units. A fixed amount is used as is. A
 * percentage of the total is rounded up to a whole currency unit, so the
 * customer is never asked for a fraction of a pound.
 */
export function computeDepositMinor(input: {
  amountType: DepositAmountType;
  amountValue: number;
  orderTotalMinor: number;
  currency: string;
}): number {
  if (input.amountType === 'fixed') return input.amountValue;
  const unit = minorPerUnit(input.currency);
  // Integer arithmetic only: a float division can land a hair above a whole
  // unit and round a 20% of EGP 1,000 up to EGP 201.
  const scaled = input.orderTotalMinor * input.amountValue;
  const divisor = 100 * unit;
  const remainder = scaled % divisor;
  const units = (scaled - remainder) / divisor + (remainder === 0 ? 0 : 1);
  return units * unit;
}
