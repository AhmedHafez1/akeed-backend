-- Hashes of merchants' own numbers. A phone listed here never counts in
-- another store's customer history. A daily job adds hashes and never removes
-- one.
CREATE TABLE IF NOT EXISTS customer_phone_exclusions (
  phone_hash text PRIMARY KEY
    CONSTRAINT customer_phone_exclusions_hash_check CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  source text NOT NULL
    CONSTRAINT customer_phone_exclusions_source_check CHECK (source IN ('merchant_whatsapp_phone', 'shop_phone')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE customer_phone_exclusions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages customer phone exclusions" ON customer_phone_exclusions;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE POLICY "Service role manages customer phone exclusions"
      ON customer_phone_exclusions AS PERMISSIVE FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;
END $$;
--> statement-breakpoint
-- Staff-only: a store whose orders never count in other stores' history.
ALTER TABLE integrations
  ADD COLUMN IF NOT EXISTS network_excluded boolean NOT NULL DEFAULT false;
