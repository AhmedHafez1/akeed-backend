-- What a phone's customer history keeps after its stores are deleted: hashed
-- counts only. No store, order, amount, currency or timestamp finer than a
-- month, and no foreign keys, so deleting a store never touches it.
CREATE TABLE IF NOT EXISTS customer_phone_archive (
  phone_hash text PRIMARY KEY
    CONSTRAINT customer_phone_archive_hash_check CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  phone_country char(2),
  orders integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_orders_check CHECK (orders >= 0),
  confirmed integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_confirmed_check CHECK (confirmed >= 0),
  canceled_by_customer integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_canceled_by_customer_check CHECK (canceled_by_customer >= 0),
  canceled_other integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_canceled_other_check CHECK (canceled_other >= 0),
  no_reply integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_no_reply_check CHECK (no_reply >= 0),
  no_whatsapp integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_no_whatsapp_check CHECK (no_whatsapp >= 0),
  delivered integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_delivered_check CHECK (delivered >= 0),
  stores integer NOT NULL DEFAULT 0 CONSTRAINT customer_phone_archive_stores_check CHECK (stores >= 0),
  first_seen_month date NOT NULL,
  last_seen_month date NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_phone_archive_months_check CHECK (
    extract(day FROM first_seen_month) = 1
    AND extract(day FROM last_seen_month) = 1
    AND first_seen_month <= last_seen_month)
);
--> statement-breakpoint
ALTER TABLE customer_phone_archive ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages customer phone archive" ON customer_phone_archive;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE POLICY "Service role manages customer phone archive"
      ON customer_phone_archive AS PERMISSIVE FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;
END $$;
