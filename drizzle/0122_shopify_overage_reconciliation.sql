-- The last daily comparison of a store's extra messages with Shopify's meter
-- usage: how many Akeed reported for the Shopify cycle and how many Shopify
-- counted. Staff see a difference on the admin stores dashboard.
ALTER TABLE shopify_overage_authorizations
  ADD COLUMN reconciled_at timestamptz,
  ADD COLUMN reconcile_expected_quantity numeric,
  ADD COLUMN reconcile_shopify_quantity numeric;
