import type { CustomerReplyIntent } from '../verification/customer-reply-intent';

/** Version of the event envelope and `data` shape. Bump on breaking change. */
export const OUTBOUND_WEBHOOK_API_VERSION = '1';

/** Event types a merchant can subscribe to. */
export const OUTBOUND_WEBHOOK_EVENT_TYPES = [
  'order.confirmed',
  'order.canceled',
] as const;

export type OutboundWebhookEventType =
  (typeof OUTBOUND_WEBHOOK_EVENT_TYPES)[number];

/** Sent only by the merchant's "Send test" action; never subscribed to. */
export const OUTBOUND_WEBHOOK_TEST_EVENT_TYPE = 'webhook.test';

export function isOutboundWebhookEventType(
  value: unknown,
): value is OutboundWebhookEventType {
  return (
    typeof value === 'string' &&
    (OUTBOUND_WEBHOOK_EVENT_TYPES as readonly string[]).includes(value)
  );
}

export function orderOutcomeEventType(
  intent: CustomerReplyIntent,
): OutboundWebhookEventType {
  return intent === 'confirmed' ? 'order.confirmed' : 'order.canceled';
}

/** The `data` of an `order.confirmed` / `order.canceled` event. */
export interface OrderOutcomeEventData {
  orderId: string;
  verificationId: string;
  externalOrderId: string;
  orderNumber: string | null;
  status: CustomerReplyIntent;
  source: 'customer';
  respondedAt: string;
}

export interface OutboundWebhookEnvelope<TData = unknown> {
  id: string;
  type: OutboundWebhookEventType | typeof OUTBOUND_WEBHOOK_TEST_EVENT_TYPE;
  apiVersion: typeof OUTBOUND_WEBHOOK_API_VERSION;
  createdAt: string;
  data: TData;
}
