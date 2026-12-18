-- These tables are used only by the backend. Members and visitors have no
-- access: RLS stays on, and the only policy is for the service role.
DO $$
DECLARE
  table_name text;
  policy_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'commerce_outcome_syncs',
    'credit_model_notices',
    'customer_messages',
    'easyorders_connections',
    'easyorders_pending_installs',
    'meta_webhook_events',
    'users',
    'verification_sender_attempts',
    'whatsapp_connect_tickets',
    'whatsapp_connections',
    'woocommerce_connections',
    'woocommerce_pending_installs'
  ] LOOP
    IF to_regclass(format('"public".%I', table_name)) IS NULL THEN
      CONTINUE;
    END IF;
    policy_name := format('Service role manages %s', replace(table_name, '_', ' '));
    EXECUTE format('ALTER TABLE "public".%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I ON "public".%I', policy_name, table_name);
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format(
        'CREATE POLICY %I ON "public".%I AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true)',
        policy_name, table_name);
    END IF;
  END LOOP;

  -- users kept the default grants to visitors and members; nothing reads it
  -- through the Data API.
  IF to_regclass('"public".users') IS NOT NULL THEN
    REVOKE ALL ON "public".users FROM PUBLIC;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
      REVOKE ALL ON "public".users FROM anon;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
      REVOKE ALL ON "public".users FROM authenticated;
    END IF;
  END IF;
END $$;
