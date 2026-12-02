-- Outbound webhooks: one HTTPS endpoint per organization that receives a
-- signed event when a customer confirms or cancels an order on WhatsApp.
--
-- "outbound_webhook_endpoints" holds the endpoint. The signing secret is only
-- stored encrypted ("v1:" envelope). After a rotation the previous secret
-- stays usable until "previous_secret_expires_at", so receivers can switch
-- without dropping events.
--
-- "outbound_webhook_events" is both the outbox and the delivery record. A row
-- is written in the same transaction as the customer's answer, so an answer
-- that commits always has its event and a rolled-back one never does. The
-- unique "dedupe_key" (type, verification, confirmation cycle) makes a repeated
-- WhatsApp webhook leave one event. An organization without an enabled,
-- subscribed endpoint gets no rows at all.
--
-- API-only tables: RLS is on, members have no grants, the service role
-- manages them.
--
-- "orders"."source_reference" keeps the order reference exactly as the
-- order API received it, before it is normalized into "external_order_id",
-- so a webhook can hand the integrator back their own id. NULL for every
-- existing order and for other channels.
--
-- Rollback: deploy the previous release and run:
--   DROP TABLE IF EXISTS "outbound_webhook_events";
--   DROP TABLE IF EXISTS "outbound_webhook_endpoints";
--   ALTER TABLE "orders" DROP COLUMN IF EXISTS "source_reference";

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "source_reference" text;--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_source_reference_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_source_reference_check" CHECK ("source_reference" IS NULL OR char_length("source_reference") BETWEEN 1 AND 255) NOT VALID;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "outbound_webhook_endpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL,
  "url" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "events" text[] NOT NULL,
  "signing_secret_encrypted" text NOT NULL,
  "secret_last4" text NOT NULL,
  "secret_rotated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "previous_secret_encrypted" text,
  "previous_secret_expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "outbound_webhook_endpoints_org_id_key" UNIQUE ("org_id"),
  CONSTRAINT "outbound_webhook_endpoints_id_org_key" UNIQUE ("id", "org_id"),
  CONSTRAINT "outbound_webhook_endpoints_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE,
  CONSTRAINT "outbound_webhook_endpoints_url_check" CHECK (char_length("url") <= 2048 AND "url" LIKE 'https://%'),
  CONSTRAINT "outbound_webhook_endpoints_events_check" CHECK (cardinality("events") BETWEEN 1 AND 2 AND "events" <@ ARRAY['order.confirmed', 'order.canceled']::text[]),
  CONSTRAINT "outbound_webhook_endpoints_secret_check" CHECK ("signing_secret_encrypted" LIKE 'v1:%' AND "secret_last4" ~ '^[A-Za-z0-9_-]{4}$'),
  CONSTRAINT "outbound_webhook_endpoints_previous_secret_check" CHECK (("previous_secret_encrypted" IS NULL) = ("previous_secret_expires_at" IS NULL) AND ("previous_secret_encrypted" IS NULL OR "previous_secret_encrypted" LIKE 'v1:%'))
);--> statement-breakpoint
ALTER TABLE "outbound_webhook_endpoints" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "outbound_webhook_endpoints" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages outbound webhook endpoints" ON "outbound_webhook_endpoints";--> statement-breakpoint
CREATE POLICY "Service role manages outbound webhook endpoints" ON "outbound_webhook_endpoints" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "outbound_webhook_events" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" uuid NOT NULL,
  "endpoint_id" uuid NOT NULL,
  "type" text NOT NULL,
  "verification_id" uuid,
  "order_id" uuid,
  "dedupe_key" text,
  "payload" jsonb NOT NULL,
  "state" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now(),
  "lease_until" timestamp with time zone,
  "last_attempt_at" timestamp with time zone,
  "last_status_code" integer,
  "last_error_code" text,
  "delivered_at" timestamp with time zone,
  "expires_at" timestamp with time zone DEFAULT (now() + interval '24 hours') NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "outbound_webhook_events_dedupe_key_key" UNIQUE ("dedupe_key"),
  CONSTRAINT "outbound_webhook_events_endpoint_fkey" FOREIGN KEY ("endpoint_id", "org_id") REFERENCES "outbound_webhook_endpoints"("id", "org_id") ON DELETE CASCADE,
  CONSTRAINT "outbound_webhook_events_verification_fkey" FOREIGN KEY ("verification_id", "org_id") REFERENCES "verifications"("id", "org_id") ON DELETE CASCADE,
  CONSTRAINT "outbound_webhook_events_id_check" CHECK ("id" ~ '^evt_[0-9a-f]{32}$'),
  CONSTRAINT "outbound_webhook_events_type_check" CHECK ("type" IN ('order.confirmed', 'order.canceled', 'webhook.test')),
  CONSTRAINT "outbound_webhook_events_order_check" CHECK (("type" = 'webhook.test') = ("verification_id" IS NULL) AND ("verification_id" IS NULL) = ("order_id" IS NULL) AND ("verification_id" IS NULL) = ("dedupe_key" IS NULL)),
  CONSTRAINT "outbound_webhook_events_state_check" CHECK ("state" IN ('pending', 'delivering', 'delivered', 'failed', 'skipped')),
  CONSTRAINT "outbound_webhook_events_attempts_check" CHECK ("attempts" BETWEEN 0 AND 100),
  CONSTRAINT "outbound_webhook_events_status_code_check" CHECK ("last_status_code" IS NULL OR "last_status_code" BETWEEN 100 AND 599),
  CONSTRAINT "outbound_webhook_events_error_code_check" CHECK ("last_error_code" IS NULL OR "last_error_code" ~ '^[a-z0-9_]{1,64}$')
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_outbound_webhook_events_due" ON "outbound_webhook_events" USING btree ("next_attempt_at") WHERE "state" IN ('pending', 'delivering');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_outbound_webhook_events_org_created" ON "outbound_webhook_events" USING btree ("org_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_outbound_webhook_events_created" ON "outbound_webhook_events" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "outbound_webhook_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "outbound_webhook_events" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages outbound webhook events" ON "outbound_webhook_events";--> statement-breakpoint
CREATE POLICY "Service role manages outbound webhook events" ON "outbound_webhook_events" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
