-- How each real order ended, per customer phone, kept for a later risk score.
-- The phone is stored only as a keyed hash. The rows go with their order or
-- confirmation, so a store or organization delete removes them too.
CREATE TABLE IF NOT EXISTS customer_order_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  integration_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE,
  verification_id uuid NOT NULL UNIQUE,
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  phone_country char(2),
  order_total numeric,
  order_currency text,
  order_created_at timestamptz NOT NULL,
  verification_created_at timestamptz NOT NULL,
  status text NOT NULL,
  confirmation_source text,
  cancellation_source text,
  confirmed_at timestamptz,
  canceled_at timestamptz,
  no_reply_at timestamptz,
  no_whatsapp_at timestamptz,
  shipped_at timestamptz,
  store_canceled_at timestamptz,
  deposit_state text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_order_outcomes_order_fkey FOREIGN KEY (order_id, org_id) REFERENCES orders (id, org_id) ON DELETE CASCADE,
  CONSTRAINT customer_order_outcomes_verification_fkey FOREIGN KEY (verification_id, org_id) REFERENCES verifications (id, org_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_order_outcomes_phone_idx ON customer_order_outcomes (phone_hash);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_order_outcomes_org_phone_idx ON customer_order_outcomes (org_id, phone_hash);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_order_outcomes_order_created_idx ON customer_order_outcomes (order_created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_order_outcomes_verification_created_idx ON customer_order_outcomes (verification_created_at);
--> statement-breakpoint
-- The sync reads confirmations in creation order from where it stopped.
CREATE INDEX IF NOT EXISTS idx_verifications_created_id ON verifications (created_at, id);
--> statement-breakpoint
ALTER TABLE customer_order_outcomes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages customer order outcomes" ON customer_order_outcomes;
--> statement-breakpoint
CREATE POLICY "Service role manages customer order outcomes"
  ON customer_order_outcomes TO service_role USING (true) WITH CHECK (true);
