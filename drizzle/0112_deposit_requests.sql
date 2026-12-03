-- COD deposit requests.
--
-- * Verification status "awaiting_deposit": the customer tapped Confirm on an
--   order that qualifies for a deposit. The order is not verified until the
--   merchant accepts or waives the deposit.
-- * Dispatch kind "deposit_request": the free-form request sent in place of
--   the thank-you, billed as one message like it. A deposit request has one
--   service-message row per confirmation cycle, so the once key gains the
--   cycle (every existing row keeps cycle 1).
-- * "integration_deposit_settings": one row per store, off by default.
-- * "verification_deposits": one row per verification and confirmation
--   cycle. Amounts are integer minor units, frozen when the customer confirms.
--   Rows are never deleted: a replaced or canceled request is voided.
-- * Free-form text purpose "deposit_request", seeded in every language.
--   Lines whose optional value is empty are dropped when the text is filled.
--
-- API-only tables: RLS is on, members have no grants, the service role
-- manages them.
--
-- Rollback: deploy the previous release. The enum values cannot be dropped and
-- are unused by it. Optionally run:
--   DROP TABLE IF EXISTS "verification_deposits";
--   DROP TABLE IF EXISTS "integration_deposit_settings";
--   DELETE FROM "whatsapp_message_texts" WHERE "purpose" = 'deposit_request';

ALTER TYPE verification_status ADD VALUE IF NOT EXISTS 'awaiting_deposit';
--> statement-breakpoint
ALTER TYPE verification_dispatch_kind ADD VALUE IF NOT EXISTS 'deposit_request';
--> statement-breakpoint
ALTER TABLE IF EXISTS "credit_reservations" DROP CONSTRAINT IF EXISTS "credit_reservations_kind_check";--> statement-breakpoint
ALTER TABLE IF EXISTS "credit_reservations" ADD CONSTRAINT "credit_reservations_kind_check" CHECK (kind::text IN ('initial', 'follow_up', 'acknowledgment', 'change_acknowledgment', 'deposit_request'));--> statement-breakpoint
ALTER TABLE IF EXISTS "whatsapp_message_texts" DROP CONSTRAINT IF EXISTS "whatsapp_message_texts_purpose_check";--> statement-breakpoint
ALTER TABLE IF EXISTS "whatsapp_message_texts" ADD CONSTRAINT "whatsapp_message_texts_purpose_check" CHECK ("purpose" IN ('ack_confirmed', 'ack_canceled', 'unresolved_reply_nudge', 'fallback_customer_name', 'fallback_store_name', 'ack_shipping', 'deposit_request'));--> statement-breakpoint
ALTER TABLE IF EXISTS "verification_service_messages" DROP CONSTRAINT IF EXISTS "verification_service_messages_kind_check";--> statement-breakpoint
ALTER TABLE IF EXISTS "verification_service_messages" ADD CONSTRAINT "verification_service_messages_kind_check" CHECK ("kind" IN ('acknowledgment', 'nudge', 'shipping_acknowledgment', 'deposit_request'));--> statement-breakpoint
ALTER TABLE IF EXISTS "verification_service_messages" ADD COLUMN IF NOT EXISTS "confirmation_cycle" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE IF EXISTS "verification_service_messages" DROP CONSTRAINT IF EXISTS "verification_service_messages_once_key";--> statement-breakpoint
ALTER TABLE IF EXISTS "verification_service_messages" ADD CONSTRAINT "verification_service_messages_once_key" UNIQUE ("verification_id", "kind", "confirmation_cycle");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "integration_deposit_settings" (
  "integration_id" uuid PRIMARY KEY NOT NULL,
  "org_id" uuid NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "amount_type" text,
  "amount_value" bigint,
  "minimum_order_total_minor" bigint,
  "account_holder_name" text,
  "instapay_url" text,
  "wallet_number" text,
  "note" text,
  "overdue_hours" integer DEFAULT 24 NOT NULL,
  "send_replies" boolean DEFAULT true NOT NULL,
  "auto_cancel_unpaid" boolean DEFAULT false NOT NULL,
  "auto_cancel_restock" boolean DEFAULT true NOT NULL,
  "auto_cancel_notify_customer" boolean DEFAULT false NOT NULL,
  "discount_order" boolean DEFAULT true NOT NULL,
  "updated_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_deposit_settings_integration_id_fkey" FOREIGN KEY ("integration_id", "org_id") REFERENCES "integrations"("id", "org_id") ON DELETE cascade,
  CONSTRAINT "integration_deposit_settings_amount_check" CHECK (("amount_type" IS NULL AND "amount_value" IS NULL) OR ("amount_type" = 'fixed' AND "amount_value" > 0) OR ("amount_type" = 'percent' AND "amount_value" BETWEEN 1 AND 90)),
  CONSTRAINT "integration_deposit_settings_minimum_check" CHECK ("minimum_order_total_minor" IS NULL OR "minimum_order_total_minor" >= 0),
  CONSTRAINT "integration_deposit_settings_overdue_check" CHECK ("overdue_hours" IN (6, 12, 24, 48)),
  CONSTRAINT "integration_deposit_settings_text_check" CHECK (("account_holder_name" IS NULL OR char_length("account_holder_name") BETWEEN 1 AND 60) AND ("wallet_number" IS NULL OR "wallet_number" ~ '^\+?[0-9]{1,20}$') AND ("note" IS NULL OR char_length("note") BETWEEN 1 AND 200) AND ("instapay_url" IS NULL OR "instapay_url" LIKE 'https://%')),
  CONSTRAINT "integration_deposit_settings_enabled_check" CHECK (NOT "enabled" OR ("amount_type" IS NOT NULL AND "account_holder_name" IS NOT NULL AND ("instapay_url" IS NOT NULL OR "wallet_number" IS NOT NULL)))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_integration_deposit_settings_org" ON "integration_deposit_settings" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "integration_deposit_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "integration_deposit_settings" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages deposit settings" ON "integration_deposit_settings";--> statement-breakpoint
CREATE POLICY "Service role manages deposit settings" ON "integration_deposit_settings" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "verification_deposits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL,
  "integration_id" uuid NOT NULL,
  "verification_id" uuid NOT NULL,
  "order_id" uuid NOT NULL,
  "confirmation_cycle" integer NOT NULL,
  "state" text DEFAULT 'pending' NOT NULL,
  "reason_code" text,
  "amount_minor" bigint NOT NULL,
  "currency" char(3) NOT NULL,
  "order_total_minor" bigint NOT NULL,
  "amount_type" text NOT NULL,
  "amount_value" bigint NOT NULL,
  "overdue_hours" integer NOT NULL,
  "customer_confirmed_at" timestamp with time zone NOT NULL,
  "request_dispatch_id" uuid,
  "requested_at" timestamp with time zone,
  "decided_by" uuid,
  "decided_at" timestamp with time zone,
  "voided_at" timestamp with time zone,
  "void_reason" text,
  "desired_store_tag" text,
  "store_sync_state" text DEFAULT 'pending' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "verification_deposits_verification_fkey" FOREIGN KEY ("verification_id", "org_id") REFERENCES "verifications"("id", "org_id") ON DELETE cascade,
  CONSTRAINT "verification_deposits_cycle_key" UNIQUE ("verification_id", "confirmation_cycle"),
  CONSTRAINT "verification_deposits_id_org_key" UNIQUE ("id", "org_id"),
  CONSTRAINT "verification_deposits_state_check" CHECK ("state" IN ('pending', 'requested', 'request_failed', 'receipt_received', 'received', 'receipt_rejected', 'waived', 'voided')),
  CONSTRAINT "verification_deposits_reason_check" CHECK (("state" = 'request_failed') = ("reason_code" IS NOT NULL) AND ("reason_code" IS NULL OR "reason_code" IN ('no_allowance', 'window_closed', 'send_failed', 'text_unavailable'))),
  CONSTRAINT "verification_deposits_void_check" CHECK (("state" = 'voided') = ("voided_at" IS NOT NULL) AND ("void_reason" IS NULL OR "void_reason" IN ('new_confirmation', 'order_canceled'))),
  CONSTRAINT "verification_deposits_amount_check" CHECK ("amount_minor" > 0 AND "amount_minor" < "order_total_minor" AND "currency" ~ '^[A-Z]{3}$' AND "amount_type" IN ('fixed', 'percent') AND "confirmation_cycle" > 0),
  CONSTRAINT "verification_deposits_sync_check" CHECK ("store_sync_state" IN ('pending', 'synced', 'failed') AND ("desired_store_tag" IS NULL OR "desired_store_tag" = 'waiting_for_deposit'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_verification_deposits_org_state" ON "verification_deposits" USING btree ("org_id", "state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_verification_deposits_pending" ON "verification_deposits" USING btree ("created_at") WHERE "state" = 'pending';--> statement-breakpoint
ALTER TABLE "verification_deposits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON "verification_deposits" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
DROP POLICY IF EXISTS "Service role manages verification deposits" ON "verification_deposits";--> statement-breakpoint
CREATE POLICY "Service role manages verification deposits" ON "verification_deposits" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);--> statement-breakpoint

DO $$ BEGIN
  IF to_regclass('whatsapp_message_texts') IS NOT NULL THEN
    INSERT INTO "whatsapp_message_texts" ("purpose", "language", "style", "body", "is_active", "updated_by") VALUES
      ('deposit_request', 'ar', 'default', E'تمام، سجلنا ردك على أوردرك رقم {{order}} من {{store}}.\nعلشان نشحنه، محتاجين عربون {{amount}}.\nإنستاباي: من الزرار تحت{{instapay}}\nفودافون كاش أو أي محفظة: {{wallet}}\nباسم: {{holder}}\n{{note}}\nلو العربون موصلش خلال {{hours}} ساعة، الأوردر هيتلغي.\nبعد التحويل ابعت صورة الإيصال هنا في نفس المحادثة 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'ar', 'egyptian', E'تمام، سجلنا ردك على أوردرك رقم {{order}} من {{store}}.\nعلشان نشحنه، محتاجين عربون {{amount}}.\nإنستاباي: من الزرار تحت{{instapay}}\nفودافون كاش أو أي محفظة: {{wallet}}\nباسم: {{holder}}\n{{note}}\nلو العربون موصلش خلال {{hours}} ساعة، الأوردر هيتلغي.\nبعد التحويل ابعت صورة الإيصال هنا في نفس المحادثة 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'en', 'default', E'Thanks, we have your reply for order {{order}} from {{store}}.\nTo ship it, we need a deposit of {{amount}}.\nInstaPay: use the button below{{instapay}}\nVodafone Cash or any wallet: {{wallet}}\nAccount name: {{holder}}\n{{note}}\nIf the deposit is not received within {{hours}} hours, the order will be canceled.\nAfter you transfer, send a screenshot of the receipt here in this chat 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'ur', 'default', E'شکریہ، {{store}} سے آپ کے آرڈر {{order}} پر آپ کا جواب مل گیا ہے۔\nآرڈر بھیجنے کے لیے {{amount}} پیشگی رقم درکار ہے۔\nانسٹا پے: نیچے دیے گئے بٹن سے{{instapay}}\nووڈافون کیش یا کوئی بھی والیٹ: {{wallet}}\nاکاؤنٹ کا نام: {{holder}}\n{{note}}\nاگر پیشگی رقم {{hours}} گھنٹوں میں نہ ملی تو آرڈر منسوخ ہو جائے گا۔\nرقم بھیجنے کے بعد رسید کا اسکرین شاٹ اسی چیٹ میں بھیجیں 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'es', 'default', E'Gracias, recibimos tu respuesta sobre el pedido {{order}} de {{store}}.\nPara enviarlo, necesitamos un depósito de {{amount}}.\nInstaPay: usa el botón de abajo{{instapay}}\nVodafone Cash o cualquier billetera: {{wallet}}\nA nombre de: {{holder}}\n{{note}}\nSi el depósito no llega en {{hours}} horas, el pedido se cancelará.\nDespués de transferir, envía aquí, en este chat, una captura del comprobante 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'fr', 'default', E'Merci, nous avons bien reçu votre réponse pour la commande {{order}} de {{store}}.\nPour l''expédier, nous avons besoin d''un acompte de {{amount}}.\nInstaPay : utilisez le bouton ci-dessous{{instapay}}\nVodafone Cash ou tout portefeuille : {{wallet}}\nAu nom de : {{holder}}\n{{note}}\nSi l''acompte n''est pas reçu sous {{hours}} heures, la commande sera annulée.\nAprès le virement, envoyez ici, dans cette conversation, une capture du reçu 📸', true, '00000000-0000-0000-0000-000000000000'),
      ('deposit_request', 'tr', 'default', E'Teşekkürler, {{store}} mağazasındaki {{order}} numaralı siparişiniz için yanıtınızı aldık.\nSiparişi gönderebilmemiz için {{amount}} kapora gerekiyor.\nInstaPay: aşağıdaki butonu kullanın{{instapay}}\nVodafone Cash veya herhangi bir cüzdan: {{wallet}}\nHesap adı: {{holder}}\n{{note}}\nKapora {{hours}} saat içinde ulaşmazsa sipariş iptal edilecek.\nÖdemeyi yaptıktan sonra dekontun ekran görüntüsünü bu sohbete gönderin 📸', true, '00000000-0000-0000-0000-000000000000')
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
