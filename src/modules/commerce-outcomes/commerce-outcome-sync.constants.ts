/**
 * BullMQ queue for outcomes a store has not taken yet.
 *
 * The `commerce_outcome_syncs` row is the truth; a job only names the row to
 * try again. Only adapters that track synchronization ever produce one.
 */
export const COMMERCE_OUTCOME_SYNC_QUEUE_NAME = 'commerce-outcome-sync';

export const COMMERCE_OUTCOME_SYNC_JOB = 'commerce-outcome.sync';

/** Repeating backfill and drift repair of the unread-message marker. */
export const CUSTOMER_MESSAGE_MARKER_SWEEP_JOB =
  'customer-message-marker.sweep';
export const CUSTOMER_MESSAGE_MARKER_SWEEP_SCHEDULER =
  'customer-message-marker-sweep';
export const CUSTOMER_MESSAGE_MARKER_SWEEP_EVERY_MS = 10 * 60_000;

export interface CommerceOutcomeSyncJobPayload {
  syncId: string;
  orgId: string;
}
