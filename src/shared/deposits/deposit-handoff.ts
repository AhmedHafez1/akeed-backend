export interface DepositBalance {
  orderTotalMinor: number;
  depositReceivedMinor: number;
  codToCollectMinor: number;
  currency: string;
  orderRevision: string;
}

export interface DepositEditAttempt {
  sessionId: string;
  discountMarker: string;
  orderRevision: string;
}

export type DepositHandoffState =
  | 'pending'
  | 'manual_required'
  | 'edit_failed'
  | 'review_required'
  | 'reconciliation_required'
  | 'reviewing'
  | 'manual_confirmed'
  | 'ready';

export const DEPOSIT_ACTIONS = [
  'received',
  'reject',
  'waive',
  'cancel_overdue',
  'retry_sync',
  'review_balance',
  'confirm_handoff',
  'mark_refund_reviewed',
] as const;

export type DepositAction = (typeof DEPOSIT_ACTIONS)[number];
export type DepositReceiptState =
  | 'pending'
  | 'saved'
  | 'failed'
  | 'expired'
  | 'redacted';

export const DEPOSIT_RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
export const DEPOSIT_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface DepositReceiptReceiver {
  orgId: string | null;
  connectionId: string | null;
  phoneNumberId: string;
  signupGeneration?: number;
}

export interface DepositReceiptInput {
  from: string;
  messageId: string;
  quotedMessageId?: string;
  mediaId: string;
  mime?: string;
  size?: number;
  receivedAt: string;
}
