-- What one refused cash-on-delivery order costs the store (shipping out and
-- back), as the merchant set it on the dashboard's money saved card.
--
-- * "integrations"."refused_order_cost" and "refused_order_cost_currency":
--   both empty until the merchant sets them; the card then uses a default
--   for the currency of the store's latest orders. Set together or not at all.
--
-- Rollback: deploy the previous release, then run:
--   ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_refused_order_cost_check";
--   ALTER TABLE "integrations" DROP COLUMN IF EXISTS "refused_order_cost";
--   ALTER TABLE "integrations" DROP COLUMN IF EXISTS "refused_order_cost_currency";

ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "refused_order_cost" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "refused_order_cost_currency" text;--> statement-breakpoint
ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_refused_order_cost_check";--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_refused_order_cost_check" CHECK (("refused_order_cost" IS NULL AND "refused_order_cost_currency" IS NULL) OR ("refused_order_cost" > 0 AND "refused_order_cost" <= 1000000 AND "refused_order_cost_currency" IS NOT NULL AND "refused_order_cost_currency" ~ '^[A-Z]{3}$'));
