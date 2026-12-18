-- The monitoring views are internal triage views, read from the Supabase
-- dashboard and by the service role only. They live in the internal schema,
-- which the Data API does not expose: query them as internal.<view>.
CREATE SCHEMA IF NOT EXISTS internal;--> statement-breakpoint
DO $$
DECLARE
  role_name text;
  view_name text;
BEGIN
  REVOKE ALL ON SCHEMA internal FROM PUBLIC;
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA internal FROM %I', role_name);
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA internal TO service_role;
  END IF;

  FOREACH view_name IN ARRAY ARRAY[
    'merchant_billing_health',
    'webhook_processing_health',
    'failed_webhook_events',
    'verification_send_failures',
    'webhook_dispatch_health'
  ] LOOP
    IF to_regclass(format('public.%I', view_name)) IS NOT NULL THEN
      EXECUTE format('ALTER VIEW "public".%I SET SCHEMA internal', view_name);
    END IF;
    IF to_regclass(format('internal.%I', view_name)) IS NOT NULL THEN
      -- Read with the caller's rights, so table grants and RLS apply.
      EXECUTE format('ALTER VIEW internal.%I SET (security_invoker = true)', view_name);
      EXECUTE format('REVOKE ALL ON internal.%I FROM PUBLIC', view_name);
      FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON internal.%I FROM %I', view_name, role_name);
        END IF;
      END LOOP;
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE format('GRANT SELECT ON internal.%I TO service_role', view_name);
      END IF;
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- RLS policies for signed-in members call get_user_org_id(). It only reads the
-- request's JWT claims, so it needs no elevated rights and no anonymous access.
DO $$
BEGIN
  IF to_regprocedure('public.get_user_org_id()') IS NOT NULL THEN
    ALTER FUNCTION "public".get_user_org_id() SECURITY INVOKER;
    REVOKE EXECUTE ON FUNCTION "public".get_user_org_id() FROM PUBLIC;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
      REVOKE EXECUTE ON FUNCTION "public".get_user_org_id() FROM anon;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
      GRANT EXECUTE ON FUNCTION "public".get_user_org_id() TO authenticated;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
      GRANT EXECUTE ON FUNCTION "public".get_user_org_id() TO service_role;
    END IF;
  END IF;
END $$;--> statement-breakpoint
-- A fixed search_path stops a caller's own schemas from changing which
-- objects these functions resolve. The bodies are unchanged.
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.get_user_org_id()',
    'public.update_updated_at_column()',
    'public.custom_access_token_hook(jsonb)',
    'public.protect_dispatch_billing()',
    'public.protect_credit_history()',
    'public.protect_payment_purchase_terms()',
    'public.guard_credit_account_version()',
    'public.guard_credit_reservation()',
    'public.guard_credit_ledger_source()',
    'public.protect_dispatch_accounting_identity()',
    'public.protect_order_import_attestation()',
    'public.guard_shopify_overage_charge()',
    'public.block_shopify_overage_truncate()',
    'public.enqueue_deposit_receipt_deletion()',
    'public.guard_dispatch_generation()'
  ] LOOP
    IF to_regprocedure(fn) IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = "public", pg_temp', fn);
    END IF;
  END LOOP;
END $$;
