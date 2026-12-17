/**
 * BullMQ queue for customer history. One repeating SYNC job adds the
 * confirmations not recorded yet (this is also the backfill of past orders)
 * and refreshes the outcome of recent ones.
 */
export const CUSTOMER_HISTORY_QUEUE = 'customer-history-sync';

export const CUSTOMER_HISTORY_SYNC_JOB = 'customer-history.sync';
export const CUSTOMER_HISTORY_SYNC_SCHEDULER = 'customer-history-sync';
export const CUSTOMER_HISTORY_SYNC_EVERY_MS = 5 * 60_000;

/** Confirmations read and hashed per batch. */
export const CUSTOMER_HISTORY_BATCH = 1_000;
/** Batches one run adds before it refreshes and stops. */
export const CUSTOMER_HISTORY_BATCHES_PER_RUN = 10;
