import { CUSTOMER_SERVICE_WINDOW_MS } from './message-texts.types';

/** The longest reply a merchant can type. */
export const MERCHANT_REPLY_MAX_LENGTH = 1000;

/** Replies one order can send in a rolling day. */
export const MERCHANT_REPLY_DAILY_LIMIT = 30;

/** How long a reply is kept: the same as the customer's messages. */
export const MERCHANT_REPLY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type MerchantReplyStatus =
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'unknown';

/** The reply as it will be stored and sent, or null when it cannot be sent. */
export function normalizeMerchantReply(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  const text = body.replace(/\r\n?/g, '\n').trim();
  if (!text || [...text].length > MERCHANT_REPLY_MAX_LENGTH) return null;
  return text;
}

/**
 * WhatsApp's customer service window: free text can reach the customer only
 * within 24 hours of their last message to that number.
 */
export function merchantReplyWindow(
  lastCustomerMessageAt: string | null | undefined,
  now: number,
): { open: boolean; closesAt: string | null } {
  const received = lastCustomerMessageAt
    ? Date.parse(lastCustomerMessageAt)
    : NaN;
  if (!Number.isFinite(received)) return { open: false, closesAt: null };
  const closes = received + CUSTOMER_SERVICE_WINDOW_MS;
  return { open: now < closes, closesAt: new Date(closes).toISOString() };
}

/**
 * What the customer receives. Akeed's number is shared by every store, so a
 * reply sent from it names the store first. A store's own number is already
 * the store's, so the reply goes as typed.
 */
export function outgoingMerchantReply(
  body: string,
  sender: 'akeed_system' | 'merchant_own',
  storeName: string | null | undefined,
): string {
  const store = storeName?.trim();
  return sender === 'akeed_system' && store ? `${store}: ${body}` : body;
}

/** A reply's status, read from its dispatch. */
export function merchantReplyStatus(dispatch: {
  state: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
}): MerchantReplyStatus {
  if (dispatch.failedAt || dispatch.state === 'rejected') return 'failed';
  if (dispatch.readAt) return 'read';
  if (dispatch.deliveredAt) return 'delivered';
  if (dispatch.state === 'accepted') return 'sent';
  if (dispatch.state === 'outcome_unknown') return 'unknown';
  return 'sending';
}
