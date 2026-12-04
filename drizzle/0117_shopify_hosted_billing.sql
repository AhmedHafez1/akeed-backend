ALTER TABLE "public"."integrations"
  ADD COLUMN "shopify_shop_gid" text,
  ADD COLUMN "shopify_hosted_billing" boolean NOT NULL DEFAULT false,
  ADD COLUMN "shopify_hosted_checkout_pending" boolean NOT NULL DEFAULT false,
  ADD COLUMN "shopify_hosted_plan_handle" text,
  ADD COLUMN "shopify_hosted_cycle_start_at" timestamptz,
  ADD COLUMN "shopify_hosted_cycle_end_at" timestamptz,
  ADD COLUMN "shopify_hosted_trial_ends_at" timestamptz,
  ADD COLUMN "shopify_hosted_pending_plan_handle" text,
  ADD COLUMN "shopify_hosted_pending_at" timestamptz,
  ADD COLUMN "shopify_hosted_cancel_at" timestamptz,
  ADD COLUMN "shopify_hosted_observed_at" timestamptz;
