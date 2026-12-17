/**
 * Why a verification is waiting on the merchant.
 *
 * The rule that assigns one of these lives in a single SQL expression
 * (`needsActionReasonSql`), so the dashboard's action list, its count, the
 * confirmations tab and each row's reason can never disagree. This file only
 * names the outcomes and the tabs so both the repository and the API speak the
 * same vocabulary.
 */
export const NEEDS_ACTION_REASONS = [
  'deposit_refund_check',
  'deposit_discount_failed',
  'deposit_cod_handoff_required',
  'deposit_reconciliation_required',
  'deposit_receipt_review',
  'deposit_overdue',
  'deposit_request_failed',
  'change_requested',
  // After the Shipped message: the customer asked to reschedule or to change
  // the address.
  'delivery_request',
  // The Shipped message could not reach the customer (no phone, or a number
  // not on WhatsApp).
  'shipping_not_reachable',
  'late_reply_after_auto_cancel',
  // Held as a possible duplicate of an earlier order: send it or cancel it.
  'possible_duplicate',
  'no_whatsapp',
  'delivery_failed',
  'send_failed',
  'auto_cancel_failed',
  'no_reply_after_follow_up',
  'read_no_reply',
  'no_reply',
] as const;

export type NeedsActionReason = (typeof NEEDS_ACTION_REASONS)[number];

/**
 * Reasons the merchant can filter Needs action by. Narrow on purpose: each one
 * is a server-side filter applied before paging and the overview limit.
 */
export const NEEDS_ACTION_REASON_FILTERS = ['deposit_receipt_review'] as const;

export type NeedsActionReasonFilter =
  (typeof NEEDS_ACTION_REASON_FILTERS)[number];

/**
 * Reasons the merchant may cancel for: the customer never answered, their
 * number cannot receive WhatsApp and the merchant settled it by phone, or the
 * order was held as a possible duplicate. A
 * `no_reply` order whose automatic cancellation failed at the store is still
 * the merchant's to cancel. Other delivery and send failures are left out because the customer
 * never saw the question.
 */
export const NO_REPLY_CANCELLABLE_REASONS = [
  'possible_duplicate',
  'no_whatsapp',
  'auto_cancel_failed',
  'no_reply_after_follow_up',
  'read_no_reply',
  'no_reply',
] as const satisfies readonly NeedsActionReason[];

/** The statuses those reasons are assigned to. */
export const NO_REPLY_CANCELLABLE_STATUSES = [
  'no_reply',
  'no_whatsapp',
  'on_hold',
] as const;

/**
 * `cancellation_source` of an order the merchant canceled from Akeed: after
 * the customer never answered, after calling a customer whose number is not
 * on WhatsApp, or after contacting a customer who asked for a change. Both cancel the order in the store the same way; the source
 * only says why.
 */
export const MERCHANT_CANCELLATION_SOURCES = [
  'merchant_no_reply',
  'merchant_no_whatsapp',
  // After contacting a customer who asked for a change.
  'merchant_change_request',
  // An order held as a possible duplicate of an earlier one.
  'merchant_duplicate',
] as const;

export type MerchantCancellationSource =
  (typeof MERCHANT_CANCELLATION_SOURCES)[number];

export function isMerchantCancellationSource(
  value: unknown,
): value is MerchantCancellationSource {
  return (
    typeof value === 'string' &&
    (MERCHANT_CANCELLATION_SOURCES as readonly string[]).includes(value)
  );
}

export function isNeedsActionReason(
  value: unknown,
): value is NeedsActionReason {
  return (
    typeof value === 'string' &&
    (NEEDS_ACTION_REASONS as readonly string[]).includes(value)
  );
}

/** Tabs of the confirmations list, each backed by a server-side filter. */
export const VERIFICATION_LIST_TABS = [
  'all',
  'needs_action',
  'confirmed',
  'canceled',
  'failed',
  'no_whatsapp',
  'change_requested',
] as const;

export type VerificationListTab = (typeof VERIFICATION_LIST_TABS)[number];

/** Rows the dashboard's "needs action" card shows at most. */
export const NEEDS_ACTION_TOP_LIMIT = 3;
