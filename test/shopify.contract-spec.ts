import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { SQL, eq } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../src/infrastructure/database';
import { WebhookEventsRepository } from '../src/infrastructure/database/repositories/webhook-events.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { ShopifyGdprWebhookService } from '../src/infrastructure/spokes/shopify/services/shopify-gdpr-webhook.service';
import { PhoneService } from '../src/shared/services/phone.service';
import { CustomerPhoneHasher } from '../src/shared/customers/customer-phone-hasher';
import { replayShopifyCustomerRedactions } from '../scripts/replay-shopify-customer-redactions';
import { backfillFreePlanClaimPhones } from '../scripts/backfill-free-plan-claim-phones';
import { hashClaimPhone } from '../src/shared/billing/free-plan-claim-phone';
import { WebhookQueueProducer } from '../src/modules/webhook-queue/webhook-queue.producer';
import { WebhookDispatchService } from '../src/modules/webhook-queue/webhook-dispatch.service';
import { WebhookJobType } from '../src/modules/webhook-queue/webhook-queue.constants';
import { shopifyOrderFixture } from '../src/infrastructure/spokes/shopify/services/fixtures/shopify-order.fixture';
import { ConfigService } from '@nestjs/config';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';
import { instrumentPostgresClient } from '../src/infrastructure/database/query-instrumentation';
import {
  createRequestContext,
  runRequestContext,
} from '../src/shared/request-context/request-context';

function testDatabaseUrl(): string {
  const value = process.env.E01_TEST_DATABASE_URL;
  if (!value)
    throw new Error(
      'NOT RUN: E01_TEST_DATABASE_URL is required; application DATABASE_URL is never used.',
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('NOT RUN: invalid test database URL (value withheld).');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/akeed_e01_test' ||
    url.username !== 'e01_test' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'NOT RUN: use local PostgreSQL, user e01_test, database akeed_e01_test, without query parameters.',
    );
  }
  return value;
}

const databaseUrl = testDatabaseUrl();
const namespace = `e01_${randomUUID().replaceAll('-', '')}`;
const client = postgres(databaseUrl, {
  max: 4,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema });
const repository = new WebhookEventsRepository(db);
let createdSchema = false;

describe('Shopify isolated PostgreSQL contract', () => {
  beforeAll(async () => {
    await client`CREATE SCHEMA ${client(namespace)}`;
    createdSchema = true;
    await client.unsafe(
      `CREATE FUNCTION "${namespace}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
    );
    const migration = readFileSync(
      resolve(__dirname, '../drizzle/0007_crazy_violations.sql'),
      'utf8',
    );
    const statements = migration.split('--> statement-breakpoint').slice(0, 2);
    for (const statement of statements)
      await client.unsafe(statement.replaceAll('"public".', `"${namespace}".`));

    const recoveryMigration = readFileSync(
      resolve(__dirname, '../drizzle/0025_recoverable_webhook_dispatch.sql'),
      'utf8',
    );
    for (const statement of recoveryMigration.split(
      '--> statement-breakpoint',
    )) {
      await client.unsafe(statement.replaceAll('"public".', `"${namespace}".`));
    }
    // The repository selects the order linkage column. This
    // Shopify-only fixture has no orders table and deliberately leaves it null.
    await client.unsafe(
      `ALTER TABLE "${namespace}"."webhook_events" ADD COLUMN "order_id" uuid`,
    );
    // The repository also selects the source-neutral hold columns.
    // Shopify events never hold, so every row here reads 'none'.
    const holdMigration = readFileSync(
      resolve(__dirname, '../drizzle/0036_webhook_event_hold.sql'),
      'utf8',
    );
    for (const statement of holdMigration.split('--> statement-breakpoint')) {
      if (statement.trim()) await client.unsafe(statement);
    }
  });

  afterAll(async () => {
    try {
      if (createdSchema) await client`DROP SCHEMA ${client(namespace)} CASCADE`;
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  beforeEach(async () => {
    await client`DELETE FROM ${client(namespace)}.webhook_events`;
  });

  function setup(storeDomain = 'synthetic.myshopify.com') {
    const queue = { add: jest.fn().mockResolvedValue({ id: 'synthetic-job' }) };
    const integrations = {
      findIngestTargetByPlatformDomain: jest.fn().mockResolvedValue({
        id: '00000000-0000-4000-8000-000000000001',
        orgId: '00000000-0000-4000-8000-000000000002',
      }),
    };
    const dispatcher = new WebhookDispatchService(
      queue as never,
      repository,
      new ConfigService({ WEBHOOK_DISPATCH_MAX_ATTEMPTS: 3 }),
    );
    const producer = new WebhookQueueProducer(
      repository,
      integrations as never,
      dispatcher,
    );
    const input = {
      platform: 'shopify' as const,
      jobType: WebhookJobType.ORDER_CREATE,
      idempotencyKey: 'delivery-1',
      storeDomain,
      rawPayload: shopifyOrderFixture(),
    };
    return { producer, queue, input };
  }

  it('uses the source-scoped delivery constraint from the application schema and migration', async () => {
    const constraint = getTableConfig(
      schema.webhookEvents,
    ).uniqueConstraints.find(
      (entry) => entry.name === 'webhook_events_source_idempotency_key',
    );
    expect(constraint?.columns.map((column) => column.name)).toEqual([
      'platform',
      'store_domain',
      'idempotency_key',
    ]);
    const rows = await client<
      { definition: string }[]
    >`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = ${`${namespace}.webhook_events`}::regclass AND conname = 'webhook_events_source_idempotency_key'`;
    expect(rows[0].definition).toBe(
      'UNIQUE (platform, store_domain, idempotency_key)',
    );
  });

  it('rehearses the additive commerce platform constraints with existing Shopify rows', async () => {
    await client.unsafe(
      `CREATE TABLE "${namespace}"."integrations" ("platform_type" text NOT NULL, CONSTRAINT "integrations_platform_type_check" CHECK ("platform_type" = ANY (ARRAY['shopify'::text, 'salla'::text, 'zid'::text, 'woocommerce'::text])))`,
    );
    await client.unsafe(
      `CREATE TABLE "${namespace}"."billing_free_plan_claims" ("platform_type" text NOT NULL, CONSTRAINT "billing_free_plan_claims_platform_type_check" CHECK ("platform_type" = ANY (ARRAY['shopify'::text, 'salla'::text, 'zid'::text, 'woocommerce'::text])))`,
    );
    await client`INSERT INTO ${client(namespace)}.integrations (platform_type) VALUES ('shopify')`;
    await client`INSERT INTO ${client(namespace)}.billing_free_plan_claims (platform_type) VALUES ('shopify')`;

    const migration = readFileSync(
      resolve(
        __dirname,
        '../drizzle/0023_expand_commerce_platform_contracts.sql',
      ),
      'utf8',
    );
    for (const statement of migration.split('--> statement-breakpoint')) {
      await client.unsafe(statement);
    }

    for (const platform of ['standalone', 'easyorders']) {
      await client`INSERT INTO ${client(namespace)}.integrations (platform_type) VALUES (${platform})`;
      await client`INSERT INTO ${client(namespace)}.billing_free_plan_claims (platform_type) VALUES (${platform})`;
    }
    await expect(
      client`INSERT INTO ${client(namespace)}.integrations (platform_type) VALUES ('magento')`,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      client`INSERT INTO ${client(namespace)}.billing_free_plan_claims (platform_type) VALUES ('magento')`,
    ).rejects.toMatchObject({ code: '23514' });

    const retained = await client<
      { platform_type: string }[]
    >`SELECT platform_type FROM ${client(namespace)}.integrations ORDER BY platform_type`;
    expect(retained.map((row) => row.platform_type)).toEqual([
      'easyorders',
      'shopify',
      'standalone',
    ]);
  });

  it('keeps the free plan claim when shop/redact deletes the organization', async () => {
    const claims = `${namespace}_claims`;
    await client.unsafe(`CREATE SCHEMA "${claims}"`);
    try {
      await client.unsafe(
        `CREATE TABLE "${claims}"."organizations" ("id" uuid PRIMARY KEY)`,
      );
      await client.unsafe(
        `CREATE TABLE "${claims}"."billing_free_plan_claims" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "org_id" uuid NOT NULL, "platform_type" text NOT NULL, "shop_domain" text NOT NULL, CONSTRAINT "billing_free_plan_claims_platform_shop_key" UNIQUE("platform_type","shop_domain"))`,
      );
      await client.unsafe(
        `ALTER TABLE "${claims}"."billing_free_plan_claims" ADD CONSTRAINT "billing_free_plan_claims_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "${claims}"."organizations"("id") ON DELETE cascade`,
      );

      const migration = readFileSync(
        resolve(
          __dirname,
          '../drizzle/0041_free_plan_claims_survive_redact.sql',
        ),
        'utf8',
      );
      for (const statement of migration.split('--> statement-breakpoint')) {
        await client.unsafe(
          statement
            .replaceAll('"public".', `"${claims}".`)
            .replaceAll(
              'TABLE "billing_free_plan_claims"',
              `TABLE "${claims}"."billing_free_plan_claims"`,
            ),
        );
      }

      const orgId = randomUUID();
      await client`INSERT INTO ${client(claims)}.organizations (id) VALUES (${orgId})`;
      await client`INSERT INTO ${client(claims)}.billing_free_plan_claims (org_id, platform_type, shop_domain) VALUES (${orgId}, 'shopify', 'redacted.myshopify.com')`;
      await client`DELETE FROM ${client(claims)}.organizations WHERE id = ${orgId}`;

      const retained = await client<{ org_id: string | null }[]>`
        SELECT org_id FROM ${client(claims)}.billing_free_plan_claims
        WHERE platform_type = 'shopify' AND shop_domain = 'redacted.myshopify.com'`;
      expect(retained).toEqual([{ org_id: null }]);

      // A reinstall creates a new org; the claim still blocks a second starter.
      const newOrgId = randomUUID();
      await client`INSERT INTO ${client(claims)}.organizations (id) VALUES (${newOrgId})`;
      const reclaimed = await client`
        INSERT INTO ${client(claims)}.billing_free_plan_claims (org_id, platform_type, shop_domain)
        VALUES (${newOrgId}, 'shopify', 'redacted.myshopify.com')
        ON CONFLICT (platform_type, shop_domain) DO NOTHING
        RETURNING id`;
      expect(reclaimed).toHaveLength(0);
    } finally {
      await client.unsafe(`DROP SCHEMA "${claims}" CASCADE`);
    }
  });

  it('refuses a second free plan claim from the same WhatsApp number on another store', async () => {
    const phoneClaims = `${namespace}_phone_claims`;
    await client.unsafe(`CREATE SCHEMA "${phoneClaims}"`);
    try {
      const migration = readFileSync(
        resolve(__dirname, '../drizzle/0102_free_plan_claim_phone.sql'),
        'utf8',
      );
      const apply = () =>
        client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL search_path TO "${phoneClaims}"`);
          for (const statement of migration.split('--> statement-breakpoint')) {
            if (statement.trim()) await tx.unsafe(statement);
          }
        });
      await client.unsafe(
        `CREATE TABLE "${phoneClaims}"."billing_free_plan_claims" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "org_id" uuid, "platform_type" text NOT NULL, "shop_domain" text NOT NULL, CONSTRAINT "billing_free_plan_claims_platform_shop_key" UNIQUE("platform_type","shop_domain"))`,
      );
      // A claim from before the column stays valid, with no number.
      await client`INSERT INTO ${client(phoneClaims)}.billing_free_plan_claims (platform_type, shop_domain) VALUES ('shopify', 'legacy.myshopify.com')`;

      await apply();
      await apply();

      const claim = (shopDomain: string, phoneHash: string) => client`
        INSERT INTO ${client(phoneClaims)}.billing_free_plan_claims (org_id, platform_type, shop_domain, phone_hash)
        VALUES (${randomUUID()}, 'shopify', ${shopDomain}, ${phoneHash})
        ON CONFLICT DO NOTHING
        RETURNING id`;
      const phoneHash = 'a'.repeat(64);

      await expect(
        claim('first.myshopify.com', phoneHash),
      ).resolves.toHaveLength(1);
      // Same number, new store: refused.
      await expect(
        claim('second.myshopify.com', phoneHash),
      ).resolves.toHaveLength(0);
      // Same store, new number: still refused by the store key.
      await expect(
        claim('first.myshopify.com', 'b'.repeat(64)),
      ).resolves.toHaveLength(0);
      // A new store with a new number claims normally.
      await expect(
        claim('third.myshopify.com', 'c'.repeat(64)),
      ).resolves.toHaveLength(1);

      const rows = await client<
        { shop_domain: string; phone_hash: string | null }[]
      >`
        SELECT shop_domain, phone_hash FROM ${client(phoneClaims)}.billing_free_plan_claims
        ORDER BY shop_domain`;
      expect(rows).toEqual([
        { shop_domain: 'first.myshopify.com', phone_hash: phoneHash },
        { shop_domain: 'legacy.myshopify.com', phone_hash: null },
        { shop_domain: 'third.myshopify.com', phone_hash: 'c'.repeat(64) },
      ]);
    } finally {
      await client.unsafe(`DROP SCHEMA "${phoneClaims}" CASCADE`);
    }
  });

  it('backfills claim phone hashes oldest first and leaves duplicates domain-only', async () => {
    const backfill = `${namespace}_claim_backfill`;
    await client.unsafe(`CREATE SCHEMA "${backfill}"`);
    const scoped = postgres(databaseUrl, {
      max: 1,
      onnotice: () => undefined,
      connection: { search_path: backfill },
    });
    try {
      await scoped.unsafe(
        `CREATE TABLE integrations ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "platform_type" text NOT NULL, "platform_store_url" text NOT NULL, "merchant_whatsapp_phone" text, UNIQUE ("platform_type", "platform_store_url"))`,
      );
      await scoped.unsafe(
        `CREATE TABLE billing_free_plan_claims ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "org_id" uuid, "platform_type" text NOT NULL, "shop_domain" text NOT NULL, "claimed_at" timestamptz DEFAULT now(), "updated_at" timestamptz DEFAULT now(), CONSTRAINT "billing_free_plan_claims_platform_shop_key" UNIQUE("platform_type","shop_domain"))`,
      );
      const migration = readFileSync(
        resolve(__dirname, '../drizzle/0102_free_plan_claim_phone.sql'),
        'utf8',
      );
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await scoped.unsafe(statement);
      }

      await scoped`INSERT INTO integrations (platform_type, platform_store_url, merchant_whatsapp_phone) VALUES
        ('shopify', 'First.myshopify.com', '+201001234567'),
        ('shopify', 'second.myshopify.com', '+201001234567'),
        ('shopify', 'nophone.myshopify.com', NULL)`;
      await scoped`INSERT INTO billing_free_plan_claims (platform_type, shop_domain, claimed_at) VALUES
        ('shopify', 'first.myshopify.com', '2026-01-01T00:00:00Z'),
        ('shopify', 'second.myshopify.com', '2026-02-01T00:00:00Z'),
        ('shopify', 'nophone.myshopify.com', '2026-03-01T00:00:00Z'),
        ('shopify', 'deleted.myshopify.com', '2026-04-01T00:00:00Z')`;

      const key = 'k'.repeat(32);
      const expected = { scanned: 4, updated: 1, duplicate: 1, noPhone: 2 };
      await expect(
        backfillFreePlanClaimPhones(scoped, { apply: false, key }),
      ).resolves.toEqual(expected);
      const untouched = await scoped<{ n: number }[]>`
        SELECT count(*)::int AS n FROM billing_free_plan_claims WHERE phone_hash IS NOT NULL`;
      expect(untouched[0].n).toBe(0);

      await expect(
        backfillFreePlanClaimPhones(scoped, { apply: true, key }),
      ).resolves.toEqual(expected);
      const rows = await scoped<
        { shop_domain: string; phone_hash: string | null }[]
      >`
        SELECT shop_domain, phone_hash FROM billing_free_plan_claims ORDER BY claimed_at`;
      expect(rows.map((row) => row.phone_hash)).toEqual([
        hashClaimPhone('+201001234567', key),
        null,
        null,
        null,
      ]);

      // Re-running finds the first claim done and changes nothing.
      await expect(
        backfillFreePlanClaimPhones(scoped, { apply: true, key }),
      ).resolves.toEqual({ scanned: 3, updated: 0, duplicate: 1, noPhone: 2 });
    } finally {
      await scoped.end();
      await client.unsafe(`DROP SCHEMA "${backfill}" CASCADE`);
    }
  });

  it('applies the onboarding v2 migration re-runnably with tenant-safe product events', async () => {
    const onboarding = `${namespace}_onboarding`;
    await client.unsafe(`CREATE SCHEMA "${onboarding}"`);
    try {
      await client.unsafe(
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF; END $$`,
      );
      const migration = readFileSync(
        resolve(__dirname, '../drizzle/0042_onboarding_v2.sql'),
        'utf8',
      );
      const apply = () =>
        client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL search_path TO "${onboarding}"`);
          for (const statement of migration.split('--> statement-breakpoint')) {
            if (statement.trim()) await tx.unsafe(statement);
          }
        });
      await client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${onboarding}"`);
        await tx.unsafe(
          `CREATE FUNCTION uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
        );
        await tx.unsafe(`CREATE TABLE organizations ("id" uuid PRIMARY KEY)`);
        await tx.unsafe(
          `CREATE TABLE integrations ("id" uuid PRIMARY KEY, "org_id" uuid NOT NULL REFERENCES organizations("id") ON DELETE cascade, CONSTRAINT "integrations_id_org_id_key" UNIQUE ("id", "org_id"))`,
        );
        await tx.unsafe(
          `CREATE TABLE admin_store_lifecycles ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "integration_id" uuid NOT NULL)`,
        );
      });

      await apply();
      await apply();

      const orgId = randomUUID();
      const otherOrgId = randomUUID();
      const integrationId = randomUUID();
      const events = `"${onboarding}".product_events`;
      await client.unsafe(
        `INSERT INTO "${onboarding}".organizations (id) VALUES ('${orgId}'), ('${otherOrgId}')`,
      );
      await client.unsafe(
        `INSERT INTO "${onboarding}".integrations (id, org_id) VALUES ('${integrationId}', '${orgId}')`,
      );
      await client.unsafe(
        `INSERT INTO ${events} (org_id, integration_id, name) VALUES ('${orgId}', '${integrationId}', 'test_sent')`,
      );
      await expect(
        client.unsafe(
          `INSERT INTO ${events} (org_id, integration_id, name) VALUES ('${otherOrgId}', '${integrationId}', 'test_sent')`,
        ),
      ).rejects.toMatchObject({ code: '23503' });

      const columns = await client<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = ${onboarding} AND table_name = 'admin_store_lifecycles'
        ORDER BY column_name`;
      expect(columns.map((row) => row.column_name)).toEqual(
        expect.arrayContaining([
          'credits_80_at',
          'first_real_confirmed_at',
          'setup_completed_at',
          'test_confirmed_at',
          'test_sent_at',
          'test_skipped_at',
        ]),
      );

      await client.unsafe(
        `DELETE FROM "${onboarding}".integrations WHERE id = '${integrationId}'`,
      );
      const remaining = await client.unsafe(`SELECT id FROM ${events}`);
      expect(remaining).toHaveLength(0);
    } finally {
      await client.unsafe(`DROP SCHEMA "${onboarding}" CASCADE`);
    }
  });

  it('concurrent identical producer deliveries insert one row and enqueue once', async () => {
    const { producer, queue, input } = setup();
    const results = await Promise.all([
      producer.ingest(input),
      producer.ingest(input),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        { enqueued: true },
        { enqueued: false, duplicate: true },
      ]),
    );
    const rows = await db.select().from(schema.webhookEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'pending',
      idempotencyKey: 'delivery-1',
      rawPayload: input.rawPayload,
    });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('different delivery IDs for the same order produce two events and two enqueues', async () => {
    const { producer, queue, input } = setup();
    await Promise.all([
      producer.ingest(input),
      producer.ingest({ ...input, idempotencyKey: 'delivery-2' }),
    ]);
    expect(await db.select().from(schema.webhookEvents)).toHaveLength(2);
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  it('recovers a durable pending row after Redis becomes available', async () => {
    const { producer, queue, input } = setup();
    queue.add.mockRejectedValueOnce(new Error('synthetic queue outage'));
    await expect(producer.ingest(input)).resolves.toEqual({ enqueued: false });
    await client`UPDATE ${client(namespace)}.webhook_events SET next_dispatch_at = NOW() - INTERVAL '1 second'`;
    await expect(producer.ingest(input)).resolves.toEqual({
      enqueued: true,
      duplicate: true,
    });
    expect(await db.select().from(schema.webhookEvents)).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempts: 0,
        dispatchAttempts: 2,
        lastDispatchError: null,
      }),
    ]);
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  it('allows identical provider delivery IDs for different source stores', async () => {
    const first = setup('one.myshopify.com');
    const second = setup('two.myshopify.com');
    await expect(
      Promise.all([
        first.producer.ingest(first.input),
        second.producer.ingest(second.input),
      ]),
    ).resolves.toEqual([{ enqueued: true }, { enqueued: true }]);
    expect(await db.select().from(schema.webhookEvents)).toHaveLength(2);
  });

  it('atomically fences concurrent processing and keeps completion replay-safe', async () => {
    const { producer, queue, input } = setup();
    await producer.ingest(input);
    const [persisted] = await db.select().from(schema.webhookEvents);

    const claims = await Promise.all([
      repository.claimForProcessing(
        persisted.id,
        new Date(Date.now() + 60_000).toISOString(),
      ),
      repository.claimForProcessing(
        persisted.id,
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ]);
    expect(claims).toEqual(expect.arrayContaining(['claimed', 'busy']));

    await repository.markCompleted(persisted.id);
    await expect(
      repository.claimForProcessing(
        persisted.id,
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ).resolves.toBe('terminal');
    queue.add.mockClear();
    const dispatcher = new WebhookDispatchService(
      queue as never,
      repository,
      new ConfigService(),
    );
    await expect(dispatcher.dispatchById(persisted.id)).resolves.toBe(
      'not_claimed',
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('reclaims an expired processing lease with a new dispatch generation', async () => {
    const { producer, queue, input } = setup();
    await producer.ingest(input);
    const [persisted] = await db.select().from(schema.webhookEvents);
    await repository.claimForProcessing(
      persisted.id,
      new Date(Date.now() - 1_000).toISOString(),
    );
    queue.add.mockClear();
    const dispatcher = new WebhookDispatchService(
      queue as never,
      repository,
      new ConfigService(),
    );

    await expect(dispatcher.dispatchById(persisted.id)).resolves.toBe(
      'dispatched',
    );
    // The job id ends in the claim's lease timestamp so a redispatch after
    // `resetForRedispatch` never collides with a retained completed job.
    expect(queue.add).toHaveBeenCalledWith(
      WebhookJobType.ORDER_CREATE,
      expect.objectContaining({ webhookEventId: persisted.id }),
      expect.objectContaining({
        jobId: expect.stringMatching(
          new RegExp(`^webhook-event-${persisted.id}-dispatch-2-\\d+$`),
        ) as unknown,
      }),
    );
    await expect(repository.findById(persisted.id)).resolves.toMatchObject({
      status: 'pending',
      dispatchAttempts: 2,
      processingLeaseUntil: null,
    });
  });

  it('actual persistence rejects an absent store domain', async () => {
    await expect(
      repository.insertIfNew({
        platform: 'shopify',
        jobType: WebhookJobType.ORDER_CREATE,
        idempotencyKey: 'missing-domain',
        storeDomain: undefined as unknown as string,
        rawPayload: {},
      }),
    ).rejects.toThrow();
    expect(await db.select().from(schema.webhookEvents)).toHaveLength(0);
  });

  describe('customer redaction', () => {
    const redactNamespace = `${namespace}_redact`;
    const redactClient = postgres(databaseUrl, {
      max: 2,
      connect_timeout: 5,
      onnotice: () => undefined,
      connection: { search_path: `${redactNamespace},public` },
    });
    const redactDb = drizzle(redactClient, { schema });
    const shopDomain = 'redact.myshopify.com';
    const orgId = randomUUID();
    const integrationId = randomUUID();
    const otherIntegrationId = randomUUID();

    /** A table as the application schema declares it; no foreign keys. */
    async function scaffold(table: PgTable) {
      const definition = getTableConfig(table);
      const dialect = new PgDialect();
      const columns = definition.columns.map((column) => {
        let result = `"${column.name}" ${column.getSQLType()}`;
        if (column.notNull) result += ' NOT NULL';
        if (column.primary) result += ' PRIMARY KEY';
        if (column.default !== undefined) {
          const value = column.default;
          result +=
            ' DEFAULT ' +
            (value instanceof SQL
              ? dialect.sqlToQuery(value).sql
              : typeof value === 'boolean' || typeof value === 'number'
                ? String(value)
                : `'${(typeof value === 'string' ? value : JSON.stringify(value)).replaceAll("'", "''")}'`);
        }
        return result;
      });
      await redactClient.unsafe(
        `CREATE TABLE "${definition.name}" (${columns.join(', ')})`,
      );
    }

    async function seedOrder(values: {
      externalOrderId: string;
      customerPhone: string;
      customerEmail?: string;
      customerId?: string;
      integration?: string;
    }) {
      const rawPayload = {
        id: Number(values.externalOrderId),
        email: values.customerEmail,
        customer: values.customerId ? { id: Number(values.customerId) } : null,
        shipping_address: { phone: values.customerPhone },
      };
      const [order] = await redactDb
        .insert(schema.orders)
        .values({
          orgId,
          integrationId: values.integration ?? integrationId,
          externalOrderId: values.externalOrderId,
          customerPhone: values.customerPhone,
          customerName: 'Synthetic Customer',
          customerEmail: values.customerEmail,
          rawPayload,
          shippingAddress: '1 Synthetic Street',
        })
        .returning();
      await redactDb.insert(schema.verifications).values({
        orgId,
        orderId: order.id,
        metadata: { customerName: 'Synthetic Customer' },
      });
      await redactDb.insert(schema.webhookEvents).values({
        platform: 'shopify',
        jobType: 'order.create',
        idempotencyKey: `delivery-${values.externalOrderId}`,
        storeDomain: shopDomain,
        orgId,
        integrationId: values.integration ?? integrationId,
        orderId: order.id,
        rawPayload,
      });
      return order;
    }

    function gdprService() {
      const integrations = {
        findByPlatformDomain: jest
          .fn()
          .mockResolvedValue({ id: integrationId, orgId }),
      };
      return new ShopifyGdprWebhookService(
        new OrdersRepository(redactDb),
        integrations as never,
        new WebhookEventsRepository(redactDb),
        {} as never,
        new PhoneService(),
        new CustomerPhoneHasher(new ConfigService({})),
        { deleteByPhoneHashes: () => Promise.resolve(0) } as never,
      );
    }

    beforeAll(async () => {
      await client.unsafe(`CREATE SCHEMA "${redactNamespace}"`);
      await redactClient.unsafe(
        `CREATE FUNCTION "${redactNamespace}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
      );
      for (const candidate of Object.values(schema)) {
        if (
          typeof candidate === 'function' &&
          'enumName' in candidate &&
          'enumValues' in candidate
        ) {
          const values = candidate.enumValues as string[];
          await redactClient.unsafe(
            `CREATE TYPE "${redactNamespace}"."${String(candidate.enumName)}" AS ENUM (${values.map((value) => `'${value}'`).join(', ')})`,
          );
        }
      }
      for (const table of [
        schema.orders,
        schema.verifications,
        schema.webhookEvents,
        schema.customerMessages,
        // Customer redact also clears the store's replies.
        schema.customerMessageReplies,
        // And the erased customers' history.
        schema.customerOrderOutcomes,
        schema.customerPhoneArchive,
        schema.verificationDeposits,
        schema.verificationDepositReceipts,
        schema.metaWebhookEvents,
        schema.whatsappConnections,
      ])
        await scaffold(table);
      await redactClient.unsafe(
        `CREATE UNIQUE INDEX ON webhook_events (platform, store_domain, idempotency_key)`,
      );
    });

    afterAll(async () => {
      try {
        await client.unsafe(
          `DROP SCHEMA IF EXISTS "${redactNamespace}" CASCADE`,
        );
      } finally {
        await redactClient.end({ timeout: 5 });
      }
    });

    beforeEach(async () => {
      await redactClient`DELETE FROM webhook_events`;
      await redactClient`DELETE FROM verifications`;
      await redactClient`DELETE FROM orders`;
    });

    it('redacts a customer without a phone by id and email, leaving other customers and stores alone', async () => {
      const mine = await seedOrder({
        externalOrderId: '5001',
        customerPhone: '+966501110001',
        customerId: '9177889997097',
      });
      const byEmail = await seedOrder({
        externalOrderId: '5002',
        customerPhone: '+966501110002',
        customerEmail: 'Mine@Example.com',
      });
      const someoneElse = await seedOrder({
        externalOrderId: '5003',
        customerPhone: '+966501110003',
        customerId: '1111',
        customerEmail: 'other@example.com',
      });
      const otherStore = await seedOrder({
        externalOrderId: '5004',
        customerPhone: '+966501110004',
        customerId: '9177889997097',
        integration: otherIntegrationId,
      });
      // An order Akeed skipped: only its webhook payload holds the customer.
      await redactDb.insert(schema.webhookEvents).values({
        platform: 'shopify',
        jobType: 'order.create',
        idempotencyKey: 'delivery-skipped',
        storeDomain: shopDomain,
        orgId,
        integrationId,
        rawPayload: { id: 5005, customer: { id: 9177889997097 } },
        status: 'skipped',
      });

      await gdprService().handleCustomerRedact(
        {
          customer: { id: '9177889997097', email: 'mine@example.com' },
          orders_to_redact: [],
        },
        shopDomain,
        'redact-delivery-1',
        'customers/redact',
      );

      const orderRows = await redactDb.select().from(schema.orders);
      const byId = new Map(orderRows.map((row) => [row.id, row]));
      for (const id of [mine.id, byEmail.id]) {
        expect(byId.get(id)).toMatchObject({
          customerPhone: '',
          customerName: null,
          customerEmail: null,
          rawPayload: {},
          shippingAddress: null,
        });
      }
      for (const id of [someoneElse.id, otherStore.id]) {
        expect(byId.get(id)?.customerName).toBe('Synthetic Customer');
      }

      const verificationRows = await redactDb
        .select()
        .from(schema.verifications);
      for (const row of verificationRows) {
        expect(row.metadata).toEqual(
          [mine.id, byEmail.id].includes(row.orderId)
            ? {}
            : { customerName: 'Synthetic Customer' },
        );
      }

      const eventRows = await redactDb.select().from(schema.webhookEvents);
      const payloadOf = (key: string) =>
        eventRows.find((row) => row.idempotencyKey === key)?.rawPayload;
      expect(payloadOf('delivery-5001')).toEqual({});
      expect(payloadOf('delivery-5002')).toEqual({});
      expect(payloadOf('delivery-skipped')).toEqual({});
      expect(payloadOf('delivery-5003')).not.toEqual({});
      expect(payloadOf('delivery-5004')).not.toEqual({});
      expect(payloadOf('redact-delivery-1')).toEqual({
        customer: { id: '9177889997097' },
        orders_to_redact: [],
      });
    });

    it('replays a stored redaction request: counts first, then applies', async () => {
      const order = await seedOrder({
        externalOrderId: '6001',
        customerPhone: '+966501110010',
        customerId: '8886487220521',
      });
      const [request] = await redactDb
        .insert(schema.webhookEvents)
        .values({
          platform: 'shopify',
          jobType: 'customers/redact',
          idempotencyKey: 'old-redact-delivery',
          storeDomain: shopDomain,
          orgId,
          integrationId,
          rawPayload: {
            customer: { id: '8886487220521', email: 'x@example.com' },
          },
        })
        .returning();

      await expect(
        replayShopifyCustomerRedactions(redactDb, {}),
      ).rejects.toThrow('--store-domain');

      const dryRun = await replayShopifyCustomerRedactions(redactDb, {
        storeDomain: shopDomain,
      });
      expect(dryRun).toEqual([
        {
          webhookEventId: request.id,
          storeDomain: shopDomain,
          outcome: 'would_redact',
          orders: 1,
          verifications: 1,
          webhookEvents: 1,
        },
      ]);
      const [untouched] = await redactDb
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, order.id));
      expect(untouched.customerName).toBe('Synthetic Customer');

      const applied = await replayShopifyCustomerRedactions(redactDb, {
        storeDomain: shopDomain,
        apply: true,
      });
      expect(applied[0]).toMatchObject({ outcome: 'redacted', orders: 1 });
      const [redacted] = await redactDb
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, order.id));
      expect(redacted).toMatchObject({ customerName: null, rawPayload: {} });
      const [requestRow] = await redactDb
        .select()
        .from(schema.webhookEvents)
        .where(eq(schema.webhookEvents.id, request.id));
      expect(requestRow.rawPayload).toEqual({
        customer: { id: '8886487220521' },
        orders_to_redact: [],
      });

      const again = await replayShopifyCustomerRedactions(redactDb, {
        storeDomain: shopDomain,
        apply: true,
      });
      expect(again[0]).toMatchObject({
        orders: 0,
        verifications: 0,
        webhookEvents: 0,
      });
    });
  });
});

describe('Shopify auth joined access contract', () => {
  const authNamespace = `shopify_auth_${randomUUID().replaceAll('-', '')}`;
  const authClient = postgres(databaseUrl, {
    max: 2,
    prepare: false,
    connect_timeout: 5,
    onnotice: () => undefined,
    connection: { search_path: `${authNamespace},public` },
  });
  const authDb = drizzle(instrumentPostgresClient(authClient), { schema });
  const access = new IntegrationsRepository(
    authDb as never,
    new ConfigService(),
  );
  const orgId = randomUUID();
  const foreignOrg = randomUUID();
  const shop = 'auth-synthetic.myshopify.com';
  let created = false;
  beforeAll(async () => {
    await authClient`CREATE SCHEMA ${authClient(authNamespace)}`;
    created = true;
    await authClient.unsafe(
      `CREATE FUNCTION "${authNamespace}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
    );
    for (const definition of [
      schema.integrationDefaultLanguage,
      schema.integrationOnboardingStatus,
      schema.integrationBillingPlanId,
    ]) {
      await authClient.unsafe(
        `CREATE TYPE "${authNamespace}"."${definition.enumName}" AS ENUM (${definition.enumValues.map((value: string) => `'${value.replaceAll("'", "''")}'`).join(', ')})`,
      );
    }
    for (const table of [schema.integrations, schema.memberships]) {
      const definition = getTableConfig(table);
      const dialect = new PgDialect();
      const columns = definition.columns.map((column) => {
        let result = `"${column.name}" ${column.getSQLType()}`;
        if (column.notNull) result += ' NOT NULL';
        if (column.primary) result += ' PRIMARY KEY';
        if (column.default !== undefined) {
          const value = column.default;
          result +=
            ' DEFAULT ' +
            (value instanceof SQL
              ? dialect.sqlToQuery(value).sql
              : typeof value === 'boolean' || typeof value === 'number'
                ? String(value)
                : "'" +
                  (typeof value === 'string'
                    ? value
                    : JSON.stringify(value)
                  ).replaceAll("'", "''") +
                  "'");
        }
        return result;
      });
      await authClient.unsafe(
        `CREATE TABLE "${definition.name}" (${columns.join(', ')})`,
      );
    }
  });
  afterAll(async () => {
    try {
      if (created)
        await authClient`DROP SCHEMA ${authClient(authNamespace)} CASCADE`;
    } finally {
      await authClient.end({ timeout: 5 });
    }
  });
  beforeEach(async () => {
    await authDb.delete(schema.memberships);
    await authDb.delete(schema.integrations);
    await authDb.insert(schema.integrations).values({
      id: randomUUID(),
      orgId,
      platformType: 'shopify',
      platformStoreUrl: shop,
      isActive: true,
    });
  });
  it('returns the integration and only its members in one statement with deterministic owner-first order', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    await authDb.insert(schema.memberships).values([
      {
        id: ids[2],
        orgId,
        userId: randomUUID(),
        role: 'viewer',
        createdAt: '2020-01-01T00:00:00Z',
      },
      {
        id: ids[1],
        orgId,
        userId: randomUUID(),
        role: 'owner',
        createdAt: '2021-01-01T00:00:00Z',
      },
      {
        id: ids[0],
        orgId,
        userId: randomUUID(),
        role: 'owner',
        createdAt: '2021-01-01T00:00:00Z',
      },
      {
        id: randomUUID(),
        orgId: foreignOrg,
        userId: randomUUID(),
        role: 'owner',
      },
    ]);
    const context = createRequestContext();
    const result = await runRequestContext(context, () =>
      access.findShopifyAccessByDomain(shop),
    );
    expect(context.db.count).toBe(1);
    expect(result?.integration.orgId).toBe(orgId);
    expect(result?.memberships.map((member) => member.id)).toEqual([
      ids[0],
      ids[1],
      ids[2],
    ]);
  });
  it('preserves memberless and inactive integrations and returns undefined for an unknown shop', async () => {
    expect((await access.findShopifyAccessByDomain(shop))?.memberships).toEqual(
      [],
    );
    await authDb.update(schema.integrations).set({ isActive: false });
    expect(
      (await access.findShopifyAccessByDomain(shop))?.integration.isActive,
    ).toBe(false);
    expect(
      await access.findShopifyAccessByDomain('unknown.myshopify.com'),
    ).toBeUndefined();
  });
});
