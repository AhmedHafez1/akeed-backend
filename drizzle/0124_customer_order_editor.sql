ALTER TABLE integrations ADD COLUMN IF NOT EXISTS automatic_order_edits_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TYPE verification_dispatch_kind ADD VALUE IF NOT EXISTS 'order_edit_link';
--> statement-breakpoint
ALTER TABLE IF EXISTS credit_reservations DROP CONSTRAINT IF EXISTS credit_reservations_kind_check;
--> statement-breakpoint
ALTER TABLE IF EXISTS credit_reservations ADD CONSTRAINT credit_reservations_kind_check
  CHECK (kind::text IN ('initial', 'follow_up', 'acknowledgment', 'change_acknowledgment', 'deposit_request', 'deposit_reply', 'order_edit_link'));
--> statement-breakpoint
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS customer_order_edit_claim_id uuid;
--> statement-breakpoint
ALTER TABLE verification_message_dispatches ADD COLUMN IF NOT EXISTS automatic_order_edit_button boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE verification_order_edit_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  verification_id uuid NOT NULL,
  source_dispatch_id uuid NOT NULL,
  source_event_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  send_started_at timestamptz,
  cancellation_finalized_at timestamptz,
  FOREIGN KEY (verification_id, org_id) REFERENCES verifications (id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (source_dispatch_id, org_id) REFERENCES verification_message_dispatches (id, org_id) ON DELETE CASCADE,
  UNIQUE (org_id, source_event_id)
);
--> statement-breakpoint
CREATE INDEX verification_order_edit_links_verification_idx ON verification_order_edit_links (verification_id);
--> statement-breakpoint
CREATE INDEX verification_order_edit_links_expiry_idx ON verification_order_edit_links (expires_at);
--> statement-breakpoint
ALTER TABLE verification_order_edit_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "Service role manages customer order edit links"
  ON verification_order_edit_links TO service_role USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE TABLE verification_order_edit_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  verification_id uuid NOT NULL,
  cycle integer NOT NULL,
  submission_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('preparing', 'submitted', 'confirmed', 'failed')),
  encrypted_target text,
  submitted_at timestamptz,
  checked_at timestamptz,
  finalized_at timestamptz,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (verification_id, org_id) REFERENCES verifications (id, org_id) ON DELETE CASCADE,
  UNIQUE (verification_id, cycle, submission_id)
);
--> statement-breakpoint
CREATE INDEX verification_order_edit_attempts_pending_idx
  ON verification_order_edit_attempts (created_at) WHERE state IN ('preparing', 'submitted');
--> statement-breakpoint
CREATE INDEX verification_order_edit_attempts_finalize_idx
  ON verification_order_edit_attempts (created_at) WHERE state = 'confirmed' AND finalized_at IS NULL;
--> statement-breakpoint
ALTER TABLE verification_order_edit_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "Service role manages customer order edit attempts"
  ON verification_order_edit_attempts TO service_role USING (true) WITH CHECK (true);
