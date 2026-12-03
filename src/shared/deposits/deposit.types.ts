/**
 * A deposit record's state.
 *
 * - `pending`: the customer confirmed; the request message is queued.
 * - `requested`: the request message was accepted by WhatsApp.
 * - `request_failed`: the request was not sent (`reasonCode` says why).
 * - `receipt_received`, `received`, `receipt_rejected`, `waived`: the receipt
 *   and the merchant's decision.
 * - `voided`: replaced by a new confirmation, or the order was canceled.
 */
export type DepositState =
  | 'pending'
  | 'requested'
  | 'request_failed'
  | 'receipt_received'
  | 'received'
  | 'receipt_rejected'
  | 'waived'
  | 'voided';

export const DEPOSIT_STATES = [
  'pending',
  'requested',
  'request_failed',
  'receipt_received',
  'received',
  'receipt_rejected',
  'waived',
  'voided',
] as const satisfies readonly DepositState[];

/** States in which no money has been accepted: canceling or reconfirming voids them. */
export const UNPAID_DEPOSIT_STATES = [
  'pending',
  'requested',
  'request_failed',
  'receipt_received',
  'receipt_rejected',
] as const satisfies readonly DepositState[];

/** Why a request message was not sent. */
export type DepositRequestFailure =
  | 'no_allowance'
  | 'window_closed'
  | 'send_failed'
  | 'text_unavailable';

/** Why a deposit record was voided. */
export type DepositVoidReason = 'new_confirmation' | 'order_canceled';

export type DepositAmountType = 'fixed' | 'percent';

export const DEPOSIT_OVERDUE_HOURS = [6, 12, 24, 48] as const;
export type DepositOverdueHours = (typeof DEPOSIT_OVERDUE_HOURS)[number];

/** The store sync the deposit needs next; US-12-02 performs it. */
export type DepositStoreSyncState = 'pending' | 'synced' | 'failed';

/** The neutral name of the store tag a deposit should carry. */
export type DepositStoreTag =
  | 'waiting_for_deposit'
  | 'receipt_to_review'
  | 'deposit_not_paid'
  | 'deposit_received';

/** A store's deposit settings as the merchant sees them. Money in minor units. */
export interface DepositSettings {
  enabled: boolean;
  /** Null until the merchant sets an amount; required to switch on. */
  amountType: DepositAmountType | null;
  /** Fixed: minor units of the store currency. Percent: whole percent. */
  amountValue: number | null;
  minimumOrderTotalMinor: number | null;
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

export const DEFAULT_DEPOSIT_SETTINGS: DepositSettings = {
  enabled: false,
  amountType: null,
  amountValue: null,
  minimumOrderTotalMinor: null,
  accountHolderName: null,
  instapayUrl: null,
  walletNumber: null,
  note: null,
  overdueHours: 24,
  sendReplies: true,
  autoCancelUnpaid: false,
  autoCancelRestock: true,
  autoCancelNotifyCustomer: false,
  discountOrder: true,
};
