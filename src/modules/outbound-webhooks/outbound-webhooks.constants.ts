/**
 * BullMQ queue for outbound webhook delivery.
 *
 * The `outbound_webhook_events` row is the truth. Jobs carry no event: each
 * one claims whatever rows are due, so a lost or repeated job loses or
 * repeats nothing. The repeating sweep is the guarantee; a kick after a
 * customer answer only makes delivery prompt.
 */
export const OUTBOUND_WEBHOOK_QUEUE = 'outbound-webhooks';

export const OUTBOUND_WEBHOOK_DELIVER_JOB = 'outbound-webhooks.deliver-due';
export const OUTBOUND_WEBHOOK_PURGE_JOB = 'outbound-webhooks.purge';

export const OUTBOUND_WEBHOOK_SWEEP_SCHEDULER = 'outbound-webhooks-sweep';
export const OUTBOUND_WEBHOOK_PURGE_SCHEDULER = 'outbound-webhooks-purge';

export const OUTBOUND_WEBHOOK_SWEEP_EVERY_MS = 30_000;
export const OUTBOUND_WEBHOOK_PURGE_EVERY_MS = 24 * 60 * 60 * 1000;

/** Rows one run claims; the next run takes the rest. */
export const OUTBOUND_WEBHOOK_CLAIM_BATCH = 20;

/** Restricted HTTP client used for merchant endpoints. */
export const OUTBOUND_WEBHOOK_HTTP = Symbol('OUTBOUND_WEBHOOK_HTTP');
/** DNS lookup used to check an endpoint URL when it is saved. */
export const OUTBOUND_WEBHOOK_LOOKUP = Symbol('OUTBOUND_WEBHOOK_LOOKUP');
