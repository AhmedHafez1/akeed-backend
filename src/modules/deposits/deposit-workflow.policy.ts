import type { DepositOrderSnapshot } from '../../shared/commerce/deposit-commerce-outcome';
import type { DepositBalance } from '../../shared/deposits/deposit-handoff';
import type { DepositAction } from '../../shared/deposits/deposit-handoff';
import type { VerificationDepositRecord } from '../../infrastructure/database/repositories/verification-deposits.repository';
import type { DepositPatch } from '../../infrastructure/database/repositories/deposit-workflow.repository';

export function calculateDepositBalance(
  order: DepositOrderSnapshot,
  currency: string,
  accepted: number,
  previous: DepositBalance | null,
): DepositBalance | null {
  if (order.canceled || !order.unpaid || order.currency !== currency)
    return null;
  if (order.preAdjustmentTotalMinor !== undefined) {
    if (order.preAdjustmentTotalMinor < accepted) return null;
    return {
      orderTotalMinor: order.preAdjustmentTotalMinor,
      depositReceivedMinor: accepted,
      codToCollectMinor: order.preAdjustmentTotalMinor - accepted,
      currency,
      orderRevision: order.revision,
    };
  }
  if (order.hasDepositDiscount) {
    if (!previous || previous.depositReceivedMinor !== accepted) return null;
    if (
      previous.orderRevision !== order.revision &&
      (order.totalMinor !== previous.codToCollectMinor ||
        order.outstandingMinor !== previous.codToCollectMinor)
    )
      return null;
    return { ...previous, orderRevision: order.revision };
  }
  if (order.totalMinor < accepted) return null;
  return {
    orderTotalMinor: order.totalMinor,
    depositReceivedMinor: accepted,
    codToCollectMinor: order.totalMinor - accepted,
    currency,
    orderRevision: order.revision,
  };
}

export function depositActions(
  row: VerificationDepositRecord,
): DepositAction[] {
  if (row.canceledAt) {
    return (row.state === 'received' || row.lastReceiptAt) &&
      !row.refundReviewedAt
      ? ['mark_refund_reviewed']
      : [];
  }
  if (row.cancelClaimedAt)
    return row.storeSyncState === 'failed' ? ['retry_sync'] : [];
  const actions: DepositAction[] = [];
  if (
    [
      'pending',
      'requested',
      'request_failed',
      'receipt_received',
      'receipt_rejected',
    ].includes(row.state)
  )
    actions.push('received', 'waive');
  if (row.state === 'receipt_received') actions.push('reject');
  if (row.overdueAt && ['requested', 'receipt_rejected'].includes(row.state))
    actions.push('cancel_overdue');
  if (row.storeSyncState === 'failed' || row.handoffState === 'edit_failed')
    actions.push('retry_sync');
  if (row.handoffState === 'review_required') actions.push('review_balance');
  if (
    row.balance &&
    (row.handoffState === 'manual_required' ||
      row.handoffState === 'edit_failed')
  )
    actions.push('confirm_handoff');
  return actions;
}

/** Whether a decision leaves store work for the sync (every action but the refund check). */
export function depositActionSyncs(action: DepositAction): boolean {
  return action !== 'mark_refund_reviewed';
}

export const SYNC_PENDING = {
  storeSyncState: 'pending',
  nextSyncAt: null,
  syncAttempts: 0,
} as const;

export function depositActionPatch(
  row: VerificationDepositRecord,
  action: DepositAction,
  actor: string,
  now: Date,
): DepositPatch | null {
  if (!depositActions(row).includes(action)) return null;
  const timestamp = now.toISOString();
  switch (action) {
    case 'received':
    case 'waive':
      return {
        ...SYNC_PENDING,
        state: action === 'received' ? 'received' : 'waived',
        decidedBy: actor,
        decidedAt: timestamp,
        reasonCode: null,
        overdueAt: null,
        dueAt: null,
        lastOutboundReply: null,
        handoffState: 'pending',
        desiredStoreTag: action === 'received' ? 'deposit_received' : null,
      };
    case 'reject':
      return {
        ...SYNC_PENDING,
        state: 'receipt_rejected',
        lastOutboundReply: null,
        overdueAt: null,
        dueAt: new Date(
          now.getTime() + row.overdueHours * 3600_000,
        ).toISOString(),
        desiredStoreTag: 'waiting_for_deposit',
      };
    case 'cancel_overdue':
      return {
        ...SYNC_PENDING,
        cancelClaimedAt: timestamp,
        cancelSource: 'merchant',
      };
    case 'retry_sync':
      return {
        ...SYNC_PENDING,
        handoffState:
          row.handoffState === 'edit_failed' ? 'pending' : row.handoffState,
      };
    case 'review_balance':
      return {
        ...SYNC_PENDING,
        handoffState: 'reviewing',
        handoffBy: null,
        handoffAt: null,
      };
    case 'confirm_handoff':
      return {
        ...SYNC_PENDING,
        handoffState: 'manual_confirmed',
        handoffBy: actor,
        handoffAt: timestamp,
      };
    case 'mark_refund_reviewed':
      return { refundReviewedAt: timestamp };
  }
}
