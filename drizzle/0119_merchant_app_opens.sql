-- One row per store per UTC day the merchant opened Akeed, so staff can tell
-- stores that use the app from stores that only rely on order tags.
CREATE TABLE merchant_app_open_days (
  integration_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day date NOT NULL,
  last_opened_at timestamptz NOT NULL,
  PRIMARY KEY (integration_id, day),
  CONSTRAINT merchant_app_open_days_integration_id_fkey
    FOREIGN KEY (integration_id, org_id) REFERENCES integrations(id, org_id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE merchant_app_open_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON merchant_app_open_days FROM PUBLIC, anon, authenticated;
CREATE POLICY "Service role manages merchant app opens" ON merchant_app_open_days TO service_role USING (true) WITH CHECK (true);
