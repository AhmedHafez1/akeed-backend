-- Possible duplicate orders are held before Akeed messages the customer.
--
-- * Verification status "on_hold": an earlier order of the same store has the
--   same customer phone and the same total, created within 24 hours. Nothing
--   was sent and no usage or credit was taken. The merchant either sends the
--   confirmation (the row moves to 'pending' and takes the normal send path)
--   or cancels the order. A held row stays held until the merchant decides.
-- * "verifications"."duplicate_of_order_id": the earlier order it matched.
--   Kept after the merchant decides, so the decision can be traced.
-- * "idx_orders_integration_phone_created" finds a store's recent orders for
--   one phone.
--
-- ALTER TYPE ... ADD VALUE cannot be used in the transaction that adds it,
-- and the migrator applies pending migrations in one transaction, so the check
-- below compares the status as text instead of naming the enum literal.
--
-- Rollback: deploy the previous release, then run:
--   UPDATE "verifications" SET "status" = 'pending' WHERE "status"::text = 'on_hold';
--   ALTER TABLE "verifications" DROP CONSTRAINT IF EXISTS "verifications_on_hold_duplicate_check";
--   ALTER TABLE "verifications" DROP CONSTRAINT IF EXISTS "verifications_duplicate_of_order_fkey";
--   ALTER TABLE "verifications" DROP COLUMN IF EXISTS "duplicate_of_order_id";
--   DROP INDEX IF EXISTS "idx_orders_integration_phone_created";
-- The enum value stays.

ALTER TYPE verification_status ADD VALUE IF NOT EXISTS 'on_hold';
--> statement-breakpoint
ALTER TABLE "verifications" ADD COLUMN IF NOT EXISTS "duplicate_of_order_id" uuid;--> statement-breakpoint
ALTER TABLE "verifications" DROP CONSTRAINT IF EXISTS "verifications_duplicate_of_order_fkey";--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_duplicate_of_order_fkey" FOREIGN KEY ("duplicate_of_order_id", "org_id") REFERENCES "orders"("id", "org_id");--> statement-breakpoint
ALTER TABLE "verifications" DROP CONSTRAINT IF EXISTS "verifications_on_hold_duplicate_check";--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_on_hold_duplicate_check" CHECK ("status"::text <> 'on_hold' OR "duplicate_of_order_id" IS NOT NULL);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_orders_integration_phone_created" ON "orders" USING btree ("integration_id", "customer_phone", "created_at" DESC) WHERE "is_test" = false;
