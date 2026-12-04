-- Lite plan and plan feature locks.
--
-- Adds the Lite plan between Starter and Basic. The new enum value is not used
-- anywhere in this migration: Postgres refuses to use a value added in the
-- same transaction.
--
-- legacy_plan_features lists the plan features a Shopify Starter store had
-- switched on when plan locks started; 0116 fills it.
ALTER TYPE "public"."integration_billing_plan_id" ADD VALUE IF NOT EXISTS 'lite' BEFORE 'basic';
--> statement-breakpoint
ALTER TABLE "public"."integrations"
  ADD COLUMN IF NOT EXISTS "legacy_plan_features" text[] DEFAULT '{}'::text[] NOT NULL;
