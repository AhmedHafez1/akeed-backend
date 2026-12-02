import {
  OUTBOUND_WEBHOOK_MAX_ATTEMPTS,
  OUTBOUND_WEBHOOK_MAX_BACKOFF_MS,
  backoffMs,
  decideAttempt,
  parseRetryAfterMs,
} from './outbound-webhook-delivery.policy';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const fresh = { attemptsMade: 1, expiresAt: NOW + 24 * 3600_000, now: NOW };
const half = () => 0.5;

describe('outbound webhook delivery policy', () => {
  it.each([200, 201, 204, 299])('treats %i as delivered', (status) => {
    expect(decideAttempt({ kind: 'response', status }, fresh)).toEqual({
      state: 'delivered',
      statusCode: status,
    });
  });

  it.each([408, 429, 500, 502, 503, 504])('retries HTTP %i', (status) => {
    expect(
      decideAttempt({ kind: 'response', status }, fresh, half),
    ).toMatchObject({
      state: 'pending',
      statusCode: status,
      errorCode: `http_${status}`,
    });
  });

  it.each([400, 401, 403, 404, 410, 422])(
    'gives up on HTTP %i at once',
    (status) => {
      expect(decideAttempt({ kind: 'response', status }, fresh)).toEqual({
        state: 'failed',
        statusCode: status,
        errorCode: `http_${status}`,
      });
    },
  );

  it.each(['timeout', 'network', 'tls_failed'])(
    'retries a %s error',
    (code) => {
      expect(decideAttempt({ kind: 'error', code }, fresh, half)).toMatchObject(
        {
          state: 'pending',
          statusCode: null,
          errorCode: code,
        },
      );
    },
  );

  it.each([
    'redirect',
    'address_not_public',
    'invalid_url',
    'https_required',
    'secret_unavailable',
  ])('gives up on a %s error at once', (code) => {
    expect(decideAttempt({ kind: 'error', code }, fresh)).toEqual({
      state: 'failed',
      statusCode: null,
      errorCode: code,
    });
  });

  it('fails once the attempts are used up', () => {
    expect(
      decideAttempt(
        { kind: 'response', status: 503 },
        { ...fresh, attemptsMade: OUTBOUND_WEBHOOK_MAX_ATTEMPTS },
      ),
    ).toEqual({ state: 'failed', statusCode: 503, errorCode: 'http_503' });
  });

  it('fails instead of scheduling a retry past the expiry', () => {
    expect(
      decideAttempt(
        { kind: 'error', code: 'timeout' },
        { ...fresh, expiresAt: NOW + 500 },
        half,
      ),
    ).toEqual({ state: 'failed', statusCode: null, errorCode: 'timeout' });
  });

  it('honors Retry-After within the cap', () => {
    expect(
      decideAttempt(
        { kind: 'response', status: 429, retryAfter: '120' },
        fresh,
      ),
    ).toMatchObject({ state: 'pending', delayMs: 120_000 });
    expect(parseRetryAfterMs('999999', NOW)).toBe(
      OUTBOUND_WEBHOOK_MAX_BACKOFF_MS,
    );
    expect(parseRetryAfterMs(new Date(NOW + 90_000).toUTCString(), NOW)).toBe(
      90_000,
    );
    expect(parseRetryAfterMs('soon', NOW)).toBeNull();
    expect(parseRetryAfterMs(undefined, NOW)).toBeNull();
    expect(parseRetryAfterMs('0', NOW)).toBe(1000);
  });

  it('backs off exponentially with full jitter under a cap', () => {
    expect(backoffMs(1, () => 1)).toBe(30_000);
    expect(backoffMs(2, () => 1)).toBe(60_000);
    expect(backoffMs(4, () => 1)).toBe(240_000);
    expect(backoffMs(20, () => 1)).toBe(OUTBOUND_WEBHOOK_MAX_BACKOFF_MS);
    expect(backoffMs(3, () => 0)).toBe(1000);
    for (let i = 0; i < 50; i += 1) {
      const delay = backoffMs(3);
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(120_000);
    }
  });
});
