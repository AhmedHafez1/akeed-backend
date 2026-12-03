ALTER TYPE verification_dispatch_kind ADD VALUE IF NOT EXISTS 'deposit_reply';
--> statement-breakpoint
ALTER TABLE IF EXISTS credit_reservations DROP CONSTRAINT IF EXISTS credit_reservations_kind_check;
ALTER TABLE IF EXISTS credit_reservations ADD CONSTRAINT credit_reservations_kind_check
  CHECK (kind::text IN ('initial','follow_up','acknowledgment','change_acknowledgment','deposit_request','deposit_reply'));
ALTER TABLE IF EXISTS verification_service_messages DROP CONSTRAINT IF EXISTS verification_service_messages_kind_check;
ALTER TABLE IF EXISTS verification_service_messages ADD CONSTRAINT verification_service_messages_kind_check
  CHECK (kind IN ('acknowledgment','nudge','shipping_acknowledgment','deposit_request','deposit_reply'));
ALTER TABLE IF EXISTS verification_service_messages
  ADD COLUMN IF NOT EXISTS event_key uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
  DROP CONSTRAINT IF EXISTS verification_service_messages_once_key,
  ADD CONSTRAINT verification_service_messages_once_key UNIQUE (verification_id, kind, confirmation_cycle, event_key);
ALTER TABLE IF EXISTS whatsapp_message_texts DROP CONSTRAINT IF EXISTS whatsapp_message_texts_purpose_check;
ALTER TABLE IF EXISTS whatsapp_message_texts ADD CONSTRAINT whatsapp_message_texts_purpose_check
  CHECK (purpose IN ('ack_confirmed','ack_canceled','unresolved_reply_nudge','fallback_customer_name','fallback_store_name','ack_shipping','deposit_request','deposit_receipt_ack','deposit_confirmed','deposit_receipt_rejected'));
--> statement-breakpoint
ALTER TABLE verification_message_dispatches
  ADD COLUMN IF NOT EXISTS deposit_reply_service_message_id uuid,
  ADD CONSTRAINT dispatch_deposit_reply_identity_check
  CHECK ((kind::text = 'deposit_reply') = (deposit_reply_service_message_id IS NOT NULL));
DROP INDEX IF EXISTS dispatch_one_active_generation;
CREATE UNIQUE INDEX dispatch_one_active_generation
  ON verification_message_dispatches (verification_id, kind, confirmation_cycle)
  WHERE deposit_reply_service_message_id IS NULL
    AND (state IN ('ready', 'sending', 'outcome_unknown') OR (state = 'accepted' AND failed_at IS NULL));
CREATE UNIQUE INDEX dispatch_deposit_reply_once
  ON verification_message_dispatches (deposit_reply_service_message_id)
  WHERE deposit_reply_service_message_id IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_dispatch_generation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE preceding verification_message_dispatches%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.id, NEW.org_id, NEW.integration_id, NEW.verification_id, NEW.kind, NEW.generation, NEW.dispatch_key, NEW.deposit_reply_service_message_id)
      IS DISTINCT FROM ROW(OLD.id, OLD.org_id, OLD.integration_id, OLD.verification_id, OLD.kind, OLD.generation, OLD.dispatch_key, OLD.deposit_reply_service_message_id) THEN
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
--> statement-breakpoint
DO $$ BEGIN
IF to_regclass('whatsapp_message_texts') IS NOT NULL THEN
INSERT INTO whatsapp_message_texts (purpose, language, style, body, is_active, updated_by)
VALUES
  ('deposit_receipt_ack', 'ar', 'default', 'وصلنا إيصال طلبك {{order}}. المتجر هيراجعه.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'ar', 'default', 'المتجر أكد استلام عربون طلبك {{order}}.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'ar', 'default', 'من فضلك ابعت إيصال جديد لطلبك {{order}} هنا.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_ack', 'en', 'default', 'We received the receipt for order {{order}}. The store will check it.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'en', 'default', 'The store confirmed the deposit for order {{order}}.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'en', 'default', 'Please send a new receipt for order {{order}} here.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_ack', 'ur', 'default', 'آرڈر {{order}} کی رسید مل گئی ہے۔ اسٹور اسے چیک کرے گا۔', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'ur', 'default', 'اسٹور نے آرڈر {{order}} کی پیشگی رقم کی تصدیق کر دی ہے۔', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'ur', 'default', 'براہِ کرم آرڈر {{order}} کی نئی رسید یہاں بھیجیں۔', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_ack', 'es', 'default', 'Recibimos el comprobante del pedido {{order}}. La tienda lo revisará.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'es', 'default', 'La tienda confirmó el depósito del pedido {{order}}.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'es', 'default', 'Envía aquí un nuevo comprobante del pedido {{order}}, por favor.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_ack', 'fr', 'default', 'Nous avons reçu le justificatif de la commande {{order}}. La boutique va le vérifier.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'fr', 'default', 'La boutique a confirmé l’acompte de la commande {{order}}.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'fr', 'default', 'Merci d’envoyer ici un nouveau justificatif pour la commande {{order}}.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_ack', 'tr', 'default', '{{order}} numaralı siparişin dekontunu aldık. Mağaza dekontu kontrol edecek.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_confirmed', 'tr', 'default', 'Mağaza {{order}} numaralı siparişin kaporasını onayladı.', true, '00000000-0000-0000-0000-000000000000'),
  ('deposit_receipt_rejected', 'tr', 'default', 'Lütfen {{order}} numaralı sipariş için yeni bir dekont gönderin.', true, '00000000-0000-0000-0000-000000000000')
ON CONFLICT (purpose, language, style) DO NOTHING;
UPDATE whatsapp_message_texts SET body = CASE language
  WHEN 'ar' THEN replace(body, 'الأوردر هيتلغي', 'الأوردر ممكن يتلغي')
  WHEN 'en' THEN replace(body, 'will be canceled', 'may be canceled')
  WHEN 'ur' THEN replace(body, 'منسوخ ہو جائے گا', 'منسوخ ہو سکتا ہے')
  WHEN 'es' THEN replace(body, 'se cancelará', 'podría cancelarse')
  WHEN 'fr' THEN replace(body, 'sera annulée', 'pourra être annulée')
  WHEN 'tr' THEN replace(body, 'iptal edilecektir', 'iptal edilebilir') ELSE body END
WHERE purpose = 'deposit_request';
END IF;
END $$;
--> statement-breakpoint
ALTER TABLE integration_deposit_settings
  ADD COLUMN auto_cancel_revision integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE verification_deposits
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD COLUMN overdue_at timestamptz,
  ADD COLUMN due_at timestamptz,
  ADD COLUMN first_receipt_at timestamptz,
  ADD COLUMN last_receipt_at timestamptz,
  ADD COLUMN refund_reviewed_at timestamptz,
  ADD COLUMN canceled_at timestamptz,
  ADD COLUMN cancel_claimed_at timestamptz,
  ADD COLUMN cancel_source text CHECK (cancel_source IN ('automatic', 'merchant', 'store')),
  ADD COLUMN cancel_operation_id text,
  ADD COLUMN auto_cancel_revision integer,
  ADD COLUMN last_outbound_reply text,
  ADD COLUMN balance jsonb,
  ADD COLUMN edit_attempt jsonb,
  ADD COLUMN handoff_state text,
  ADD COLUMN handoff_by text,
  ADD COLUMN handoff_at timestamptz,
  ADD COLUMN next_sync_at timestamptz,
  ADD COLUMN sync_lease_until timestamptz,
  ADD COLUMN remote_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN sync_attempts integer NOT NULL DEFAULT 0,
  ALTER COLUMN decided_by TYPE text,
  DROP CONSTRAINT verification_deposits_sync_check,
  ADD CONSTRAINT verification_deposits_sync_check
    CHECK (store_sync_state IN ('pending', 'synced', 'failed')
      AND (desired_store_tag IS NULL OR desired_store_tag IN ('waiting_for_deposit', 'receipt_to_review', 'deposit_not_paid', 'deposit_received'))),
  ADD CONSTRAINT verification_deposits_handoff_check
    CHECK (handoff_state IS NULL OR handoff_state IN ('pending', 'manual_required', 'edit_failed', 'review_required', 'reviewing', 'manual_confirmed', 'ready'));
--> statement-breakpoint
UPDATE verification_deposits
SET due_at = requested_at + make_interval(hours => overdue_hours)
WHERE state = 'requested' AND requested_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX idx_verification_deposits_due ON verification_deposits(due_at)
  WHERE due_at IS NOT NULL AND overdue_at IS NULL;
CREATE INDEX idx_verification_deposits_store_order ON verification_deposits(org_id, integration_id, order_id);
CREATE INDEX idx_verification_deposits_request_dispatch ON verification_deposits(request_dispatch_id)
  WHERE request_dispatch_id IS NOT NULL;
CREATE INDEX idx_verification_deposits_sync_due ON verification_deposits(next_sync_at, updated_at)
  WHERE store_sync_state = 'pending';
--> statement-breakpoint
CREATE TABLE verification_deposit_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  deposit_id uuid NOT NULL,
  provider_message_id text UNIQUE,
  media_id text,
  declared_mime text,
  declared_size integer,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'saved', 'failed', 'expired', 'redacted')),
  content_type text,
  failure_code text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ack_pending boolean NOT NULL DEFAULT false,
  FOREIGN KEY (deposit_id, org_id) REFERENCES verification_deposits(id, org_id) ON DELETE CASCADE
);
CREATE INDEX idx_deposit_receipts_latest ON verification_deposit_receipts(org_id, deposit_id, received_at DESC, id DESC);
CREATE INDEX idx_deposit_receipts_pending ON verification_deposit_receipts(next_attempt_at) WHERE state = 'pending';
CREATE INDEX idx_deposit_receipts_expiration ON verification_deposit_receipts(expires_at) WHERE state IN ('pending', 'saved', 'failed');
--> statement-breakpoint
CREATE TABLE verification_deposit_receipt_deletions (
  receipt_id uuid PRIMARY KEY,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_deposit_receipt_deletions_due ON verification_deposit_receipt_deletions(next_attempt_at);
--> statement-breakpoint
CREATE FUNCTION enqueue_deposit_receipt_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO verification_deposit_receipt_deletions (receipt_id, next_attempt_at)
    VALUES (OLD.id, CASE WHEN OLD.state = 'pending' AND OLD.attempts > 0
      THEN greatest(now(), OLD.next_attempt_at) ELSE now() END)
    ON CONFLICT (receipt_id) DO UPDATE SET next_attempt_at = greatest(
      verification_deposit_receipt_deletions.next_attempt_at, EXCLUDED.next_attempt_at);
  ELSIF NEW.state IN ('expired', 'redacted') AND OLD.state <> NEW.state THEN
    INSERT INTO verification_deposit_receipt_deletions (receipt_id, next_attempt_at)
    VALUES (OLD.id, CASE WHEN OLD.state = 'pending' AND OLD.attempts > 0
      THEN greatest(now(), OLD.next_attempt_at) ELSE now() END)
    ON CONFLICT (receipt_id) DO UPDATE SET next_attempt_at = greatest(
      verification_deposit_receipt_deletions.next_attempt_at, EXCLUDED.next_attempt_at);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER enqueue_deposit_receipt_deletion AFTER UPDATE OF state OR DELETE
ON verification_deposit_receipts FOR EACH ROW EXECUTE FUNCTION enqueue_deposit_receipt_deletion();
--> statement-breakpoint
CREATE TABLE verification_deposit_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  deposit_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  action text NOT NULL,
  actor_id text NOT NULL,
  expected_revision integer NOT NULL,
  balance jsonb,
  reply_pending boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deposit_id, idempotency_key),
  FOREIGN KEY (deposit_id, org_id) REFERENCES verification_deposits(id, org_id) ON DELETE CASCADE
);
CREATE INDEX idx_deposit_actions_reply ON verification_deposit_actions(created_at) WHERE reply_pending;
--> statement-breakpoint
CREATE TABLE deposit_receipt_routing_prompts (
  conversation_hash text PRIMARY KEY,
  prompted_at timestamptz NOT NULL
);
--> statement-breakpoint
ALTER TABLE verification_deposit_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_deposit_receipt_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_deposit_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE deposit_receipt_routing_prompts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON verification_deposit_receipts, verification_deposit_receipt_deletions, verification_deposit_actions, deposit_receipt_routing_prompts FROM PUBLIC, anon, authenticated;
CREATE POLICY "Service role manages deposit receipts" ON verification_deposit_receipts TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "Service role manages deposit receipt deletion" ON verification_deposit_receipt_deletions TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "Service role manages deposit actions" ON verification_deposit_actions TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "Service role manages deposit routing prompts" ON deposit_receipt_routing_prompts TO service_role USING (true) WITH CHECK (true);
