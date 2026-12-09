-- Extra messages for Shopify stores: Akeed-number messages past the included
-- allowance, billed through Shopify's usage meter within a merchant cap that
-- Akeed owns. Additive only: no existing row changes and nothing is charged.

-- The period's extra messages sit beside its included usage, so one row lock
-- guards both the allowance and the cap.
ALTER TABLE "public"."integration_monthly_usage"
  ADD COLUMN IF NOT EXISTS overage_consumed integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overage_micros bigint NOT NULL DEFAULT 0;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "public"."integration_monthly_usage"
    ADD CONSTRAINT integration_monthly_usage_overage_check
    CHECK (overage_consumed >= 0 AND overage_micros >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint

-- Set from the Partner API: the active hosted subscription lists the
-- `extra-message` usage meter, so Shopify will bill extra messages.
ALTER TABLE "public"."integrations"
  ADD COLUMN IF NOT EXISTS shopify_hosted_usage_metered boolean NOT NULL DEFAULT false;--> statement-breakpoint

-- A dispatch charged as an extra message records the `overage` pool, one
-- message at a time.
ALTER TABLE "public"."verification_message_dispatches" DROP CONSTRAINT IF EXISTS "dispatch_billing_pool_check";--> statement-breakpoint
ALTER TABLE "public"."verification_message_dispatches" ADD CONSTRAINT "dispatch_billing_pool_check"
  CHECK (billing_pool IS NULL OR billing_pool IN ('credits', 'akeed', 'own_number', 'overage'));--> statement-breakpoint
ALTER TABLE "public"."verification_message_dispatches" DROP CONSTRAINT IF EXISTS "dispatch_billing_cost_check";--> statement-breakpoint
ALTER TABLE "public"."verification_message_dispatches" ADD CONSTRAINT "dispatch_billing_cost_check" CHECK (
  (billing_pool IS NULL AND billing_cost IS NULL)
  OR (billing_pool = 'credits' AND billing_cost IN (0, 1, 2))
  OR (billing_pool IN ('akeed', 'own_number') AND billing_cost >= 0)
  OR (billing_pool = 'overage' AND billing_cost = 1)
);--> statement-breakpoint

-- The merchant's choice: extra messages on or off, the cap, and the consent
-- that switched them on. Also stores "Maybe later" so the prompt stays quiet.
CREATE TABLE IF NOT EXISTS "public"."shopify_overage_authorizations" (
  integration_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'off',
  cap_micros bigint,
  consented_rate_micros bigint,
  consented_at timestamptz,
  consented_by_user_id uuid,
  disabled_at timestamptz,
  disabled_by_user_id uuid,
  prompt_dismissed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopify_overage_authorizations_integration_fkey
    FOREIGN KEY (integration_id, org_id) REFERENCES "public"."integrations" (id, org_id) ON DELETE CASCADE,
  CONSTRAINT shopify_overage_authorizations_status_check CHECK (status IN ('off', 'on')),
  CONSTRAINT shopify_overage_authorizations_cap_check CHECK (cap_micros IS NULL OR cap_micros > 0),
  CONSTRAINT shopify_overage_authorizations_consent_check CHECK (
    status = 'off' OR (cap_micros IS NOT NULL AND consented_at IS NOT NULL AND consented_rate_micros > 0)
  )
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shopify_overage_authorizations_org
  ON "public"."shopify_overage_authorizations" (org_id);--> statement-breakpoint

-- One row per extra message. Its terms never change and its status only moves
-- forward (reserved -> settled -> released, or reserved -> released). The
-- report columns track the Shopify App Events delivery of the charge and, when
-- a settled charge is later released, of its reversal.
CREATE TABLE IF NOT EXISTS "public"."shopify_overage_charges" (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id uuid NOT NULL,
  integration_id uuid NOT NULL,
  -- No FK: dispatches are deleted with their verification, the charge stays.
  dispatch_id uuid NOT NULL,
  period_start date NOT NULL,
  plan_id text NOT NULL,
  rate_micros bigint NOT NULL,
  amount_micros bigint NOT NULL,
  destination_country text,
  status text NOT NULL DEFAULT 'reserved',
  release_reason text,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  released_at timestamptz,
  report_status text NOT NULL DEFAULT 'not_due',
  report_due_at timestamptz,
  report_attempts integer NOT NULL DEFAULT 0,
  report_error_code text,
  reported_at timestamptz,
  report_key text NOT NULL,
  reversal_key text NOT NULL,
  reversed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopify_overage_charges_integration_fkey
    FOREIGN KEY (integration_id, org_id) REFERENCES "public"."integrations" (id, org_id) ON DELETE CASCADE,
  CONSTRAINT shopify_overage_charges_report_key_key UNIQUE (report_key),
  CONSTRAINT shopify_overage_charges_reversal_key_key UNIQUE (reversal_key),
  CONSTRAINT shopify_overage_charges_amount_check CHECK (rate_micros > 0 AND amount_micros = rate_micros),
  CONSTRAINT shopify_overage_charges_keys_check CHECK (char_length(report_key) <= 64 AND char_length(reversal_key) <= 64),
  CONSTRAINT shopify_overage_charges_country_check CHECK (destination_country IS NULL OR destination_country ~ '^[A-Z]{2}$'),
  CONSTRAINT shopify_overage_charges_status_check CHECK (status IN ('reserved', 'settled', 'released')),
  CONSTRAINT shopify_overage_charges_report_status_check CHECK (
    report_status IN ('not_due', 'pending', 'reported', 'failed', 'reversal_pending', 'reversed', 'absorbed')
  ),
  CONSTRAINT shopify_overage_charges_attempts_check CHECK (report_attempts >= 0),
  CONSTRAINT shopify_overage_charges_release_reason_check CHECK (release_reason IS NULL OR release_reason ~ '^[a-z0-9_]{1,80}$'),
  CONSTRAINT shopify_overage_charges_error_code_check CHECK (report_error_code IS NULL OR report_error_code ~ '^[a-z0-9_]{1,80}$')
);--> statement-breakpoint
-- At most one live charge per dispatch; a released charge frees the dispatch.
CREATE UNIQUE INDEX IF NOT EXISTS shopify_overage_charges_live_dispatch_idx
  ON "public"."shopify_overage_charges" (dispatch_id) WHERE status IN ('reserved', 'settled');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shopify_overage_charges_period
  ON "public"."shopify_overage_charges" (integration_id, period_start);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shopify_overage_charges_report_due
  ON "public"."shopify_overage_charges" (report_due_at)
  WHERE report_status IN ('pending', 'failed', 'reversal_pending');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shopify_overage_charges_org
  ON "public"."shopify_overage_charges" (org_id, created_at);--> statement-breakpoint

CREATE OR REPLACE FUNCTION "public".guard_shopify_overage_charge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Only the store-deletion cascade from integrations may remove a charge.
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Extra-message charges are kept' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.id, NEW.org_id, NEW.integration_id, NEW.dispatch_id, NEW.period_start, NEW.plan_id, NEW.rate_micros, NEW.amount_micros, NEW.report_key, NEW.reversal_key, NEW.reserved_at, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.integration_id, OLD.dispatch_id, OLD.period_start, OLD.plan_id, OLD.rate_micros, OLD.amount_micros, OLD.report_key, OLD.reversal_key, OLD.reserved_at, OLD.created_at) THEN
    RAISE EXCEPTION 'Extra-message charge terms are immutable' USING ERRCODE = '23514';
  END IF;
  IF (OLD.status = 'released' AND NEW.status <> 'released') OR (OLD.status = 'settled' AND NEW.status = 'reserved') THEN
    RAISE EXCEPTION 'Extra-message charge cannot return to a previous state' USING ERRCODE = '23514';
  END IF;
  IF OLD.report_status IN ('reported', 'reversal_pending', 'reversed') AND NEW.report_status IN ('not_due', 'pending', 'failed') THEN
    RAISE EXCEPTION 'A reported extra-message charge cannot be reported again' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS shopify_overage_charge_guard ON "public"."shopify_overage_charges";--> statement-breakpoint
CREATE TRIGGER shopify_overage_charge_guard BEFORE UPDATE OR DELETE ON "public"."shopify_overage_charges"
  FOR EACH ROW EXECUTE FUNCTION "public".guard_shopify_overage_charge();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public".block_shopify_overage_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Extra-message charges are kept' USING ERRCODE = '23514';
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS shopify_overage_charge_no_truncate ON "public"."shopify_overage_charges";--> statement-breakpoint
CREATE TRIGGER shopify_overage_charge_no_truncate BEFORE TRUNCATE ON "public"."shopify_overage_charges"
  FOR EACH STATEMENT EXECUTE FUNCTION "public".block_shopify_overage_truncate();--> statement-breakpoint

-- Estimated Meta cost per message, by destination country, for the admin
-- profitability view. '*' is the fallback for countries without a row.
-- Rates are edited by staff; a new effective date keeps history intact.
CREATE TABLE IF NOT EXISTS "public"."message_cost_rates" (
  country_code text NOT NULL,
  category text NOT NULL DEFAULT 'utility',
  cost_micros bigint NOT NULL,
  effective_from date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (country_code, category, effective_from),
  CONSTRAINT message_cost_rates_country_check CHECK (country_code = '*' OR country_code ~ '^[A-Z]{2}$'),
  CONSTRAINT message_cost_rates_category_check CHECK (category IN ('utility')),
  CONSTRAINT message_cost_rates_cost_check CHECK (cost_micros >= 0)
);--> statement-breakpoint

-- Extra-message notices, once per store per Akeed period like the plan ones.
ALTER TABLE "public"."usage_alerts" DROP CONSTRAINT IF EXISTS usage_alerts_kind_level_check;--> statement-breakpoint
ALTER TABLE "public"."usage_alerts" ADD CONSTRAINT usage_alerts_kind_level_check CHECK (
  (kind = 'plan_usage' AND level IN ('80', '95', '100'))
  OR (kind = 'credit_balance' AND level IN ('low', 'depleted'))
  OR (kind = 'overage' AND level IN ('started', 'cap_near', 'cap_reached', 'not_authorized'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS usage_alerts_overage_cycle_idx
  ON "public"."usage_alerts" (integration_id, kind, level, cycle_key) WHERE kind = 'overage';--> statement-breakpoint

ALTER TABLE "public"."shopify_overage_authorizations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "public"."shopify_overage_authorizations" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
CREATE POLICY "Service role manages overage authorizations" ON "public"."shopify_overage_authorizations" TO service_role USING (true) WITH CHECK (true);--> statement-breakpoint
ALTER TABLE "public"."shopify_overage_charges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "public"."shopify_overage_charges" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
CREATE POLICY "Service role manages overage charges" ON "public"."shopify_overage_charges" TO service_role USING (true) WITH CHECK (true);--> statement-breakpoint
ALTER TABLE "public"."message_cost_rates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "public"."message_cost_rates" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
CREATE POLICY "Service role manages message cost rates" ON "public"."message_cost_rates" TO service_role USING (true) WITH CHECK (true);
