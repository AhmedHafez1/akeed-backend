/**
 * What to do with one claimed extra-message charge. Shopify bills an event
 * only if its timestamp is inside the store's current billing cycle, and it
 * says so only in the Dev Dashboard logs, never in the response. So Akeed
 * decides from the cycle it stores: an event whose cycle has closed is never
 * sent, and Akeed keeps (absorbs) that cost.
 */

export interface ClaimedReport {
  reportStatus: 'pending' | 'reversal_pending';
  reportKey: string;
  reversalKey: string;
  /** When Meta accepted the send; the event's timestamp. */
  settledAt: string | null;
  /** Set once Shopify accepted the original event. */
  reportedAt: string | null;
  /** Attempts so far, this claim included. */
  reportAttempts: number;
}

export interface ReportStore {
  shopGid: string | null;
  cycleStartAt: string | null;
  cycleEndAt: string | null;
}

export interface ReportEvent {
  idempotencyKey: string;
  value: 1 | -1;
  timestamp: string;
}

export type ReportStep =
  | {
      kind: 'send';
      events: ReportEvent[];
      onSuccess: 'reported' | 'reversed';
    }
  | { kind: 'absorb'; code: 'period_closed' | 'reversal_unknown' }
  | {
      kind: 'hold';
      code: 'no_shop_gid' | 'cycle_unknown' | 'cycle_stale';
      retryInMs: number;
    };

const HOUR_MS = 60 * 60_000;

/** A pending report gives up after this many attempts and is marked failed. */
export const MAX_REPORT_ATTEMPTS = 24;

/** Wait before the next attempt: 1, 2, 4 … minutes, at most an hour. */
export function reportRetryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 6);
  return Math.min(60_000 * 2 ** exponent, HOUR_MS);
}

function within(at: string, start: string, end: string): boolean {
  const time = new Date(at).getTime();
  return time >= new Date(start).getTime() && time < new Date(end).getTime();
}

export function decideReportStep(
  charge: ClaimedReport,
  store: ReportStore,
  now: Date,
): ReportStep {
  if (!store.shopGid)
    return { kind: 'hold', code: 'no_shop_gid', retryInMs: HOUR_MS };
  if (!store.cycleStartAt || !store.cycleEndAt || !charge.settledAt)
    return { kind: 'hold', code: 'cycle_unknown', retryInMs: HOUR_MS };
  const nowIso = now.toISOString();
  // The stored cycle is behind Shopify's; the subscription sync renews it.
  if (now.getTime() >= new Date(store.cycleEndAt).getTime())
    return { kind: 'hold', code: 'cycle_stale', retryInMs: 15 * 60_000 };
  const original: ReportEvent = {
    idempotencyKey: charge.reportKey,
    value: 1,
    // Shopify wants ISO 8601; Postgres returns its own timestamp format.
    timestamp: new Date(charge.settledAt).toISOString(),
  };
  const inCycle = within(
    charge.settledAt,
    store.cycleStartAt,
    store.cycleEndAt,
  );

  if (charge.reportStatus === 'pending') {
    if (inCycle)
      return { kind: 'send', events: [original], onSuccess: 'reported' };
    if (new Date(charge.settledAt) < new Date(store.cycleStartAt))
      return { kind: 'absorb', code: 'period_closed' };
    // Sent after the stored cycle ended: wait for the sync to catch up.
    return { kind: 'hold', code: 'cycle_stale', retryInMs: 15 * 60_000 };
  }

  const reversal: ReportEvent = {
    idempotencyKey: charge.reversalKey,
    value: -1,
    timestamp: nowIso,
  };
  // Shopify confirmed the original: take it back in the current cycle.
  if (charge.reportedAt)
    return { kind: 'send', events: [reversal], onSuccess: 'reversed' };
  // An attempt went unanswered. Re-sending the original is a no-op if Shopify
  // has it and bills it if not, so the pair always nets to nothing.
  if (inCycle)
    return {
      kind: 'send',
      events: [original, reversal],
      onSuccess: 'reversed',
    };
  // Its cycle closed without an answer: whether Shopify billed it is unknown,
  // and reconciliation settles it rather than a guess.
  return { kind: 'absorb', code: 'reversal_unknown' };
}
