-- Basic's Akeed-number allowance follows the merchant's country (400 in
-- low-cost markets, 300 elsewhere). The country is
-- stamped once and never rewritten, so a merchant who edits their WhatsApp
-- number later keeps the allowance they subscribed with.
--
-- Backfill for Shopify stores with no stamp yet: the merchant's WhatsApp
-- number decides, for the calling codes Akeed's stores use. With no number
-- the Shopify shop country is used. A number with any other calling code is
-- left unstamped: the application reads it with the full phone library and
-- stamps it at the next plan activation.
--
-- Egyptian Basic stores move from 300 to 400 in their current period: only
-- the limit changes, never the counters or the period dates, so each store
-- gains exactly 100 messages. Later sends rewrite the limit from the plan
-- config anyway; this makes it visible straight away.
--
-- Both statements only touch rows not yet migrated, so running the file again
-- changes nothing.
--
-- Rollback: deploy the previous release. Its plan config rewrites the limit to
-- 300 on the next send, with the counters kept. The column is inert without
-- it; drop it with
--   ALTER TABLE "integrations" DROP COLUMN IF EXISTS "allowance_country_code";
ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "allowance_country_code" varchar(2);
--> statement-breakpoint
DO $$ BEGIN
  -- Databases built from a partial migration list may lack the phone or shop
  -- country columns; there is nothing to stamp from there.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'integrations'
      AND column_name = 'merchant_whatsapp_phone'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'integrations'
      AND column_name = 'country_code'
  ) THEN
    UPDATE "integrations"
    SET "allowance_country_code" = CASE
      WHEN "merchant_whatsapp_phone" LIKE '+20%' THEN 'EG'
      WHEN "merchant_whatsapp_phone" LIKE '+212%' THEN 'MA'
      WHEN "merchant_whatsapp_phone" LIKE '+213%' THEN 'DZ'
      WHEN "merchant_whatsapp_phone" LIKE '+221%' THEN 'SN'
      WHEN "merchant_whatsapp_phone" LIKE '+90%' THEN 'TR'
      WHEN "merchant_whatsapp_phone" LIKE '+91%' THEN 'IN'
      WHEN "merchant_whatsapp_phone" LIKE '+92%' THEN 'PK'
      WHEN "merchant_whatsapp_phone" LIKE '+966%' THEN 'SA'
      WHEN "merchant_whatsapp_phone" LIKE '+971%' THEN 'AE'
      WHEN "merchant_whatsapp_phone" LIKE '+52%' THEN 'MX'
      WHEN "merchant_whatsapp_phone" LIKE '+56%' THEN 'CL'
      WHEN "merchant_whatsapp_phone" LIKE '+57%' THEN 'CO'
      WHEN NULLIF(btrim("merchant_whatsapp_phone"), '') IS NULL
        AND "country_code" ~ '^[A-Za-z]{2}$' THEN upper("country_code")
      ELSE NULL
    END
    WHERE "platform_type" = 'shopify'
      AND "allowance_country_code" IS NULL;
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('integration_monthly_usage') IS NOT NULL THEN
    UPDATE "integration_monthly_usage" AS u
    SET "included_limit" = 400, "updated_at" = now()
    FROM "integrations" AS i
    WHERE u."integration_id" = i."id"
      AND i."platform_type" = 'shopify'
      AND i."billing_plan_id"::text = 'basic'
      AND i."allowance_country_code" = 'EG'
      AND u."included_limit" = 300
      AND u."period_start" > (now() AT TIME ZONE 'UTC')::date - 30
      AND u."period_start" = (
        SELECT max(latest."period_start")
        FROM "integration_monthly_usage" AS latest
        WHERE latest."integration_id" = u."integration_id"
      );
  END IF;
END $$;
