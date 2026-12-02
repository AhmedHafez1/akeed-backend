/**
 * Pure rules for outbound webhook delivery: what an attempt's result means
 * and when to try again. No I/O, so every branch is unit-tested.
 */

export const OUTBOUND_WEBHOOK_MAX_ATTEMPTS = 8;
/** An event older than this is given up, whatever its attempts. */
export const OUTBOUND_WEBHOOK_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const OUTBOUND_WEBHOOK_BASE_BACKOFF_MS = 30_000;
export const OUTBOUND_WEBHOOK_MAX_BACKOFF_MS = 60 * 60 * 1000;
/** A claimed row nobody finished is free again after this. */
export const OUTBOUND_WEBHOOK_LEASE_MS = 2 * 60 * 1000;
export const OUTBOUND_WEBHOOK_TIMEOUT_MS = 10_000;
export const OUTBOUND_WEBHOOK_MAX_RESPONSE_BYTES = 16 * 1024;
/** Delivered, failed and skipped events are kept this long. */
export const OUTBOUND_WEBHOOK_RETENTION_DAYS = 30;

/** What one attempt produced. */
export type AttemptResult =
  | { kind: 'response'; status: number; retryAfter?: string }
  | { kind: 'error'; code: string };

export type AttemptDecision =
  | { state: 'delivered'; statusCode: number }
  | {
      state: 'pending';
      statusCode: number | null;
      errorCode: string;
      delayMs: number;
    }
  | { state: 'failed'; statusCode: number | null; errorCode: string };

/** Transport errors worth another try; anything else is permanent. */
const RETRYABLE_ERRORS = new Set(['timeout', 'network', 'tls_failed']);

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Exponential backoff with full jitter: random in [0, min(base·2^(n-1), cap)]. */
export function backoffMs(attemptsMade: number, random = Math.random): number {
  const ceiling = Math.min(
    OUTBOUND_WEBHOOK_BASE_BACKOFF_MS * 2 ** Math.max(attemptsMade - 1, 0),
    OUTBOUND_WEBHOOK_MAX_BACKOFF_MS,
  );
  // Never sooner than a second, so a burst cannot spin.
  return Math.max(1000, Math.floor(random() * ceiling));
}

/**
 * `Retry-After` as delay-seconds or an HTTP date, capped. Null when absent
 * or unreadable, so the normal backoff applies.
 */
export function parseRetryAfterMs(
  value: string | undefined,
  now: number,
): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d{1,10}$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    if (!Number.isFinite(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 1000), OUTBOUND_WEBHOOK_MAX_BACKOFF_MS);
}

/**
 * Decides an attempt's outcome. `attemptsMade` counts this attempt.
 * A retry that would land after the event's expiry is not scheduled.
 */
export function decideAttempt(
  result: AttemptResult,
  progress: { attemptsMade: number; expiresAt: number; now: number },
  random = Math.random,
): AttemptDecision {
  let statusCode: number | null = null;
  let errorCode: string;
  if (result.kind === 'response') {
    statusCode = result.status;
    if (result.status >= 200 && result.status < 300)
      return { state: 'delivered', statusCode: result.status };
    errorCode = `http_${result.status}`;
    if (!isRetryableStatus(result.status))
      return { state: 'failed', statusCode, errorCode };
  } else {
    errorCode = result.code;
    if (!RETRYABLE_ERRORS.has(result.code))
      return { state: 'failed', statusCode, errorCode };
  }
  if (progress.attemptsMade >= OUTBOUND_WEBHOOK_MAX_ATTEMPTS)
    return { state: 'failed', statusCode, errorCode };
  const delayMs =
    (result.kind === 'response'
      ? parseRetryAfterMs(result.retryAfter, progress.now)
      : null) ?? backoffMs(progress.attemptsMade, random);
  if (progress.now + delayMs >= progress.expiresAt)
    return { state: 'failed', statusCode, errorCode };
  return { state: 'pending', statusCode, errorCode, delayMs };
}
