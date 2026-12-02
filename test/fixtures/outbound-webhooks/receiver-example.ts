// The receiver shown in the merchant help page "Webhooks". It is kept here
// and run by the outbound webhooks contract suite against real deliveries,
// so the documented code is known to accept what Akeed sends.
//
// --- guide: verify ---
import { createHmac, timingSafeEqual } from 'node:crypto';

export type VerifyResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'missing_header' | 'stale_timestamp' | 'bad_signature';
    };

/**
 * Checks an Akeed webhook. `rawBody` must be the exact bytes received,
 * before any JSON parsing.
 */
export function verifyAkeedWebhook(input: {
  rawBody: string | Buffer;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): VerifyResult {
  const { timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader)
    return { ok: false, reason: 'missing_header' };

  const timestamp = Number(timestampHeader);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    !Number.isInteger(timestamp) ||
    Math.abs(now - timestamp) > (input.toleranceSeconds ?? 300)
  )
    return { ok: false, reason: 'stale_timestamp' };

  const expected = createHmac('sha256', input.secret)
    .update(`${timestampHeader}.`)
    .update(input.rawBody)
    .digest();

  // During a secret rotation the header carries two signatures.
  const matches = signatureHeader.split(',').some((part) => {
    const [scheme, hex] = part.trim().split('=');
    if (scheme !== 'v1' || !/^[0-9a-f]{64}$/.test(hex ?? '')) return false;
    return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
  });
  return matches ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
// --- end guide: verify ---
