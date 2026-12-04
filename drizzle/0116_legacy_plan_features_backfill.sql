-- Shopify plans now unlock features: Starter keeps confirmation and the
-- reminder, Basic adds thank-you messages, COD deposits and the merchant's own
-- number, and Pro adds shipping notifications. A Shopify Starter store keeps
-- whatever it had switched on before this release while it stays on Starter.
-- The list is recorded once here and never grows.
UPDATE "public"."integrations" i
SET "legacy_plan_features" = ARRAY_REMOVE(ARRAY[
  CASE WHEN i."acknowledgment_enabled" THEN 'thank_you' END,
  CASE WHEN i."shipping_notifications_enabled" THEN 'shipping' END,
  CASE WHEN EXISTS (
    SELECT 1 FROM "public"."integration_deposit_settings" d
    WHERE d."integration_id" = i."id" AND d."enabled"
  ) THEN 'deposits' END,
  CASE WHEN EXISTS (
    SELECT 1 FROM "public"."whatsapp_connections" c
    WHERE c."org_id" = i."org_id" AND c."state" <> 'disconnected'
  ) THEN 'own_number' END
]::text[], NULL)
WHERE i."platform_type" = 'shopify'
  AND COALESCE(i."billing_plan_id"::text, 'starter') = 'starter'
  AND i."legacy_plan_features" = '{}'::text[];
