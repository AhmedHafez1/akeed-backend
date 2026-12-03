import {
  DEPOSIT_OVERDUE_HOURS,
  type DepositOverdueHours,
  type DepositSettings,
} from '../../shared/deposits/deposit.types';
import { fromMinorUnits, toMinorUnits } from './deposit-amount.policy';

/** Stable codes the settings screen translates. Never rename one. */
export const DEPOSIT_SETTINGS_ERROR_CODES = {
  unavailable: 'SETTINGS_DEPOSIT_UNAVAILABLE',
  payeeRequired: 'SETTINGS_DEPOSIT_PAYEE_REQUIRED',
  linkInvalid: 'SETTINGS_DEPOSIT_LINK_INVALID',
  amountInvalid: 'SETTINGS_DEPOSIT_AMOUNT_INVALID',
  invalid: 'SETTINGS_DEPOSIT_INVALID',
} as const;

export type DepositSettingsErrorCode =
  (typeof DEPOSIT_SETTINGS_ERROR_CODES)[keyof typeof DEPOSIT_SETTINGS_ERROR_CODES];

/**
 * What the merchant sends. Money is in whole units of the store currency
 * (EGP 150.50 is `150.5`); a percentage is a whole number. Every field is
 * optional: an absent field keeps its saved value, `null` clears it.
 */
export interface DepositSettingsInput {
  enabled?: unknown;
  amountType?: unknown;
  amountValue?: unknown;
  minimumOrderTotal?: unknown;
  accountHolderName?: unknown;
  instapayUrl?: unknown;
  walletNumber?: unknown;
  note?: unknown;
  overdueHours?: unknown;
  sendReplies?: unknown;
  autoCancelUnpaid?: unknown;
  autoCancelRestock?: unknown;
  autoCancelNotifyCustomer?: unknown;
  discountOrder?: unknown;
}

/** What the merchant reads back. Money in whole units, as sent. */
export interface DepositSettingsView {
  currency: string;
  enabled: boolean;
  amountType: 'fixed' | 'percent' | null;
  amountValue: number | null;
  minimumOrderTotal: number | null;
  accountHolderName: string | null;
  instapayUrl: string | null;
  walletNumber: string | null;
  note: string | null;
  overdueHours: DepositOverdueHours;
  sendReplies: boolean;
  autoCancelUnpaid: boolean;
  autoCancelRestock: boolean;
  autoCancelNotifyCustomer: boolean;
  discountOrder: boolean;
}

export type DepositSettingsDecision =
  | { ok: true; settings: DepositSettings }
  | { ok: false; code: DepositSettingsErrorCode; field: string };

export const DEPOSIT_HOLDER_MAX_LENGTH = 60;
export const DEPOSIT_WALLET_MAX_LENGTH = 20;
export const DEPOSIT_NOTE_MAX_LENGTH = 200;
export const DEPOSIT_PERCENT_MIN = 1;
export const DEPOSIT_PERCENT_MAX = 90;

const BOOLEAN_FIELDS = [
  'enabled',
  'sendReplies',
  'autoCancelUnpaid',
  'autoCancelRestock',
  'autoCancelNotifyCustomer',
  'discountOrder',
] as const;

/** A web address or a bare domain: the note is shown as text only. */
const LINK_IN_TEXT =
  /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|eg|me|io|co|link|ly|app|info|site|store|shop)\b)/i;

/**
 * Merges the merchant's change into the saved settings and checks the result.
 * Pure: the caller maps a refusal to its coded error.
 */
export function applyDepositSettingsInput(
  current: DepositSettings,
  input: DepositSettingsInput,
  rules: { currency: string; instapayHosts: readonly string[] },
): DepositSettingsDecision {
  const refuse = (
    code: DepositSettingsErrorCode,
    field: string,
  ): DepositSettingsDecision => ({ ok: false, code, field });
  const next: DepositSettings = { ...current };

  for (const field of BOOLEAN_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'boolean')
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, field);
    next[field] = value;
  }

  if (input.amountType !== undefined) {
    if (input.amountType !== 'fixed' && input.amountType !== 'percent')
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid, 'amountType');
    // A new type needs its own value: 10 means EGP 10 or 10%.
    if (
      input.amountType !== current.amountType &&
      input.amountValue === undefined
    )
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid, 'amountValue');
    next.amountType = input.amountType;
  }
  if (input.amountValue !== undefined) {
    const amount = readAmount(
      input.amountValue,
      next.amountType,
      rules.currency,
    );
    if (amount === null)
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid, 'amountValue');
    next.amountValue = amount;
  }

  if (input.minimumOrderTotal !== undefined) {
    if (input.minimumOrderTotal === null) next.minimumOrderTotalMinor = null;
    else {
      const minimum =
        typeof input.minimumOrderTotal === 'number'
          ? toMinorUnits(input.minimumOrderTotal, rules.currency)
          : null;
      if (minimum === null)
        return refuse(
          DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid,
          'minimumOrderTotal',
        );
      next.minimumOrderTotalMinor = minimum;
    }
  }

  if (input.overdueHours !== undefined) {
    if (
      !(DEPOSIT_OVERDUE_HOURS as readonly unknown[]).includes(
        input.overdueHours,
      )
    )
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'overdueHours');
    next.overdueHours = input.overdueHours as DepositOverdueHours;
  }

  if (input.accountHolderName !== undefined) {
    const holder = readText(input.accountHolderName);
    if (
      holder === undefined ||
      (holder?.length ?? 0) > DEPOSIT_HOLDER_MAX_LENGTH
    )
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'accountHolderName');
    next.accountHolderName = holder;
  }

  if (input.walletNumber !== undefined) {
    const raw = readText(input.walletNumber);
    if (raw === undefined)
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'walletNumber');
    const wallet = raw === null ? null : raw.replace(/[\s-]/g, '');
    if (
      wallet !== null &&
      (!/^\+?\d+$/.test(wallet) || wallet.length > DEPOSIT_WALLET_MAX_LENGTH)
    )
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'walletNumber');
    next.walletNumber = wallet;
  }

  if (input.note !== undefined) {
    const note = readText(input.note);
    if (
      note === undefined ||
      (note !== null &&
        (note.length > DEPOSIT_NOTE_MAX_LENGTH || LINK_IN_TEXT.test(note)))
    )
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'note');
    next.note = note;
  }

  if (input.instapayUrl !== undefined) {
    const link = readText(input.instapayUrl);
    if (link === undefined)
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.linkInvalid, 'instapayUrl');
    if (link !== null && !isAllowedPaymentLink(link, rules.instapayHosts))
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.linkInvalid, 'instapayUrl');
    next.instapayUrl = link;
  }

  // A saved percentage above the cap, or a type without a value, can only
  // come from an older row: refuse to keep it switched on.
  if (next.enabled) {
    if (!next.amountType || next.amountValue === null)
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid, 'amountValue');
    if (!next.accountHolderName)
      return refuse(
        DEPOSIT_SETTINGS_ERROR_CODES.payeeRequired,
        'accountHolderName',
      );
    if (!next.instapayUrl && !next.walletNumber)
      return refuse(DEPOSIT_SETTINGS_ERROR_CODES.payeeRequired, 'payee');
  }
  return { ok: true, settings: next };
}

/** HTTPS on an allowed host, with no credentials or port. */
export function isAllowedPaymentLink(
  link: string,
  hosts: readonly string[],
): boolean {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    hosts.includes(url.hostname.toLowerCase()) &&
    link.length <= 500
  );
}

export function toDepositSettingsView(
  settings: DepositSettings,
  currency: string,
): DepositSettingsView {
  const whole = (minor: number | null) =>
    minor === null ? null : Number(fromMinorUnits(minor, currency));
  return {
    currency,
    enabled: settings.enabled,
    amountType: settings.amountType,
    amountValue:
      settings.amountType === 'fixed'
        ? whole(settings.amountValue)
        : settings.amountValue,
    minimumOrderTotal: whole(settings.minimumOrderTotalMinor),
    accountHolderName: settings.accountHolderName,
    instapayUrl: settings.instapayUrl,
    walletNumber: settings.walletNumber,
    note: settings.note,
    overdueHours: settings.overdueHours,
    sendReplies: settings.sendReplies,
    autoCancelUnpaid: settings.autoCancelUnpaid,
    autoCancelRestock: settings.autoCancelRestock,
    autoCancelNotifyCustomer: settings.autoCancelNotifyCustomer,
    discountOrder: settings.discountOrder,
  };
}

/** Fixed: minor units above zero. Percent: a whole number from 1 to 90. */
function readAmount(
  value: unknown,
  type: DepositSettings['amountType'],
  currency: string,
): number | null {
  if (typeof value !== 'number' || !type) return null;
  if (type === 'percent')
    return Number.isInteger(value) &&
      value >= DEPOSIT_PERCENT_MIN &&
      value <= DEPOSIT_PERCENT_MAX
      ? value
      : null;
  const minor = toMinorUnits(value, currency);
  return minor !== null && minor > 0 ? minor : null;
}

/** Trimmed text; empty or null clears it; undefined means not text. */
function readText(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text : null;
}
