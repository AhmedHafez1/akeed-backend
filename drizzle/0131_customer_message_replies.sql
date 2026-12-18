ALTER TYPE verification_dispatch_kind ADD VALUE IF NOT EXISTS 'merchant_reply';
--> statement-breakpoint
ALTER TABLE IF EXISTS credit_reservations DROP CONSTRAINT IF EXISTS credit_reservations_kind_check;
--> statement-breakpoint
ALTER TABLE IF EXISTS credit_reservations ADD CONSTRAINT credit_reservations_kind_check
  CHECK (kind::text IN ('initial', 'follow_up', 'acknowledgment', 'change_acknowledgment', 'deposit_request', 'deposit_reply', 'order_edit_link', 'merchant_reply'));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS customer_message_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  verification_id uuid NOT NULL,
  author_user_id uuid,
  idempotency_key text NOT NULL,
  connection_id uuid,
  customer_phone text,
  body text,
  state text NOT NULL DEFAULT 'sending',
  dispatch_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  expires_at timestamptz NOT NULL,
  redacted_at timestamptz,
  CONSTRAINT customer_message_replies_verification_fkey FOREIGN KEY (verification_id, org_id)
    REFERENCES verifications (id, org_id) ON DELETE CASCADE,
  CONSTRAINT customer_message_replies_idempotency_key UNIQUE (org_id, idempotency_key),
  CONSTRAINT customer_message_replies_state_check CHECK (state IN ('sending', 'sent')),
  CONSTRAINT customer_message_replies_key_check CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  CONSTRAINT customer_message_replies_body_check CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 1000),
  CONSTRAINT customer_message_replies_redaction_check
    CHECK (redacted_at IS NULL OR (body IS NULL AND customer_phone IS NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_message_replies_verification_idx
  ON customer_message_replies (org_id, verification_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_message_replies_org_phone_idx ON customer_message_replies (org_id, customer_phone);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_message_replies_expiry_idx ON customer_message_replies (expires_at);
--> statement-breakpoint
ALTER TABLE customer_message_replies ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages customer message replies" ON customer_message_replies;
--> statement-breakpoint
CREATE POLICY "Service role manages customer message replies"
  ON customer_message_replies TO service_role USING (true) WITH CHECK (true);
--> statement-breakpoint
ALTER TABLE verification_message_dispatches
  ADD COLUMN IF NOT EXISTS merchant_reply_id uuid;
--> statement-breakpoint
ALTER TABLE verification_message_dispatches
  DROP CONSTRAINT IF EXISTS dispatch_merchant_reply_identity_check;
--> statement-breakpoint
ALTER TABLE verification_message_dispatches
  ADD CONSTRAINT dispatch_merchant_reply_identity_check
  CHECK ((kind::text = 'merchant_reply') = (merchant_reply_id IS NOT NULL));
--> statement-breakpoint
DROP INDEX IF EXISTS dispatch_one_active_generation;
--> statement-breakpoint
CREATE UNIQUE INDEX dispatch_one_active_generation
  ON verification_message_dispatches (verification_id, kind, confirmation_cycle)
  WHERE deposit_reply_service_message_id IS NULL AND merchant_reply_id IS NULL
    AND (state IN ('ready', 'sending', 'outcome_unknown') OR (state = 'accepted' AND failed_at IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_merchant_reply_once
  ON verification_message_dispatches (merchant_reply_id)
  WHERE merchant_reply_id IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_dispatch_generation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE preceding verification_message_dispatches%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.id, NEW.org_id, NEW.integration_id, NEW.verification_id, NEW.kind, NEW.generation, NEW.dispatch_key, NEW.deposit_reply_service_message_id, NEW.merchant_reply_id)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.integration_id, OLD.verification_id, OLD.kind, OLD.generation, OLD.dispatch_key, OLD.deposit_reply_service_message_id, OLD.merchant_reply_id) THEN
      RAISE EXCEPTION 'Dispatch identity is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Each reply represents a separate receipt or merchant decision.
  IF NEW.kind::text = 'deposit_reply' THEN
    IF NEW.fallback_for_dispatch_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM verification_service_messages s
      WHERE s.id = NEW.deposit_reply_service_message_id
        AND s.org_id = NEW.org_id AND s.verification_id = NEW.verification_id
        AND s.kind = 'deposit_reply' AND s.state = 'claimed'
    ) THEN
      RAISE EXCEPTION 'Deposit reply requires a matching service message claim' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Each merchant reply is its own message, never a retry of the one before.
  IF NEW.kind::text = 'merchant_reply' THEN
    IF NEW.fallback_for_dispatch_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM customer_message_replies r
      WHERE r.id = NEW.merchant_reply_id
        AND r.org_id = NEW.org_id AND r.verification_id = NEW.verification_id
        AND r.state = 'sending'
    ) THEN
      RAISE EXCEPTION 'Merchant reply requires a matching reply' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.generation > 1 THEN
    PERFORM 1 FROM verifications WHERE id = NEW.verification_id AND org_id = NEW.org_id FOR UPDATE;
    SELECT * INTO preceding FROM verification_message_dispatches WHERE verification_id = NEW.verification_id AND kind = NEW.kind AND generation = NEW.generation - 1 AND org_id = NEW.org_id FOR UPDATE;
    -- The first message of a later confirmation cycle (an updated confirmation,
    -- or that cycle's acknowledgment) is a new message, not a retry of the
    -- previous cycle's: it follows that cycle's accepted message and is charged
    -- as its own. Only the current cycle or the next one, and only once.
    IF FOUND AND NEW.confirmation_cycle > preceding.confirmation_cycle THEN
      IF NOT EXISTS (SELECT 1 FROM verifications v WHERE v.id = NEW.verification_id AND v.org_id = NEW.org_id AND NEW.confirmation_cycle BETWEEN v.confirmation_cycle AND v.confirmation_cycle + 1) THEN
        RAISE EXCEPTION 'Cycle message must belong to the current or next cycle' USING ERRCODE = '23514';
      END IF;
      IF EXISTS (SELECT 1 FROM verification_message_dispatches d WHERE d.verification_id = NEW.verification_id AND d.kind = NEW.kind AND d.confirmation_cycle >= NEW.confirmation_cycle) THEN
        RAISE EXCEPTION 'Cycle message already exists' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NOT FOUND OR NOT (preceding.state = 'rejected' OR (preceding.state = 'accepted' AND preceding.failed_at IS NOT NULL)) THEN
      RAISE EXCEPTION 'New generation requires confirmed preceding failure' USING ERRCODE = '23514';
    END IF;
    IF NEW.accounting_mode = 'periodic_plan' AND (NEW.fallback_for_dispatch_id IS DISTINCT FROM preceding.id OR preceding.sender_kind <> 'merchant_own' OR preceding.usage_reserved) THEN
      RAISE EXCEPTION 'Periodic generations require settled merchant sender fallback' USING ERRCODE = '23514';
    END IF;
    IF NEW.fallback_for_dispatch_id IS NOT NULL AND (NEW.fallback_for_dispatch_id IS DISTINCT FROM preceding.id OR NEW.sender_kind <> 'akeed_system' OR preceding.sender_kind <> 'merchant_own' OR preceding.sender_recovery_state <> 'fallback' OR preceding.usage_reserved) THEN
      RAISE EXCEPTION 'Invalid sender fallback generation' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM credit_reservations WHERE dispatch_id = preceding.id AND status <> 'released') THEN
      RAISE EXCEPTION 'Preceding credit reservation must be released' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM credit_ledger_entries consumed WHERE consumed.dispatch_id = preceding.id AND consumed.type = 'consumption' AND NOT EXISTS (SELECT 1 FROM credit_ledger_entries reversal WHERE reversal.source_ledger_entry_id = consumed.id AND reversal.type = 'failure_reversal')) THEN
      RAISE EXCEPTION 'Preceding credit consumption must be reversed' USING ERRCODE = '23514';
    END IF;
    IF preceding.accounting_mode = 'prepaid_credit' AND preceding.billing_pool = 'credits'
      AND preceding.billing_cost = 1 AND preceding.billing_refunded_at IS NULL THEN
      RAISE EXCEPTION 'Preceding own-number charge must be refunded' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
