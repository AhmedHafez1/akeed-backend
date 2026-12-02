import {
  decryptToken,
  encryptToken,
} from '../../shared/utils/token-encryption.util';
import {
  generateSigningSecret,
  signingSecretLast4,
} from '../../shared/outbound-webhooks/outbound-webhook-signature';
import type { OutboundWebhookEndpointRow } from '../../infrastructure/database/repositories/outbound-webhooks.repository';

/** The `v1:` envelope `encryptToken` writes: version, IV, tag, ciphertext. */
const ENVELOPE = /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]*$/;

/** A new secret: the plaintext to show once, and what is stored. */
export function issueSigningSecret(encryptionKey: string): {
  plaintext: string;
  encrypted: string;
  last4: string;
} {
  const plaintext = generateSigningSecret();
  return {
    plaintext,
    encrypted: encryptToken(plaintext, encryptionKey),
    last4: signingSecretLast4(plaintext),
  };
}

/**
 * The plaintext of a stored secret, or null when it holds none that can be
 * used. `decryptToken` hands back what it cannot parse, so only a
 * well-formed envelope is decrypted and an unchanged result is refused.
 */
function readSecret(
  stored: string | null,
  encryptionKey: string,
): string | null {
  if (!stored || !ENVELOPE.test(stored)) return null;
  try {
    const plaintext = decryptToken(stored, encryptionKey);
    return plaintext && plaintext !== stored ? plaintext : null;
  } catch {
    return null;
  }
}

/**
 * The secrets to sign with, current first. The previous one is included
 * until its grace period ends. Empty when the current secret is unreadable.
 */
export function signingSecretsOf(
  endpoint: Pick<
    OutboundWebhookEndpointRow,
    | 'signingSecretEncrypted'
    | 'previousSecretEncrypted'
    | 'previousSecretExpiresAt'
  >,
  encryptionKey: string,
  now: number,
): string[] {
  const current = readSecret(endpoint.signingSecretEncrypted, encryptionKey);
  if (!current) return [];
  const previousValid =
    endpoint.previousSecretExpiresAt !== null &&
    Date.parse(endpoint.previousSecretExpiresAt) > now;
  const previous = previousValid
    ? readSecret(endpoint.previousSecretEncrypted, encryptionKey)
    : null;
  return previous ? [current, previous] : [current];
}
