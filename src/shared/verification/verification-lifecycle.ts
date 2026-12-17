import type { VerificationStatus } from '../interfaces/verification.interface';

/**
 * Platform-neutral verification lifecycle vocabulary.
 *
 * Every guard, projection and retry decision in the verification core reads
 * these lists. They were previously re-declared in five places (two SQL
 * builders, two service-level `Set` literals and an inline `||` chain) and had
 * already diverged. Import from here instead of restating them.
 */

/**
 * Statuses that must never be overwritten once reached. A customer's confirm
 * or cancel reply is the final word on a verification. `awaiting_deposit` is
 * a customer's confirm too: no send, receipt or later answer changes it; only
 * the deposit flow does.
 */
export const TERMINAL_STATUSES: VerificationStatus[] = [
  'confirmed',
  'canceled',
  'awaiting_deposit',
];

/**
 * Statuses a customer's confirm or cancel reply may still override: the
 * customer answered after all, so their answer wins.
 */
export const CUSTOMER_REPLY_OVERRIDABLE_STATUSES: VerificationStatus[] = [
  'no_reply',
  'no_whatsapp',
];

/**
 * Statuses that webhook delivery/read/failed events must not overwrite.
 * A superset of {@link TERMINAL_STATUSES} that additionally stops a late
 * provider webhook from reverting a `no_reply` escalation or a `no_whatsapp`
 * classification. Customer button replies may still override both.
 */
export const WEBHOOK_PROTECTED_STATUSES: VerificationStatus[] = [
  ...TERMINAL_STATUSES,
  ...CUSTOMER_REPLY_OVERRIDABLE_STATUSES,
];

/**
 * `metadata.reason` of a verification closed because its store uninstalled
 * Akeed (`failed` if nothing was sent, `expired` if it was awaiting a reply).
 * Deliberately absent from {@link RETRYABLE_VERIFICATION_REASONS} and
 * {@link BLOCKED_EVENT_REASONS}: after a reinstall these rows stay closed, so
 * an old order never sends.
 */
export const STORE_UNINSTALLED_REASON = 'store_uninstalled';

/** Open statuses an uninstall closes as `failed`: nothing was sent yet. */
export const UNINSTALL_UNSENT_STATUSES: VerificationStatus[] = [
  'pending',
  'blocked',
  'on_hold',
];

/** Open statuses an uninstall closes as `expired`: sent, awaiting a reply. */
export const UNINSTALL_AWAITING_REPLY_STATUSES: VerificationStatus[] = [
  'sent',
  'delivered',
  'read',
];

/**
 * `metadata.reason` values on a `failed` verification that a merchant may
 * retry. Each represents a condition the merchant can resolve (top up the
 * plan, reactivate the source, settle billing) rather than a permanent defect.
 */
export const RETRYABLE_VERIFICATION_REASONS = [
  'plan_limit_reached',
  'integration_inactive',
  'billing_not_active',
  'provider_not_accepted',
  'provider_delivery_failed',
  // The provider call threw or returned no message id, so nothing proves a
  // message went out. Omitting this stranded the row permanently: merchant
  // retry and event redelivery both match `metadata.reason` against this list,
  // so a `failed`/`provider_outcome_unknown` verification could never be
  // reopened. The `last_sent_at IS NULL` guard on
  // `reopenRetryableInitialFailure` is what stops a send that *did* reach the
  // provider from being repeated.
  'provider_outcome_unknown',
  // Legacy: accounts used to wait for staff approval. Rows blocked that way are
  // still persisted and must stay reopenable now that every account is active.
  'standalone_approval_required',
  'STANDALONE_APPROVAL_REQUIRED',
  'CREDIT_ACCOUNT_NOT_PROVISIONED',
  'CREDIT_ACCOUNT_SUSPENDED',
  'CREDIT_DEBT_OUTSTANDING',
  'INSUFFICIENT_CREDITS',
  'PAYMENT_PENDING_RECONCILIATION',
  // No template could be sent for the customer's language: the
  // selected one and the language default were both unavailable. Nothing was
  // sent and no usage was taken, so a retry once a template is back is safe.
  'template_unavailable',
  // A blocked order that waited too long for capacity, so recovery left it to
  // the merchant. Nothing was sent.
  'capacity_block_stale',
] as const;

/**
 * `webhook_events.last_error` values that mean the order was accepted but the
 * verification was withheld for a resolvable reason, so the event can be
 * re-dispatched once the merchant fixes the cause.
 */
export const BLOCKED_EVENT_REASONS = [
  'integration_inactive',
  'billing_not_active',
  'plan_limit_reached',
  'auto_verify_disabled',
  'onboarding_incomplete',
  // Legacy staff-approval reasons, kept so old blocked events can re-dispatch.
  'standalone_approval_required',
  'STANDALONE_APPROVAL_REQUIRED',
  'CREDIT_ACCOUNT_NOT_PROVISIONED',
  'CREDIT_ACCOUNT_SUSPENDED',
  'CREDIT_DEBT_OUTSTANDING',
  'INSUFFICIENT_CREDITS',
  'PAYMENT_PENDING_RECONCILIATION',
] as const;

/**
 * Skip reasons returned by the send path that should project the verification
 * to `failed` rather than leaving it `pending`.
 */
export const SEND_FAILURE_REASONS = [
  'integration_inactive',
  'billing_not_active',
  'missing_linked_integration',
  'source_identity_mismatch',
  'CREDIT_ACCOUNT_NOT_PROVISIONED',
  'CREDIT_ACCOUNT_SUSPENDED',
  'CREDIT_DEBT_OUTSTANDING',
  'INSUFFICIENT_CREDITS',
  'PAYMENT_PENDING_RECONCILIATION',
  // Recorded so the merchant sees why nothing was sent, rather than a row
  // left `pending` with no reason.
  'template_unavailable',
] as const;

/** Statuses at which the automation pipeline stops scheduling further work. */
export const AUTOMATION_FINAL_STATUSES: VerificationStatus[] = [
  ...TERMINAL_STATUSES,
  'failed',
  'expired',
  'no_reply',
  // The customer number cannot receive WhatsApp messages, so a reminder or
  // escalation would only fail again.
  'no_whatsapp',
  // Nothing was sent: there is no message to remind about or escalate, and a
  // blocked order must never run out to no-reply. Recovery sends it later.
  'blocked',
  // A possible duplicate waits for the merchant; nothing was sent.
  'on_hold',
];

export function isTerminalStatus(
  status: string | null | undefined,
): status is 'confirmed' | 'canceled' | 'awaiting_deposit' {
  return (
    status === 'confirmed' ||
    status === 'canceled' ||
    status === 'awaiting_deposit'
  );
}

export function isRetryableVerificationReason(
  reason: string | null | undefined,
): boolean {
  return (
    reason != null &&
    (RETRYABLE_VERIFICATION_REASONS as readonly string[]).includes(reason)
  );
}

export function isBlockedEventReason(
  reason: string | null | undefined,
): boolean {
  return (
    reason != null &&
    (BLOCKED_EVENT_REASONS as readonly string[]).includes(reason)
  );
}

export function isSendFailureReason(
  reason: string | null | undefined,
): boolean {
  return (
    reason != null &&
    (SEND_FAILURE_REASONS as readonly string[]).includes(reason)
  );
}
