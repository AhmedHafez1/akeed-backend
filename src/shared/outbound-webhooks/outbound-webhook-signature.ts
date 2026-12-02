import { createHmac, randomBytes, randomUUID } from 'crypto';

/**
 * Signing of outbound webhook requests.
 *
 *   signed content = `${timestamp}.${rawBody}`
 *   signature      = lowercase hex of HMAC-SHA256(secret, signed content)
 *   header         = `v1=<signature>` (several, comma-separated, while a
 *                    rotated secret is still valid)
 *
 * `timestamp` is Unix seconds, the same value sent in `X-Akeed-Timestamp`.
 * The secret is used as the UTF-8 bytes of the whole string, `whsec_` included.
 * The merchant guide documents exactly this; change both together.
 */

export const SIGNATURE_SCHEME = 'v1';
export const SIGNING_SECRET_PREFIX = 'whsec_';

/** `whsec_` + 32 random bytes, base64url. */
export function generateSigningSecret(): string {
  return SIGNING_SECRET_PREFIX + randomBytes(32).toString('base64url');
}

/** The last 4 characters, shown to the merchant to recognise the secret. */
export function signingSecretLast4(secret: string): string {
  return secret.slice(-4);
}

export function generateEventId(): string {
  return 'evt_' + randomUUID().replace(/-/g, '');
}

export function computeSignature(
  secret: string,
  timestamp: number,
  rawBody: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

/** The `X-Akeed-Signature` value: the current secret first. */
export function buildSignatureHeader(
  secrets: readonly string[],
  timestamp: number,
  rawBody: string,
): string {
  return secrets
    .map(
      (secret) =>
        `${SIGNATURE_SCHEME}=${computeSignature(secret, timestamp, rawBody)}`,
    )
    .join(',');
}
