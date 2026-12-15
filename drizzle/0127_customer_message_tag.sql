-- Orders with unread customer messages carry a store marker, tracked like the
-- other markers: one row per order for the new reconciliation action.
ALTER TABLE IF EXISTS "commerce_outcome_syncs" DROP CONSTRAINT IF EXISTS "commerce_outcome_syncs_action_check";--> statement-breakpoint
ALTER TABLE IF EXISTS "commerce_outcome_syncs" ADD CONSTRAINT "commerce_outcome_syncs_action_check" CHECK ("action" IN ('customer_confirmation', 'customer_cancellation', 'merchant_no_reply_cancellation', 'merchant_cancellation_tagging', 'automatic_no_reply_tagging', 'automatic_no_whatsapp_tagging', 'automatic_no_reply_cancellation', 'change_request_reconciliation', 'customer_message_reconciliation'));
