import { sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database.provider';
import { SYNTHETIC_TEST_ORDER_ID_PREFIX } from '../../../shared/commerce/synthetic-order';
import type { CustomerReplyIntent } from '../../../shared/verification/customer-reply-intent';
import {
  OUTBOUND_WEBHOOK_API_VERSION,
  orderOutcomeEventType,
} from '../../../shared/outbound-webhooks/outbound-webhook-events';

type Transaction = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

/**
 * Writes the outbound webhook event for a customer's saved answer, inside the
 * caller's transaction, so the event commits or rolls back with the answer.
 *
 * One statement, and a no-op unless every condition holds:
 * - the verification now holds this answer and its source is the customer;
 * - the order is not a synthetic test send;
 * - the organization has an enabled endpoint subscribed to the event type.
 *
 * The dedupe key (type, verification, confirmation cycle) makes a repeated
 * WhatsApp webhook, or a retry that finishes a saved answer, add nothing.
 * Returns the new event id, or null when nothing was written.
 */
export async function insertOrderOutcomeWebhookEvent(
  tx: Transaction,
  input: { verificationId: string; intent: CustomerReplyIntent },
): Promise<string | null> {
  const type = orderOutcomeEventType(input.intent);
  const sourceColumn =
    input.intent === 'confirmed'
      ? sql.raw('v.confirmation_source')
      : sql.raw('v.cancellation_source');
  const rows = await tx.execute<{ id: string }>(sql`
    WITH src AS (
      SELECT
        'evt_' || replace(gen_random_uuid()::text, '-', '') AS event_id,
        v.id AS verification_id,
        v.org_id,
        v.confirmation_cycle,
        v.customer_action_at,
        o.id AS order_id,
        -- The integrator's own reference: as the order API received it, else
        -- the merchant's reference for an Akeed-normalized identity (ref:),
        -- else the store platform's order id.
        COALESCE(
          o.source_reference,
          CASE WHEN o.external_order_id LIKE 'ref:%' THEN o.order_number
               ELSE o.external_order_id END
        ) AS external_order_id,
        o.order_number,
        e.id AS endpoint_id
      FROM verifications v
      JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
      JOIN outbound_webhook_endpoints e ON e.org_id = v.org_id
      WHERE v.id = ${input.verificationId}
        AND v.status = ${input.intent}
        AND ${sourceColumn} = 'customer'
        AND o.is_test = false
        AND o.external_order_id NOT LIKE ${SYNTHETIC_TEST_ORDER_ID_PREFIX + '%'}
        AND e.enabled = true
        AND e.events @> ARRAY[${type}]::text[]
    )
    INSERT INTO outbound_webhook_events
      (id, org_id, endpoint_id, type, verification_id, order_id, dedupe_key, payload)
    SELECT
      src.event_id,
      src.org_id,
      src.endpoint_id,
      ${type},
      src.verification_id,
      src.order_id,
      ${type} || ':' || src.verification_id::text || ':' || src.confirmation_cycle::text,
      jsonb_build_object(
        'id', src.event_id,
        'type', ${type}::text,
        'apiVersion', ${OUTBOUND_WEBHOOK_API_VERSION}::text,
        'createdAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'data', jsonb_build_object(
          'orderId', src.order_id,
          'verificationId', src.verification_id,
          'externalOrderId', src.external_order_id,
          'orderNumber', src.order_number,
          'status', ${input.intent}::text,
          'source', 'customer',
          'respondedAt', to_char(COALESCE(src.customer_action_at, now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
      )
    FROM src
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `);
  return rows[0]?.id ?? null;
}
