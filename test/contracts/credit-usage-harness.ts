import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../../src/infrastructure/database/schema';
import * as relations from '../../src/infrastructure/database/relations';
import { CreditAccountingRepository } from '../../src/infrastructure/database/repositories/credit-accounting.repository';
import { PeriodicPlanAccounting } from '../../src/infrastructure/database/repositories/periodic-plan-accounting';
import { PrepaidCreditAccounting } from '../../src/infrastructure/database/repositories/prepaid-credit-accounting';
import { UsageAccountingRouter } from '../../src/infrastructure/database/repositories/usage-accounting.router';
import { VerificationMessageDispatchesRepository } from '../../src/infrastructure/database/repositories/verification-message-dispatches.repository';
import { standaloneCreditBillingConfigService } from './standalone-credit-billing-config';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from '../../src/shared/config/shopify-overage.config';
import type { ConfigService } from '@nestjs/config';

export function creditUsageHarness(
  options: {
    /** Shopify extra-message environment; off when omitted. */
    overage?: Record<string, string>;
  } = {},
) {
  const value = process.env.E045_TEST_DATABASE_URL;
  if (!value)
    throw new Error(
      'E045_TEST_DATABASE_URL is required; application DATABASE_URL is never used.',
    );
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/akeed_e045_test' ||
    url.username !== 'e045_test' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Use local PostgreSQL, database akeed_e045_test, user e045_test, without query parameters.',
    );
  const namespace = `e045_usage_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(value, {
    max: 8,
    onnotice: () => undefined,
    connection: { search_path: `${namespace},public` },
  });
  const db = drizzle(client, { schema: { ...tables, ...relations } });
  const credits = new CreditAccountingRepository(db);
  const prepaid = new PrepaidCreditAccounting(credits);
  const config = standaloneCreditBillingConfigService({
    STANDALONE_CREDIT_BILLING_ENABLED: 'true',
    PAYMOB_MODE: 'test',
    PAYMOB_BASE_URL: 'http://localhost:9000',
    PAYMOB_CALLBACK_URL: 'http://localhost:9000/api/webhooks/payments/paymob',
    PAYMOB_RETURN_URL: 'http://localhost:9000',
    PAYMOB_SECRET_KEY: 'sandbox-secret',
    PAYMOB_API_KEY: 'sandbox-api-key',
    PAYMOB_PUBLIC_KEY: 'sandbox-public',
    PAYMOB_HMAC_SECRET: 'sandbox-hmac',
    PAYMOB_CARD_INTEGRATION_ID: 'card1',
    PAYMOB_WALLET_INTEGRATION_ID: 'wallet1',
    PAYMOB_CHECKOUT_EXPIRATION_SECONDS: '900',
  });
  const overage = parseShopifyOverageConfig(options.overage ?? {});
  const periodic = new PeriodicPlanAccounting({
    get: (key: string) =>
      key === SHOPIFY_OVERAGE_CONFIG ? overage : undefined,
  } as unknown as ConfigService);
  const router = new UsageAccountingRouter(prepaid, periodic, config);
  const dispatches = new VerificationMessageDispatchesRepository(db, router);
  const disabled = new VerificationMessageDispatchesRepository(
    db,
    new UsageAccountingRouter(
      prepaid,
      periodic,
      standaloneCreditBillingConfigService(),
    ),
  );

  async function scaffold(table: PgTable) {
    const definition = getTableConfig(table);
    const dialect = new PgDialect();
    const columns = definition.columns.map((column) => {
      let result = `"${column.name}" ${column.getSQLType()}`;
      if (column.notNull) result += ' NOT NULL';
      if (column.primary) result += ' PRIMARY KEY';
      if (column.default !== undefined) {
        const defaultValue = column.default;
        result +=
          ' DEFAULT ' +
          (defaultValue instanceof SQL
            ? dialect.sqlToQuery(defaultValue).sql
            : typeof defaultValue === 'boolean' ||
                typeof defaultValue === 'number'
              ? String(defaultValue)
              : `'${(typeof defaultValue === 'string' ? defaultValue : JSON.stringify(defaultValue)).replaceAll("'", "''")}'`);
      }
      return result;
    });
    for (const unique of definition.uniqueConstraints)
      columns.push(
        `UNIQUE (${unique.columns.map((column) => `"${column.name}"`).join(', ')})`,
      );
    await client.unsafe(
      `CREATE TABLE "${definition.name}" (${columns.join(', ')})`,
    );
  }

  async function migrate(name: string) {
    const statements = readFileSync(
      resolve(__dirname, '../../drizzle', name),
      'utf8',
    )
      .replaceAll('"public"', `"${namespace}"`)
      .replaceAll("'public.", `'${namespace}.`)
      .replaceAll("'public'", `'${namespace}'`)
      .split('--> statement-breakpoint')
      .filter((part) => part.trim());
    await client.begin(async (tx) => {
      for (const statement of statements) await tx.unsafe(statement);
    });
  }

  async function setup() {
    await client`CREATE SCHEMA ${client(namespace)}`;
    await client.unsafe(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
      DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE FUNCTION get_user_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.org_id', true), '')::uuid $$;`);
    for (const candidate of Object.values(tables)) {
      if (
        typeof candidate === 'function' &&
        'enumName' in candidate &&
        'enumValues' in candidate &&
        !String(candidate.enumName).startsWith('credit_') &&
        !String(candidate.enumName).startsWith('payment_')
      ) {
        const values = (candidate.enumValues as string[]).filter(
          (value) =>
            candidate.enumName !== 'verification_dispatch_kind' ||
            value !== 'acknowledgment',
        );
        await client.unsafe(
          `CREATE TYPE "${String(candidate.enumName)}" AS ENUM (${values.map((item) => `'${item}'`).join(', ')})`,
        );
      }
    }
    for (const table of [
      tables.organizations,
      tables.integrations,
      tables.orders,
      tables.verifications,
      tables.integrationMonthlyUsage,
      tables.adminAccessAudit,
      tables.webhookEvents,
      tables.metaWebhookEvents,
      // 0035 reads ownership and billing history when it activates accounts.
      tables.memberships,
      tables.billingFreePlanClaims,
      tables.whatsappConnections,
      tables.whatsappTemplates,
      tables.whatsappTemplateDrafts,
      tables.verificationAutoCancellations,
      tables.verificationAutoCancellationEvents,
      tables.commerceOutcomeSyncs,
      tables.whatsappConnectionTemplates,
    ])
      await scaffold(table);
    const dispatchDdl = readFileSync(
      resolve(
        __dirname,
        '../../drizzle/0028_manual_order_lifecycle_dispatch_ledger.sql',
      ),
      'utf8',
    )
      .split('--> statement-breakpoint')
      .find((part) =>
        part.includes(
          'CREATE TABLE IF NOT EXISTS "public"."verification_message_dispatches"',
        ),
      )!;
    await client.unsafe(dispatchDdl.replaceAll('"public".', `"${namespace}".`));
    await migrate('0032_credit_and_payment_domain_foundation.sql');
    await migrate('0033_dispatch_accounting_mode.sql');
    await migrate('0035_standalone_auto_activation.sql');
    await migrate('0045_provider_message_receipts.sql');
    await migrate('0053_dispatch_template_identity.sql');
    await migrate('0056_dispatch_template_fallback.sql');
    await migrate('0060_whatsapp_service_messages.sql');
    await migrate('0087_whatsapp_dispatch_senders.sql');
    await migrate('0088_own_number_billing.sql');
    await migrate('0089_sender_recovery.sql');
    await migrate('0090_merchant_webhook_routing.sql');
    await migrate('0092_change_requests.sql');
    await client.unsafe(
      'ALTER TABLE integrations DROP COLUMN acknowledgment_enabled, DROP COLUMN acknowledgment_enabled_at',
    );
    await migrate('0083_merchant_acknowledgments.sql');
    await migrate('0093_change_request_messaging.sql');
    await migrate('0094_change_request_reconfirmation.sql');
    await migrate('0095_change_request_notifications.sql');
    // A customer answer writes its outbound webhook event in the same
    // transaction, so the outbox tables must exist.
    await migrate('0111_outbound_webhooks.sql');
    // 0064 and 0068 widen the text languages to all six; 0112 seeds each.
    await client.unsafe(`ALTER TABLE whatsapp_message_texts DROP CONSTRAINT whatsapp_message_texts_language_check;
      ALTER TABLE whatsapp_message_texts ADD CONSTRAINT whatsapp_message_texts_language_check CHECK (language IN ('ar', 'en', 'ur', 'es', 'fr', 'tr'))`);
    await migrate('0112_deposit_requests.sql');
    await migrate('0113_deposit_receipts_and_handoff.sql');
    // Every dispatch claim reads the order-editor flag, including paid replies.
    await migrate('0124_customer_order_editor.sql');
    await migrate('0125_customer_inquiries.sql');
    await migrate('0126_customer_inquiry_attribution.sql');
    await migrate('0127_customer_message_tag.sql');
    // Customer history, which a customer redact also clears.
    await migrate('0129_customer_order_outcomes.sql');
    await migrate('0130_refused_order_cost.sql');
    await migrate('0131_customer_message_replies.sql');
    await migrate('0132_security_advisor_hardening.sql');
    await migrate('0133_service_role_policies.sql');
    await migrate('0134_purchase_bonus.sql');
  }

  async function merchant(quantity = 3, platformType = 'standalone') {
    const orgId = randomUUID();
    await db
      .insert(tables.organizations)
      .values({ id: orgId, name: 'Synthetic credit merchant', slug: orgId });
    const [integration] = await db
      .insert(tables.integrations)
      .values({
        orgId,
        platformType,
        platformStoreUrl: orgId,
        isActive: true,
        ...(platformType === 'shopify'
          ? {
              billingStatus: 'active',
              billingPlanId: 'starter',
              billingActivatedAt: '2026-09-01T00:00:00Z',
            }
          : {}),
      })
      .returning();
    if (platformType === 'standalone') {
      await db.transaction(async (tx) => {
        await tx
          .insert(tables.creditAccounts)
          .values({ orgId })
          .onConflictDoNothing();
        const account = await credits.lockAccount(tx, orgId);
        await credits.insertLedgerEntry(tx, {
          orgId,
          type: 'free_grant',
          quantity,
          idempotencyKey: `fixture:${orgId}`,
          actorId: randomUUID(),
          reason: 'Synthetic opening fixture',
          postedBalanceBefore: 0,
          postedBalanceAfter: quantity,
        });
        await credits.updateProjection(tx, {
          orgId,
          expectedVersion: account.version,
          postedBalance: quantity,
          heldCredits: 0,
          status: 'active',
        });
      });
    }
    return { orgId, integrationId: integration.id };
  }

  async function verification(source: {
    orgId: string;
    integrationId: string;
  }) {
    const [order] = await db
      .insert(tables.orders)
      .values({
        ...source,
        externalOrderId: randomUUID(),
        customerPhone: '+201000000000',
        totalPrice: '100.00',
      })
      .returning();
    const [result] = await db
      .insert(tables.verifications)
      .values({ orgId: source.orgId, orderId: order.id, status: 'pending' })
      .returning();
    return {
      ...source,
      verificationId: result.id,
      kind: 'initial' as const,
      templateName: 'cod_verification',
      languageCode: 'en',
      leaseUntil: new Date(Date.now() + 600000).toISOString(),
    };
  }

  async function acceptance(
    dispatch: { id: string },
    providerMessageId?: string,
  ) {
    const [existing] = await db
      .select()
      .from(tables.verificationMessageDispatches)
      .where(eq(tables.verificationMessageDispatches.id, dispatch.id));
    providerMessageId ??= existing?.providerMessageId ?? randomUUID();
    return dispatches.markAccepted({
      dispatchId: dispatch.id,
      providerMessageId,
      sentAt: new Date().toISOString(),
    });
  }

  async function balance(orgId: string, posted: number, held: number) {
    expect(await credits.getSummary(orgId)).toMatchObject({
      postedBalance: posted,
      heldCredits: held,
    });
    expect(await credits.checkInvariant(orgId)).toMatchObject({
      consistent: true,
    });
  }

  async function adjust(orgId: string, quantity: number) {
    await db.transaction(async (tx) => {
      const account = await credits.lockAccount(tx, orgId);
      await credits.insertLedgerEntry(tx, {
        orgId,
        type: 'staff_adjustment',
        quantity,
        idempotencyKey: randomUUID(),
        actorId: randomUUID(),
        reason: 'Synthetic debt or replenishment fixture',
        postedBalanceBefore: account.postedBalance,
        postedBalanceAfter: account.postedBalance + quantity,
      });
      await credits.updateProjection(tx, {
        orgId,
        expectedVersion: account.version,
        postedBalance: account.postedBalance + quantity,
        heldCredits: account.heldCredits,
      });
    });
  }

  async function teardown() {
    await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
    await client.end();
  }
  return {
    client,
    db,
    credits,
    prepaid,
    router,
    dispatches,
    disabled,
    periodic,
    setup,
    teardown,
    merchant,
    verification,
    acceptance,
    balance,
    adjust,
    namespace,
    scaffold,
  };
}
