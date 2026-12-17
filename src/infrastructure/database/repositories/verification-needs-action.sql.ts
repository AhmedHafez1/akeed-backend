import { sql, type SQL } from 'drizzle-orm';
import { orders, verifications } from '../schema';
import { AUTOMATIC_CANCELLATION_SOURCE } from '../../../shared/verification/auto-cancel.policy';
import type { NeedsActionReason } from '../../../shared/verification/verification-needs-action';

/**
 * The one definition of "this order needs the merchant".
 *
 * Returns the reason for the first rule that matches, or NULL:
 * -. `change_requested`: the customer asked for a change; the order must not
 *    ship until the merchant contacted them and settled it.
 * -. `delivery_request`: after the Shipped message, the customer asked to
 *    reschedule or change the address; open until the merchant marks it done.
 * -. `shipping_not_reachable`: the Shipped message could not reach the
 *    customer (no phone, or not on WhatsApp); open until marked done.
 * -. `late_reply_after_auto_cancel`: Akeed canceled the order in its store
 *    and the customer confirmed afterwards; contact them.
 * -. `possible_duplicate`: held before sending because an earlier order of
 *    the store has the same phone and total; send it or cancel it.
 * 0. `no_whatsapp`: the customer number cannot receive WhatsApp; call them.
 * 1. `delivery_failed`: WhatsApp reported the message undeliverable.
 * 2. `send_failed`: any other failure: the message never went out (no
 *    credits, plan limit, source inactive, provider error).
 * -. `auto_cancel_failed`: the automatic cancellation failed at the store;
 *    the order is still open there.
 * 3. `no_reply_after_follow_up`: escalated to no-reply after the reminder went out.
 * 4. `read_no_reply`: escalated to no-reply after the customer read the message.
 * 5. `no_reply`: escalated to no-reply without a reminder or a read receipt.
 *
 * A no-reply reason is only assigned once the escalation job has moved the
 * row to `no_reply`: a sent reminder or an old read receipt alone still leaves
 * the customer time to answer.
 *
 * Test sends never need action. Every other failed row does, whatever the
 * cause: the order was not confirmed and the merchant must retry or call.
 */
export function needsActionReasonSql(
  includeDeposits = false,
): SQL<NeedsActionReason | null> {
  // The subquery names its own alias and raw columns: inside a relational
  // query drizzle rewrites every typed column to the root table's alias. A
  // plain select leaves typed columns unqualified, so a typed column of the
  // outer row stays outside a subquery whose table has a column of that name
  // (`id IN (SELECT ...)`): inside it, "id" would be the subquery's own.
  const depositReason = includeDeposits
    ? sql`
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.canceled_at IS NOT NULL AND d.refund_reviewed_at IS NULL
        AND (d.state = 'received' OR d.last_receipt_at IS NOT NULL)
    ) THEN 'deposit_refund_check'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.canceled_at IS NULL AND d.state <> 'voided'
        AND (d.handoff_state = 'edit_failed' OR d.store_sync_state = 'failed' AND d.state IN ('received','waived'))
    ) THEN 'deposit_discount_failed'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.canceled_at IS NULL AND d.handoff_state = 'reconciliation_required'
    ) THEN 'deposit_reconciliation_required'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.canceled_at IS NULL AND d.handoff_state IN ('manual_required','review_required')
    ) THEN 'deposit_cod_handoff_required'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.canceled_at IS NULL AND (d.state = 'receipt_received' OR
        (d.state IN ('requested','receipt_rejected') AND EXISTS (
          SELECT 1 FROM verification_deposit_receipts r
          WHERE r.org_id = d.org_id AND r.deposit_id = d.id AND r.state = 'failed'
            AND r.received_at = d.last_receipt_at)))
    ) THEN 'deposit_receipt_review'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d
      WHERE d.state IN ('requested','receipt_rejected') AND d.overdue_at IS NOT NULL AND d.canceled_at IS NULL
    ) THEN 'deposit_overdue'
    WHEN ${verifications.id} IN (
      SELECT d.verification_id FROM verification_deposits d WHERE d.state = 'request_failed'
    ) THEN 'deposit_request_failed'
  `
    : sql.empty();
  return sql<NeedsActionReason | null>`CASE
    WHEN EXISTS (
      SELECT 1 FROM ${orders} test_order
      WHERE test_order.id = ${verifications.orderId}
        AND (test_order.is_test = true OR test_order.external_order_id LIKE 'akeed-test-%')
    ) THEN NULL
    ${depositReason}
    WHEN ${verifications.id} IN (
      SELECT open_change_request.verification_id
      FROM verification_change_requests open_change_request
      WHERE open_change_request.status = 'open'
    ) THEN 'change_requested'
    WHEN ${verifications.id} IN (
      SELECT shipping_request.verification_id
      FROM verification_shipping_notifications shipping_request
      WHERE shipping_request.customer_reply IN ('reschedule', 'address')
        AND shipping_request.needs_action_resolved_at IS NULL
    ) THEN 'delivery_request'
    WHEN ${verifications.id} IN (
      SELECT shipping_unreachable.verification_id
      FROM verification_shipping_notifications shipping_unreachable
      WHERE shipping_unreachable.status = 'failed'
        AND shipping_unreachable.reason_code IN ('no_phone', 'not_on_whatsapp')
        AND shipping_unreachable.needs_action_resolved_at IS NULL
    ) THEN 'shipping_not_reachable'
    WHEN ${verifications.status} = 'canceled'
      AND ${verifications.cancellationSource} = ${AUTOMATIC_CANCELLATION_SOURCE}
      AND ${verifications.id} IN (
        SELECT late_auto_cancel.verification_id
        FROM verification_auto_cancellations late_auto_cancel
        WHERE late_auto_cancel.late_reply_at IS NOT NULL
      )
      THEN 'late_reply_after_auto_cancel'
    WHEN ${verifications.status} = 'on_hold' THEN 'possible_duplicate'
    WHEN ${verifications.status} = 'no_whatsapp' THEN 'no_whatsapp'
    WHEN ${verifications.status} = 'failed'
      AND ${verifications.metadata}->>'reason' = 'provider_delivery_failed'
      THEN 'delivery_failed'
    WHEN ${verifications.status} = 'failed' THEN 'send_failed'
    WHEN ${verifications.status} = 'no_reply'
      AND ${verifications.id} IN (
        SELECT failed_auto_cancel.verification_id
        FROM verification_auto_cancellations failed_auto_cancel
        WHERE failed_auto_cancel.status = 'failed'
      )
      THEN 'auto_cancel_failed'
    WHEN ${verifications.status} = 'no_reply'
      AND ${verifications.followUpSentAt} IS NOT NULL
      THEN 'no_reply_after_follow_up'
    WHEN ${verifications.status} = 'no_reply'
      AND ${verifications.readAt} IS NOT NULL
      THEN 'read_no_reply'
    WHEN ${verifications.status} = 'no_reply' THEN 'no_reply'
    ELSE NULL
  END`;
}
