-- Bonus credits on larger prepaid top-ups. The bonus is snapshotted on the
-- purchase when the checkout starts; the single `purchase` ledger entry then
-- grants quantity + bonus_quantity, so the existing one-grant-per-purchase
-- guarantees still hold.
ALTER TABLE "public"."payment_purchases"
  ADD COLUMN IF NOT EXISTS bonus_quantity integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "public"."payment_purchases"
  DROP CONSTRAINT IF EXISTS payment_purchases_bonus_quantity_check;--> statement-breakpoint
ALTER TABLE "public"."payment_purchases"
  ADD CONSTRAINT payment_purchases_bonus_quantity_check
  CHECK (bonus_quantity >= 0 AND bonus_quantity <= quantity);--> statement-breakpoint

CREATE OR REPLACE FUNCTION "public".guard_credit_ledger_source() RETURNS trigger LANGUAGE plpgsql
SET search_path = "public", pg_temp
AS $$
DECLARE source_entry "public"."credit_ledger_entries"%ROWTYPE;
BEGIN
  IF NEW.reservation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."credit_reservations" WHERE id = NEW.reservation_id AND org_id = NEW.org_id AND dispatch_id = NEW.dispatch_id AND quantity::bigint = abs(NEW.quantity::bigint)) THEN
    RAISE EXCEPTION 'Ledger reservation source mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.type = 'purchase' AND NOT EXISTS (SELECT 1 FROM "public"."payment_purchases" WHERE id = NEW.purchase_id AND org_id = NEW.org_id AND quantity::bigint + bonus_quantity::bigint = NEW.quantity::bigint) THEN
    RAISE EXCEPTION 'Ledger purchase quantity mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.source_ledger_entry_id IS NOT NULL THEN
    SELECT * INTO source_entry FROM "public"."credit_ledger_entries" WHERE id = NEW.source_ledger_entry_id AND org_id = NEW.org_id;
    IF NOT FOUND OR source_entry.purchase_id IS DISTINCT FROM NEW.purchase_id OR source_entry.reservation_id IS DISTINCT FROM NEW.reservation_id
      OR (NEW.type = 'failure_reversal' AND source_entry.type <> 'consumption')
      OR (NEW.type IN ('refund_reversal', 'chargeback_reversal') AND source_entry.type <> 'purchase')
      OR (NEW.type = 'chargeback_reinstatement' AND (source_entry.type <> 'chargeback_reversal' OR source_entry.source_reference IS DISTINCT FROM NEW.source_reference OR source_entry.quantity::bigint + NEW.quantity::bigint <> 0)) THEN
      RAISE EXCEPTION 'Ledger reversal source mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
