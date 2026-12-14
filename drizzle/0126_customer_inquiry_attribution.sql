-- Customer inquiries find their order by recipient and dispatch time, or by the
-- customer's own confirm or cancel answer.
CREATE INDEX IF NOT EXISTS dispatch_inquiry_recipient_idx
  ON verification_message_dispatches (recipient_hash, accepted_at DESC)
  WHERE state = 'accepted' AND failed_at IS NULL AND kind IN ('initial', 'follow_up');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verifications_customer_action_event
  ON verifications (customer_action_event_id)
  WHERE customer_action_event_id IS NOT NULL;
