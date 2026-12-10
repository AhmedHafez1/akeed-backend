ALTER TABLE integrations
  ADD COLUMN IF NOT EXISTS customer_cancellation_mode text NOT NULL DEFAULT 'tag_order'
    CHECK (customer_cancellation_mode IN ('tag_order', 'cancel_in_shopify')),
  ADD COLUMN IF NOT EXISTS customer_cancellation_revision integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE verification_customer_cancellations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  integration_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE,
  verification_id uuid NOT NULL,
  revision integer NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'submitted', 'verified', 'failed', 'stopped')),
  reason text,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  FOREIGN KEY (integration_id, org_id) REFERENCES integrations (id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (order_id, org_id) REFERENCES orders (id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (verification_id, org_id) REFERENCES verifications (id, org_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX verification_customer_cancellations_due_idx
  ON verification_customer_cancellations (next_check_at)
  WHERE status IN ('queued', 'submitted');
--> statement-breakpoint
CREATE INDEX verification_customer_cancellations_org_idx
  ON verification_customer_cancellations (org_id, verification_id);
--> statement-breakpoint
ALTER TABLE verification_customer_cancellations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "Service role manages customer cancellations"
  ON verification_customer_cancellations TO service_role USING (true) WITH CHECK (true);
