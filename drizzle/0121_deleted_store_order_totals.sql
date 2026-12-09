-- Order totals of stores whose data was deleted (uninstall retention, shop/redact,
-- admin delete), so the public order counts never go down when a store leaves.
-- Counts only: no store, organization or customer identifiers.
CREATE TABLE deleted_store_order_totals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  orders_count integer NOT NULL,
  confirmed_count integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deleted_store_order_totals_counts_check
    CHECK (orders_count >= 0 AND confirmed_count >= 0)
);
--> statement-breakpoint
ALTER TABLE deleted_store_order_totals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON deleted_store_order_totals FROM PUBLIC, anon, authenticated;
CREATE POLICY "Service role manages deleted store order totals" ON deleted_store_order_totals TO service_role USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Stores deleted before this table existed, as one starting figure (owner's estimate).
INSERT INTO deleted_store_order_totals (orders_count, confirmed_count, recorded_at)
VALUES (3000, 0, '2026-12-09T00:00:00Z');
