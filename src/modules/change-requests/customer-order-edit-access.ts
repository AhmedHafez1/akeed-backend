import { createHmac, timingSafeEqual } from 'node:crypto';

export const ORDER_EDIT_LINK_LIFETIME_MS = 15 * 60_000;
export const ORDER_EDIT_AWAITING_REPLY = ['sent', 'delivered', 'read'] as const;
const TOKEN_NAMESPACE = 'customer-order-editor-v1';
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const FORMAT = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`);

function signature(id: string, key: string): string {
  return createHmac('sha256', key)
    .update(`${TOKEN_NAMESPACE}:${id}`)
    .digest('base64url');
}

export function signOrderEditLink(id: string, key: string): string {
  return `${id}.${signature(id, key)}`;
}

export function readOrderEditLink(token: string, key: string): string | null {
  const match = FORMAT.exec(token);
  if (!match) return null;
  const [, id, signed] = match;
  return timingSafeEqual(Buffer.from(signed), Buffer.from(signature(id, key)))
    ? id
    : null;
}
