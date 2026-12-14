-- Read-only preview of the Pro and Scale country allowances.
--
-- Compares the former flat allowances for Shopify Pro (`pro`) and Scale
-- (`business`) with the current country policy. For a stored period, compare
-- latest_period_limit with new_limit to preview a change to its allowance.
--
-- Keep the two settings below in step with `billing-plan.ts`:
--   cutoff = PRO_SCALE_ALLOWANCE_EFFECTIVE_AT
--   the country lists = BASIC_ALLOWANCE_COUNTRIES and SCALE_EXTENDED_ALLOWANCE
--   in basic-allowance-countries.ts
--
-- Outcomes:
--   raised           the store gets more messages than today (low-cost country)
--   kept by floor    the country allowance is lower, the old one is kept
--   unchanged        same number as today
--   CHECK            activated after the cutoff (so no floor) but the stored
--                    activation is in the future: a trial-anchored period. Move
--                    the cutoff past `max_future_anchor` or the store drops.
WITH settings AS (
  SELECT '2026-12-09T00:00:00Z'::timestamptz AS cutoff
),
stores AS (
  SELECT
    i.id,
    i.org_id,
    i.platform_store_url,
    i.billing_plan_id::text AS plan,
    i.billing_status,
    i.billing_activated_at,
    CASE
      WHEN upper(btrim(i.allowance_country_code)) ~ '^[A-Z]{2}$'
        THEN upper(btrim(i.allowance_country_code))
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+20%' THEN 'EG'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+90%' THEN 'TR'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+91%' THEN 'IN'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+57%' THEN 'CO'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+52%' THEN 'MX'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+213%' THEN 'DZ'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+55%' THEN 'BR'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+964%' THEN 'IQ'
      WHEN btrim(i.merchant_whatsapp_phone) LIKE '+965%' THEN 'KW'
      WHEN btrim(i.merchant_whatsapp_phone) ~ '^[+][0-9]+$' THEN ''
      ELSE upper(btrim(i.country_code))
    END AS country
  FROM integrations i
  WHERE i.platform_type = 'shopify'
    AND i.billing_plan_id::text IN ('pro', 'business')
),
grouped AS (
  SELECT
    s.*,
    CASE
      WHEN s.country IN ('EG', 'TR', 'IN', 'CO', 'MX', 'DZ', 'BR', 'IQ') THEN 'low'
      WHEN s.country IN ('KW') THEN 'expensive'
      ELSE 'default'
    END AS country_group,
    (s.billing_activated_at IS NOT NULL
      AND s.billing_activated_at < (SELECT cutoff FROM settings)) AS grandfathered
  FROM stores s
),
priced AS (
  SELECT
    g.*,
    CASE g.plan WHEN 'pro' THEN 1000 ELSE 2500 END AS old_limit,
    CASE g.plan
      WHEN 'pro' THEN CASE g.country_group WHEN 'low' THEN 1500 WHEN 'expensive' THEN 400 ELSE 800 END
      ELSE CASE
        WHEN g.country IN ('EG', 'TR', 'IN', 'CO', 'DZ') THEN 4000
        WHEN g.country_group = 'low' THEN 3000
        WHEN g.country_group = 'expensive' THEN 1000
        ELSE 2000
      END
    END AS country_limit
  FROM grouped g
),
latest_usage AS (
  SELECT DISTINCT ON (u.integration_id)
    u.integration_id, u.period_start, u.included_limit, u.consumed_count
  FROM integration_monthly_usage u
  JOIN priced p ON p.id = u.integration_id
  ORDER BY u.integration_id, u.period_start DESC
)
SELECT
  p.platform_store_url,
  p.plan,
  p.billing_status,
  p.billing_activated_at,
  NULLIF(p.country, '') AS country,
  p.country_group,
  p.grandfathered,
  p.old_limit,
  p.country_limit,
  CASE WHEN p.grandfathered THEN greatest(p.country_limit, p.old_limit) ELSE p.country_limit END AS new_limit,
  CASE
    WHEN NOT p.grandfathered AND p.billing_activated_at > now() THEN 'CHECK'
    WHEN (CASE WHEN p.grandfathered THEN greatest(p.country_limit, p.old_limit) ELSE p.country_limit END) > p.old_limit THEN 'raised'
    WHEN (CASE WHEN p.grandfathered THEN greatest(p.country_limit, p.old_limit) ELSE p.country_limit END) < p.old_limit THEN 'LOWER'
    WHEN p.country_limit < p.old_limit THEN 'kept by floor'
    ELSE 'unchanged'
  END AS outcome,
  lu.period_start AS latest_period_start,
  lu.included_limit AS latest_period_limit,
  lu.consumed_count AS latest_period_consumed,
  max(p.billing_activated_at) FILTER (WHERE p.billing_activated_at > now()) OVER () AS max_future_anchor
FROM priced p
LEFT JOIN latest_usage lu ON lu.integration_id = p.id
ORDER BY outcome, p.plan, p.country_group, p.platform_store_url;
-- A store marked LOWER would lose messages: it was activated after the cutoff.
-- Before the release that means the cutoff is too early; move it later.
