-- Existing retained text is private unless verified during new webhook intake.
ALTER TABLE customer_messages
  ADD COLUMN IF NOT EXISTS inquiry_dispatch_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_read_at timestamptz;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE customer_messages ADD CONSTRAINT customer_messages_inquiry_dispatch_fkey
    FOREIGN KEY (inquiry_dispatch_id, org_id) REFERENCES verification_message_dispatches (id, org_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_messages_unread_idx
  ON customer_messages (org_id, verification_id, received_at DESC, id DESC)
  WHERE inquiry_dispatch_id IS NOT NULL AND merchant_read_at IS NULL AND redacted_at IS NULL;
