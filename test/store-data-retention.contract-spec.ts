import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../src/infrastructure/database';
import * as tables from '../src/infrastructure/database/schema';
import type { DrizzleDB } from '../src/infrastructure/database/database.provider';
import {
  StoreDataDeletionBlockedError,
  StoreDataDeletionRepository,
  type StoreIdentity,
} from '../src/infrastructure/database/repositories/store-data-deletion.repository';
import {
  WEBHOOK_EVENT_RETENTION_MS,
  WebhookEventsRetentionRepository,
} from '../src/infrastructure/database/repositories/webhook-events-retention.repository';
import { WebhookEventsRepository } from '../src/infrastructure/database/repositories/webhook-events.repository';
import { cleanupWebhookEventsBacklog } from '../scripts/cleanup-webhook-events-backlog';
import { ConfigService } from '@nestjs/config';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';
import { CustomerOrderOutcomesRepository } from '../src/infrastructure/database/repositories/customer-order-outcomes.repository';
import { CustomerPhoneArchiveRepository } from '../src/infrastructure/database/repositories/customer-phone-archive.repository';
import { NETWORK_MIN_STORE_ORDERS } from '../src/infrastructure/database/repositories/customer-phone-archive.sql';
import { CustomerPhoneExclusionsRepository } from '../src/infrastructure/database/repositories/customer-phone-exclusions.repository';
import { CustomerPhoneExclusionsService } from '../src/modules/customer-history/customer-phone-exclusions.service';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { CustomerHistoryService } from '../src/modules/customer-history/customer-history.service';
import { CustomerPhoneHasher } from '../src/shared/customers/customer-phone-hasher';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { VerificationAutoCancellationsRepository } from '../src/infrastructure/database/repositories/verification-auto-cancellations.repository';
import { ShopifyBillingWebhookService } from '../src/infrastructure/spokes/shopify/services/shopify-billing-webhook.service';
import { ShopifyGdprWebhookService } from '../src/infrastructure/spokes/shopify/services/shopify-gdpr-webhook.service';
import { ShopifyUninstallRetentionService } from '../src/infrastructure/spokes/shopify/uninstall-retention/shopify-uninstall-retention.service';
import { SHOPIFY_UNINSTALL_DATA_RETENTION_MS } from '../src/shared/commerce/shopify-data-retention';
import { PhoneService } from '../src/shared/services/phone.service';
import {
  AUTOMATION_FINAL_STATUSES,
  isRetryableVerificationReason,
} from '../src/shared/verification/verification-lifecycle';
import { CAPACITY_BLOCK_REASONS } from '../src/shared/verification/capacity-block';

/* eslint-disable @typescript-eslint/no-require-imports */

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

const namespace = `e01_retention_${randomUUID().replaceAll('-', '')}`;
const client = postgres(testDatabaseUrl(), {
  max: 4,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema }) as unknown as DrizzleDB;
const phoneHasher = new CustomerPhoneHasher(new ConfigService({}));
const deletion = new StoreDataDeletionRepository(db, phoneHasher);
const history = new CustomerHistoryService(
  new CustomerOrderOutcomesRepository(db),
  new ConfigService({}),
);
const phoneArchive = new CustomerPhoneArchiveRepository(db);
const exclusions = new CustomerPhoneExclusionsService(
  new CustomerPhoneExclusionsRepository(db),
  phoneHasher,
);
const retention = new WebhookEventsRetentionRepository(db);
const events = new WebhookEventsRepository(db as never);
let createdSchema = false;

const HOUR = 3_600_000;
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

/**
 * Every table from the application schema with its real constraints and FK
 * delete actions (generated by drizzle-kit from `schema.ts`). RLS policies,
 * views and the Supabase `auth` schema are left out: nothing here needs them.
 */
async function createSchema(): Promise<void> {
  const kit = require(
    resolve(__dirname, '../node_modules/drizzle-kit/api.js'),
  ) as {
    generateDrizzleJson: (imports: Record<string, unknown>) => unknown;
    generateMigration: (from: unknown, to: unknown) => Promise<string[]>;
  };
  const statements = await kit.generateMigration(
    kit.generateDrizzleJson({}),
    kit.generateDrizzleJson(tables as Record<string, unknown>),
  );
  await client.unsafe(
    `CREATE FUNCTION "${namespace}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
  );
  for (const statement of statements) {
    if (
      /^\s*(CREATE POLICY|CREATE VIEW|CREATE SCHEMA)/.test(statement) ||
      /ENABLE ROW LEVEL SECURITY/.test(statement) ||
      /"auth"\./.test(statement)
    )
      continue;
    // `db:pull` left operator classes on some index definitions that do not
    // match their column types; the default class is right for every index.
    const ddl = /^\s*CREATE (UNIQUE )?INDEX/.test(statement)
      ? statement.replace(/\s+[a-z0-9_]+_ops\b/g, '')
      : statement;
    await client.unsafe(ddl.replaceAll('"public".', `"${namespace}".`));
  }
}

/**
 * Inserts a row, filling every NOT NULL column without a default that the
 * caller left out with a synthetic value of its type.
 */
const requiredColumns = new Map<
  string,
  Array<{ name: string; type: string; udt: string }>
>();
async function seed(
  table: string,
  values: Record<string, unknown>,
): Promise<string | undefined> {
  if (!requiredColumns.has(table)) {
    const rows = await client<
      Array<{ name: string; type: string; udt: string }>
    >`
      SELECT column_name AS name, data_type AS type, udt_name AS udt
      FROM information_schema.columns
      WHERE table_schema = ${namespace} AND table_name = ${table}
        AND is_nullable = 'NO' AND column_default IS NULL`;
    requiredColumns.set(table, [...rows]);
  }
  const row: Record<string, unknown> = { ...values };
  for (const column of requiredColumns.get(table)!) {
    if (column.name in row) continue;
    if (column.type === 'uuid') row[column.name] = randomUUID();
    else if (column.type === 'integer' || column.type === 'bigint')
      row[column.name] = 1;
    else if (column.type === 'numeric') row[column.name] = '0';
    else if (column.type === 'boolean') row[column.name] = false;
    else if (column.type.startsWith('timestamp'))
      row[column.name] = NOW.toISOString();
    else if (column.type === 'date') row[column.name] = '2026-11-01';
    else if (column.type === 'jsonb') row[column.name] = {};
    else if (column.type === 'ARRAY') row[column.name] = [];
    else if (column.type === 'USER-DEFINED') {
      const [label] = await client<Array<{ label: string }>>`
        SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = ${column.udt} ORDER BY e.enumsortorder LIMIT 1`;
      row[column.name] = label.label;
    } else row[column.name] = `synthetic-${column.name}-${randomUUID()}`;
  }
  const columns = Object.keys(row);
  const [inserted] = await client.unsafe<Array<{ id?: string }>>(
    `INSERT INTO "${namespace}"."${table}" (${columns.map((c) => `"${c}"`).join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
     RETURNING *`,
    columns.map((c) => {
      const value = row[c];
      return value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
        ? JSON.stringify(value)
        : value;
    }) as never[],
  );
  return inserted?.id;
}

async function countWhere(table: string, where: string): Promise<number> {
  const [row] = await client.unsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM "${namespace}"."${table}" WHERE ${where}`,
  );
  return row.n;
}

const orderPayload = {
  id: 1001,
  phone: '+201000000000',
  shipping_address: { name: 'Synthetic Customer', address1: '1 Test St' },
};

interface SeededStore extends StoreIdentity {
  orderId: string;
  verificationId: string;
  dispatchId: string;
  changeRequestId: string;
  batchId: string;
  wabaId: string;
}

let webhookSequence = 0;
async function webhook(
  values: Record<string, unknown> & { storeDomain: string; platform?: string },
): Promise<string> {
  const { storeDomain, platform, ...rest } = values;
  return (await seed('webhook_events', {
    platform: platform ?? 'shopify',
    job_type: 'order.create',
    idempotency_key: `delivery-${++webhookSequence}`,
    store_domain: storeDomain,
    raw_payload: orderPayload,
    status: 'completed',
    received_at: ago(72 * HOUR),
    ...rest,
  }))!;
}

/** A store with data in every inventory table. */
async function seedStore(label: string): Promise<SeededStore> {
  const orgId = (await seed('organizations', { name: `${label} org` }))!;
  const storeDomain = `${label}-${randomUUID().slice(0, 8)}.myshopify.com`;
  const integrationId = (await seed('integrations', {
    org_id: orgId,
    platform_type: 'shopify',
    platform_store_url: storeDomain,
  }))!;
  await seed('memberships', { org_id: orgId, user_id: randomUUID() });
  await seed('integration_monthly_usage', {
    org_id: orgId,
    integration_id: integrationId,
  });
  await seed('admin_store_lifecycles', {
    org_id: orgId,
    integration_id: integrationId,
  });
  const orderId = (await seed('orders', {
    org_id: orgId,
    integration_id: integrationId,
    external_order_id: `${label}-1001`,
    customer_phone: '+201000000000',
    customer_name: 'Synthetic Customer',
    raw_payload: orderPayload,
  }))!;
  const verificationId = (await seed('verifications', {
    org_id: orgId,
    order_id: orderId,
  }))!;
  const providerMessageId = `wamid.${label}.out`;
  const replyMessageId = `wamid.${label}.in`;
  const dispatchId = (await seed('verification_message_dispatches', {
    org_id: orgId,
    integration_id: integrationId,
    verification_id: verificationId,
    kind: 'initial',
    generation: 1,
    accounting_mode: 'periodic_plan',
    sender_kind: 'akeed_system',
    provider_message_id: providerMessageId,
    recipient_hash: 'synthetic-hash',
  }))!;
  await seed('verification_reply_events', {
    org_id: orgId,
    verification_id: verificationId,
    kind: 'unresolved_reply',
    provider_message_id: replyMessageId,
  });
  await seed('verification_service_messages', {
    org_id: orgId,
    verification_id: verificationId,
    dispatch_id: dispatchId,
    kind: 'acknowledgment',
    state: 'claimed',
    sender_kind: 'akeed_system',
  });
  await seed('verification_auto_cancellations', {
    org_id: orgId,
    verification_id: verificationId,
    order_id: orderId,
    integration_id: integrationId,
    status: 'scheduled',
  });
  await seed('verification_auto_cancellation_events', {
    org_id: orgId,
    verification_id: verificationId,
    event: 'scheduled',
  });
  const changeRequestId = (await seed('verification_change_requests', {
    org_id: orgId,
    integration_id: integrationId,
    order_id: orderId,
    verification_id: verificationId,
    source_dispatch_id: dispatchId,
    status: 'open',
    sender_kind: 'akeed_system',
    opened_event_id: `evt-${label}`,
  }))!;
  await seed('verification_change_request_events', {
    org_id: orgId,
    change_request_id: changeRequestId,
    verification_id: verificationId,
    event: 'opened',
    actor_kind: 'customer',
  });
  await seed('customer_messages', {
    org_id: orgId,
    verification_id: verificationId,
    provider_message_id: replyMessageId,
    customer_phone: '201000000000',
    body: 'synthetic reply',
  });
  await seed('commerce_outcome_syncs', {
    org_id: orgId,
    integration_id: integrationId,
    order_id: orderId,
    action: 'customer_confirmation',
    state: 'pending',
  });
  const batchId = (await seed('order_import_batches', {
    org_id: orgId,
    integration_id: integrationId,
    status: 'draft',
    file_format: 'csv',
    short_code: Array.from(
      { length: 6 },
      () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(Math.random() * 32)],
    ).join(''),
  }))!;
  await seed('order_import_rows', {
    org_id: orgId,
    batch_id: batchId,
    raw: { phone: '+201000000000' },
  });
  await seed('provider_message_receipts', {
    provider_message_id: providerMessageId,
    status: 'delivered',
  });
  const wabaId = `waba-${label}`;
  await seed('meta_webhook_events', {
    dedupe_hash: randomUUID(),
    field: 'messages',
    waba_id: 'shared-waba',
    status: 'succeeded',
    payload: JSON.stringify({
      entry: [
        {
          id: 'shared-waba',
          changes: [
            {
              value: {
                statuses: [
                  { id: providerMessageId, recipient_id: '201000000000' },
                ],
              },
            },
          ],
        },
      ],
    }),
  });
  await seed('meta_webhook_events', {
    dedupe_hash: randomUUID(),
    field: 'messages',
    waba_id: 'shared-waba',
    status: 'succeeded',
    payload: JSON.stringify({
      entry: [
        {
          id: 'shared-waba',
          changes: [
            {
              value: {
                messages: [
                  {
                    id: replyMessageId,
                    from: '201000000000',
                    context: { id: providerMessageId },
                    text: { body: 'synthetic reply' },
                  },
                ],
              },
            },
          ],
        },
      ],
    }),
  });

  // Webhook rows: linked, unlinked completed, skipped, failed, pending, a
  // GDPR request and one matched only by the store's domain.
  await webhook({
    storeDomain,
    org_id: orgId,
    integration_id: integrationId,
    order_id: orderId,
  });
  await webhook({ storeDomain, org_id: orgId, integration_id: integrationId });
  await webhook({
    storeDomain,
    org_id: orgId,
    integration_id: integrationId,
    status: 'skipped',
  });
  await webhook({
    storeDomain,
    org_id: orgId,
    integration_id: integrationId,
    status: 'failed',
  });
  await webhook({
    storeDomain,
    org_id: orgId,
    integration_id: integrationId,
    status: 'pending',
    received_at: ago(HOUR),
  });
  await webhook({
    storeDomain,
    org_id: orgId,
    integration_id: integrationId,
    job_type: 'customers/redact',
    raw_payload: { customer: { id: 1 } },
  });
  await webhook({ storeDomain, status: 'skipped' });

  return {
    orgId,
    integrationId,
    platform: 'shopify',
    storeDomain,
    orderId,
    verificationId,
    dispatchId,
    changeRequestId,
    batchId,
    wabaId,
  };
}

/** Rows a store owns in every inventory table. */
async function inventory(store: SeededStore): Promise<Record<string, number>> {
  const org = `org_id = '${store.orgId}'`;
  const ids = `('wamid.${store.storeDomain.split('-')[0]}.out', 'wamid.${store.storeDomain.split('-')[0]}.in')`;
  return {
    orders: await countWhere('orders', org),
    verifications: await countWhere('verifications', org),
    webhook_events: await countWhere(
      'webhook_events',
      `${org} OR store_domain = '${store.storeDomain}'`,
    ),
    verification_message_dispatches: await countWhere(
      'verification_message_dispatches',
      org,
    ),
    verification_reply_events: await countWhere(
      'verification_reply_events',
      org,
    ),
    verification_service_messages: await countWhere(
      'verification_service_messages',
      org,
    ),
    verification_auto_cancellations: await countWhere(
      'verification_auto_cancellations',
      org,
    ),
    verification_auto_cancellation_events: await countWhere(
      'verification_auto_cancellation_events',
      org,
    ),
    verification_change_requests: await countWhere(
      'verification_change_requests',
      org,
    ),
    verification_change_request_events: await countWhere(
      'verification_change_request_events',
      org,
    ),
    customer_messages: await countWhere('customer_messages', org),
    commerce_outcome_syncs: await countWhere('commerce_outcome_syncs', org),
    order_import_batches: await countWhere('order_import_batches', org),
    order_import_rows: await countWhere('order_import_rows', org),
    provider_message_receipts: await countWhere(
      'provider_message_receipts',
      `provider_message_id IN ${ids}`,
    ),
    meta_webhook_events: await countWhere(
      'meta_webhook_events',
      `payload LIKE '%wamid.${store.storeDomain.split('-')[0]}.%'`,
    ),
  };
}

describe('store data deletion and webhook retention (isolated PostgreSQL)', () => {
  beforeAll(async () => {
    await client`CREATE SCHEMA ${client(namespace)}`;
    createdSchema = true;
    await createSchema();
  });

  afterAll(async () => {
    try {
      if (createdSchema) await client`DROP SCHEMA ${client(namespace)} CASCADE`;
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  describe('FK cascades the routine relies on', () => {
    const cascades = [
      'verification_message_dispatches_verification_id_fkey',
      'verification_service_messages_verification_fkey',
      'verification_reply_events_verification_fkey',
      'verification_auto_cancellations_verification_fkey',
      'verification_auto_cancellation_events_verification_fkey',
      'verification_change_requests_verification_fkey',
      'verification_change_request_events_request_fkey',
      'verification_change_request_effects_request_fkey',
      'customer_messages_verification_fkey',
      'customer_order_outcomes_order_fkey',
      'customer_order_outcomes_verification_fkey',
      'order_import_rows_batch_id_fkey',
      'commerce_outcome_syncs_order_id_fkey',
      'webhook_events_org_id_fkey',
      'integrations_org_id_fkey',
      'memberships_org_id_fkey',
      'admin_store_lifecycles_integration_id_fkey',
    ];
    const migrations = readdirSync(resolve(__dirname, '../drizzle'))
      .filter((name) => name.endsWith('.sql'))
      .map((name) =>
        readFileSync(resolve(__dirname, '../drizzle', name), 'utf8'),
      )
      .join('\n');

    it.each(cascades)(
      '%s is ON DELETE CASCADE in the schema and in a migration',
      async (name) => {
        const [constraint] = await client<Array<{ action: string }>>`
          SELECT confdeltype AS action FROM pg_constraint c
          JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE n.nspname = ${namespace} AND c.conname = ${name}`;
        expect(constraint?.action).toBe('c');
        const declared = new RegExp(
          `${name}"?[\\s\\S]{0,400}?ON DELETE CASCADE`,
          'i',
        );
        expect(migrations).toMatch(declared);
      },
    );
  });

  describe('deleteStoreData', () => {
    it("keeps a deleted store's real orders and confirmations in the public totals", async () => {
      const target = await seedStore('tally');
      const real = `integration_id = '${target.integrationId}' AND NOT is_test AND external_order_id NOT LIKE 'akeed-test-%'`;
      await client.unsafe(
        `UPDATE "${namespace}".orders SET is_test = false WHERE integration_id = '${target.integrationId}'`,
      );
      await client.unsafe(
        `UPDATE "${namespace}".verifications SET confirmed_at = now(), confirmation_source = NULL
          WHERE order_id IN (SELECT id FROM "${namespace}".orders WHERE integration_id = '${target.integrationId}')`,
      );
      const realOrders = await countWhere('orders', real);
      expect(realOrders).toBeGreaterThan(0);
      const totals = async () => {
        const [row] = await client.unsafe<
          { orders: number; confirmed: number }[]
        >(
          `SELECT COALESCE(sum(orders_count), 0)::int AS orders, COALESCE(sum(confirmed_count), 0)::int AS confirmed
             FROM "${namespace}".deleted_store_order_totals`,
        );
        return row;
      };
      const before = await totals();

      await deletion.deleteStoreData(target, { scope: 'organization' });
      expect(await totals()).toEqual({
        orders: before.orders + realOrders,
        confirmed: before.confirmed + realOrders,
      });

      // A rerun finds no orders and records nothing more.
      await deletion.deleteStoreData(target, { scope: 'organization' });
      expect(await totals()).toEqual({
        orders: before.orders + realOrders,
        confirmed: before.confirmed + realOrders,
      });
    });

    it('removes every row of the store, linked or not, and leaves another store untouched', async () => {
      const target = await seedStore('alpha');
      const other = await seedStore('bravo');
      const otherBefore = await inventory(other);
      for (const [table, rows] of Object.entries(await inventory(target)))
        expect([table, rows]).toEqual([table, expect.any(Number)]);
      expect(Object.values(await inventory(target)).every((n) => n > 0)).toBe(
        true,
      );

      const counts = await deletion.deleteStoreData(target, {
        scope: 'store',
      });

      const after = await inventory(target);
      for (const [table, rows] of Object.entries(after))
        expect([table, rows]).toEqual([table, 0]);
      expect(counts.webhookEvents).toBe(7);
      expect(counts.orders).toBe(1);
      expect(counts.verifications).toBe(1);
      expect(counts.orderImportBatches).toBe(1);
      expect(counts.metaWebhookEvents).toBe(2);
      expect(counts.providerMessageReceipts).toBe(1);
      // Store scope keeps the account rows a reinstall reuses.
      expect(
        await countWhere('integrations', `id = '${target.integrationId}'`),
      ).toBe(1);
      expect(await countWhere('organizations', `id = '${target.orgId}'`)).toBe(
        1,
      );
      expect(await inventory(other)).toEqual(otherBefore);

      // Idempotent: a second run finds nothing.
      const again = await deletion.deleteStoreData(target, { scope: 'store' });
      expect(Object.values(again).every((n) => n === 0)).toBe(true);
    });

    it('with organization scope also removes the account rows and keeps the request row detached', async () => {
      const target = await seedStore('charlie');
      const other = await seedStore('delta');
      const otherBefore = await inventory(other);
      const requestId = await webhook({
        storeDomain: target.storeDomain,
        org_id: target.orgId,
        integration_id: target.integrationId,
        job_type: 'shop/redact',
        idempotency_key: 'shop-redact-1',
        status: 'pending',
        received_at: NOW.toISOString(),
        raw_payload: { shop_domain: target.storeDomain },
      });

      const counts = await deletion.deleteStoreData(target, {
        scope: 'organization',
        keepWebhookEventId: requestId,
      });

      expect(counts.organizations).toBe(1);
      expect(counts.integrations).toBe(1);
      expect(counts.memberships).toBe(1);
      expect(counts.integrationMonthlyUsage).toBe(1);
      for (const table of [
        'integrations',
        'memberships',
        'integration_monthly_usage',
        'admin_store_lifecycles',
      ])
        expect([
          table,
          await countWhere(table, `org_id = '${target.orgId}'`),
        ]).toEqual([table, 0]);
      const after = await inventory(target);
      expect(after.webhook_events).toBe(1);
      expect({ ...after, webhook_events: 0 }).toEqual(
        Object.fromEntries(Object.keys(after).map((k) => [k, 0])),
      );
      const [request] = await client.unsafe<
        Array<{ org_id: string | null; integration_id: string | null }>
      >(
        `SELECT org_id, integration_id FROM "${namespace}".webhook_events WHERE id = $1`,
        [requestId],
      );
      expect(request).toEqual({ org_id: null, integration_id: null });
      // A redelivery of the same request is still a duplicate.
      expect(
        await events.insertIfNew({
          platform: 'shopify',
          jobType: 'shop/redact',
          idempotencyKey: 'shop-redact-1',
          storeDomain: target.storeDomain,
          rawPayload: {},
        }),
      ).toBeNull();
      expect(await inventory(other)).toEqual(otherBefore);
    });

    it('refuses, changing nothing, when credit records reference the store dispatches', async () => {
      const target = await seedStore('echo');
      await seed('credit_accounts', { org_id: target.orgId });
      await seed('credit_reservations', {
        org_id: target.orgId,
        dispatch_id: target.dispatchId,
        verification_id: target.verificationId,
        kind: 'initial',
        generation: 1,
        status: 'held',
      });
      const before = await inventory(target);

      await expect(
        deletion.deleteStoreData(target, { scope: 'store' }),
      ).rejects.toBeInstanceOf(StoreDataDeletionBlockedError);
      expect(await inventory(target)).toEqual(before);
    });
  });

  describe('customer phone archive', () => {
    const COUNTERS = [
      'orders',
      'confirmed',
      'canceled_by_customer',
      'canceled_other',
      'no_reply',
      'no_whatsapp',
      'shipped',
      'stores',
    ] as const;
    type Counter = (typeof COUNTERS)[number];
    const zero = (partial: Partial<Record<Counter, number>> = {}) =>
      Object.fromEntries(COUNTERS.map((c) => [c, partial[c] ?? 0]));

    let phoneSequence = 0;
    const uniquePhone = () =>
      `+2010${String(Date.now()).slice(-5)}${String(++phoneSequence).padStart(3, '0')}`;

    async function addOrder(
      store: StoreIdentity,
      order: {
        phone: string;
        status: string;
        cancellationSource?: string | null;
        duplicateOfOrderId?: string;
        isTest?: boolean;
        externalOrderId?: string;
        createdAt?: string;
      },
    ) {
      const orderId = (await seed('orders', {
        org_id: store.orgId,
        integration_id: store.integrationId,
        external_order_id: order.externalOrderId ?? `hist-${randomUUID()}`,
        customer_phone: order.phone,
        is_test: order.isTest ?? false,
        created_at: order.createdAt ?? NOW.toISOString(),
      }))!;
      const verificationId = (await seed('verifications', {
        org_id: store.orgId,
        order_id: orderId,
        status: order.status,
        cancellation_source: order.cancellationSource ?? null,
        duplicate_of_order_id: order.duplicateOfOrderId ?? null,
      }))!;
      return { orderId, verificationId };
    }

    async function archived(phone: string) {
      const [row] = await client.unsafe<Array<Record<string, unknown>>>(
        `SELECT *, to_char(first_seen_month, 'YYYY-MM-DD') AS first_month,
            to_char(last_seen_month, 'YYYY-MM-DD') AS last_month
         FROM "${namespace}".customer_phone_archive WHERE phone_hash = $1`,
        [phoneHasher.hash(phone)!],
      );
      return row;
    }
    const counters = (row: Record<string, unknown> | undefined) =>
      row ? Object.fromEntries(COUNTERS.map((c) => [c, row[c]])) : undefined;
    const NETWORK = [
      'net_orders',
      'net_confirmed',
      'net_refused',
      'net_no_reply',
      'net_stores',
    ] as const;
    const network = (row: Record<string, unknown> | undefined) =>
      row ? Object.fromEntries(NETWORK.map((c) => [c, row[c]])) : undefined;
    const netZero = (
      partial: Partial<Record<(typeof NETWORK)[number], number>> = {},
    ) => Object.fromEntries(NETWORK.map((c) => [c, partial[c] ?? 0]));

    /** Tops the store up to `total` real orders that have no outcome. */
    async function realOrders(
      store: StoreIdentity,
      total = NETWORK_MIN_STORE_ORDERS,
    ) {
      const have = await countWhere(
        'orders',
        `integration_id = '${store.integrationId}' AND is_test = false AND external_order_id NOT LIKE 'akeed-test-%'`,
      );
      for (let index = have; index < total; index += 1)
        await seed('orders', {
          org_id: store.orgId,
          integration_id: store.integrationId,
          external_order_id: `filler-${randomUUID()}`,
          customer_phone: '+201000000001',
          is_test: false,
          created_at: NOW.toISOString(),
        });
    }
    /** A store whose outcomes may count in other stores' history. */
    const eligibleStore = async (label: string) => {
      const store = await seedStore(label);
      await realOrders(store);
      return store;
    };
    const archiveSnapshot = async () =>
      JSON.stringify(
        await client.unsafe(
          `SELECT * FROM "${namespace}".customer_phone_archive ORDER BY phone_hash`,
        ),
      );
    const outcomeRows = (store: StoreIdentity) =>
      countWhere('customer_order_outcomes', `org_id = '${store.orgId}'`);

    it('counts each outcome in the right counter and skips what says nothing about the customer', async () => {
      const store = await seedStore('mapping');
      const cases: Array<
        [string, string | null, Partial<Record<Counter, number>> | null]
      > = [
        ['confirmed', null, { orders: 1, confirmed: 1 }],
        ['delivered', null, null],
        ['canceled', 'customer', { orders: 1, canceled_by_customer: 1 }],
        ['canceled', 'automatic_no_reply', { orders: 1, no_reply: 1 }],
        ['canceled', 'merchant_no_reply', { orders: 1, no_reply: 1 }],
        ['canceled', 'merchant_no_whatsapp', { orders: 1, no_whatsapp: 1 }],
        ['canceled', 'automatic_deposit_overdue', { orders: 1, no_reply: 1 }],
        ['canceled', 'store', { orders: 1, canceled_other: 1 }],
        ['canceled', 'merchant_duplicate', { orders: 1, canceled_other: 1 }],
        [
          'canceled',
          'merchant_change_request',
          { orders: 1, canceled_other: 1 },
        ],
        ['canceled', null, { orders: 1, canceled_other: 1 }],
        ['no_reply', null, { orders: 1, no_reply: 1 }],
        ['no_whatsapp', null, { orders: 1, no_whatsapp: 1 }],
        ...[
          'pending',
          'failed',
          'blocked',
          'on_hold',
          'sent',
          'read',
          'awaiting_deposit',
          'expired',
        ].map((status): [string, null, null] => [status, null, null]),
      ];
      const seeded = [] as Array<{
        label: string;
        phone: string;
        expected: ReturnType<typeof zero> | null;
      }>;
      for (const [status, source, expected] of cases) {
        const phone = uniquePhone();
        await addOrder(store, {
          phone,
          status,
          cancellationSource: source,
          duplicateOfOrderId: status === 'on_hold' ? store.orderId : undefined,
        });
        seeded.push({
          label: `${status}/${source ?? '-'}`,
          phone,
          expected: expected ? zero({ ...expected, stores: 1 }) : null,
        });
      }
      await history.sync();

      await deletion.deleteStoreData(store, { scope: 'organization' });

      for (const { label, phone, expected } of seeded)
        expect([label, counters(await archived(phone))]).toEqual([
          label,
          expected ?? undefined,
        ]);
    });

    it('writes the counts in the deleting transaction, keeps only months, and removes the per-order rows', async () => {
      const store = await seedStore('fold');
      const phone = uniquePhone();
      await addOrder(store, {
        phone,
        status: 'confirmed',
        createdAt: '2026-03-15T10:00:00Z',
      });
      await addOrder(store, {
        phone,
        status: 'canceled',
        cancellationSource: 'customer',
        createdAt: '2026-05-20T10:00:00Z',
      });
      await history.sync();
      expect(await outcomeRows(store)).toBeGreaterThan(0);

      await deletion.deleteStoreData(store, { scope: 'organization' });

      const row = await archived(phone);
      expect(counters(row)).toEqual(
        zero({ orders: 2, confirmed: 1, canceled_by_customer: 1, stores: 1 }),
      );
      expect([row.first_month, row.last_month, row.phone_country]).toEqual([
        '2026-03-01',
        '2026-05-01',
        'EG',
      ]);
      expect(row.phone_hash).toBe(phoneHasher.hash(phone));
      expect(await outcomeRows(store)).toBe(0);
      expect(await countWhere('orders', `org_id = '${store.orgId}'`)).toBe(0);
      // Nothing that names a store, an order, an amount or a moment.
      const columns = await client<Array<{ name: string }>>`
        SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = ${namespace} AND table_name = 'customer_phone_archive'
        ORDER BY column_name`;
      expect(columns.map((c) => c.name)).toEqual(
        [
          'phone_hash',
          'phone_country',
          ...COUNTERS,
          ...NETWORK,
          'first_seen_month',
          'last_seen_month',
          'updated_at',
        ].sort(),
      );
    });

    it('adds nothing when a deletion is rerun', async () => {
      const store = await eligibleStore('rerun');
      const phone = uniquePhone();
      await addOrder(store, { phone, status: 'confirmed' });
      await history.sync();
      await deletion.deleteStoreData(store, { scope: 'store' });
      const first = await archiveSnapshot();
      expect(counters(await archived(phone))).toEqual(
        zero({ orders: 1, confirmed: 1, stores: 1 }),
      );
      expect(network(await archived(phone))).toEqual(
        netZero({ net_orders: 1, net_confirmed: 1, net_stores: 1 }),
      );

      await deletion.deleteStoreData(store, { scope: 'store' });
      await deletion.deleteStoreData(store, { scope: 'organization' });

      expect(await archiveSnapshot()).toBe(first);
    });

    it("keeps both stores' counts for a phone seen at two stores", async () => {
      const first = await seedStore('twin-a');
      const second = await seedStore('twin-b');
      const phone = uniquePhone();
      await addOrder(first, { phone, status: 'confirmed' });
      await addOrder(first, {
        phone,
        status: 'canceled',
        cancellationSource: 'customer',
      });
      await addOrder(second, { phone, status: 'confirmed' });
      await history.sync();
      const secondRows = await outcomeRows(second);

      await deletion.deleteStoreData(first, { scope: 'organization' });

      expect(counters(await archived(phone))).toEqual(
        zero({ orders: 2, confirmed: 1, canceled_by_customer: 1, stores: 1 }),
      );
      // The other store's history is untouched.
      expect(await outcomeRows(second)).toBe(secondRows);

      await deletion.deleteStoreData(second, { scope: 'organization' });

      expect(counters(await archived(phone))).toEqual(
        zero({ orders: 3, confirmed: 2, canceled_by_customer: 1, stores: 2 }),
      );
    });

    it('records the orders the sync has not reached before it folds', async () => {
      const store = await seedStore('unreached');
      const phone = uniquePhone();
      await addOrder(store, { phone, status: 'confirmed' });
      await history.sync();
      const { verificationId } = await addOrder(store, {
        phone,
        status: 'canceled',
        cancellationSource: 'customer',
      });
      expect(
        await countWhere(
          'customer_order_outcomes',
          `verification_id = '${verificationId}'`,
        ),
      ).toBe(0);

      await deletion.deleteStoreData(store, { scope: 'organization' });

      expect(counters(await archived(phone))).toEqual(
        zero({ orders: 2, confirmed: 1, canceled_by_customer: 1, stores: 1 }),
      );
    });

    it('never counts a test order', async () => {
      const store = await seedStore('tests');
      const phone = uniquePhone();
      await addOrder(store, { phone, status: 'confirmed', isTest: true });
      await addOrder(store, {
        phone,
        status: 'confirmed',
        externalOrderId: 'akeed-test-1',
      });
      // A row the sync recorded before the order was flagged a test.
      const flagged = await addOrder(store, {
        phone,
        status: 'confirmed',
        isTest: true,
      });
      await seed('customer_order_outcomes', {
        org_id: store.orgId,
        integration_id: store.integrationId,
        order_id: flagged.orderId,
        verification_id: flagged.verificationId,
        phone_hash: phoneHasher.hash(phone),
        status: 'confirmed',
      });

      await deletion.deleteStoreData(store, { scope: 'organization' });

      expect(await archived(phone)).toBeUndefined();
    });

    it('rolls back with no archive write when credit records block the delete', async () => {
      const store = await eligibleStore('blocked');
      await seed('credit_accounts', { org_id: store.orgId });
      await seed('credit_reservations', {
        org_id: store.orgId,
        dispatch_id: store.dispatchId,
        verification_id: store.verificationId,
        kind: 'initial',
        generation: 1,
        status: 'held',
      });
      const phone = uniquePhone();
      await addOrder(store, { phone, status: 'confirmed' });
      await history.sync();
      await addOrder(store, { phone, status: 'confirmed' });
      const archiveBefore = await archiveSnapshot();
      const outcomesBefore = await outcomeRows(store);

      await expect(
        deletion.deleteStoreData(store, { scope: 'store' }),
      ).rejects.toBeInstanceOf(StoreDataDeletionBlockedError);

      expect(await archiveSnapshot()).toBe(archiveBefore);
      expect(await archived(phone)).toBeUndefined();
      expect(await outcomeRows(store)).toBe(outcomesBefore);
    });

    describe('order history windows', () => {
      const empty = { confirmed: 0, refused: 0, no_reply: 0, other_stores: 0 };
      const read = (store: StoreIdentity, phone: string, ...ids: string[]) =>
        phoneArchive.findOrderHistory(
          store.orgId,
          ids.map((orderId) => ({
            orderId,
            phoneHash: phoneHasher.hash(phone)!,
          })),
        );

      it('gives nearby rows identical history and includes exactly 24 hours but never newer orders', async () => {
        const store = await seedStore('windows');
        const phone = uniquePhone();
        const add = (
          createdAt: string,
          status: string,
          cancellationSource?: string,
        ) => addOrder(store, { phone, createdAt, status, cancellationSource });
        await add(
          '2026-03-01T00:00:00Z',
          'canceled',
          'automatic_deposit_overdue',
        );
        await add('2026-03-01T00:00:00Z', 'canceled', 'store');
        await add('2026-03-01T00:00:00Z', 'delivered');
        await add('2026-03-01T00:00:00Z', 'no_whatsapp');
        const first = await add('2026-03-02T00:00:00Z', 'confirmed');
        const second = await add(
          '2026-03-02T00:00:01Z',
          'canceled',
          'customer',
        );
        const later = await add('2026-03-03T00:00:00Z', 'confirmed');
        const last = await add('2026-03-03T00:00:01Z', 'pending');
        await history.sync();
        const rows = await read(
          store,
          phone,
          first.orderId,
          second.orderId,
          later.orderId,
          last.orderId,
        );
        expect(rows.get(first.orderId)).toEqual({ ...empty, no_reply: 1 });
        expect(rows.get(second.orderId)).toEqual(rows.get(first.orderId));
        expect(rows.get(later.orderId)).toEqual({
          ...empty,
          no_reply: 1,
          confirmed: 1,
        });
        expect(rows.get(last.orderId)).toEqual({
          ...empty,
          no_reply: 1,
          confirmed: 1,
          refused: 1,
        });
      });

      it('unlocks only two eligible outcomes across stores, including archives regardless of age', async () => {
        const own = await seedStore('window-own');
        const other = await eligibleStore('window-other');
        const removed = await eligibleStore('window-removed');
        const phone = uniquePhone();
        const anchor = await addOrder(own, {
          phone,
          status: 'pending',
          createdAt: '2026-03-02T00:00:00Z',
        });
        const old = { phone, createdAt: '2026-03-01T00:00:00Z' };
        const foreign = await addOrder(other, { ...old, status: 'confirmed' });
        await addOrder(other, {
          ...old,
          status: 'canceled',
          cancellationSource: 'store',
        });
        await addOrder(other, { ...old, status: 'no_whatsapp' });
        await addOrder(removed, {
          phone,
          createdAt: '2026-03-01T00:00:01Z',
          status: 'canceled',
          cancellationSource: 'customer',
        });
        await history.sync();
        const before = await read(own, phone, anchor.orderId, foreign.orderId);
        expect(before.has(foreign.orderId)).toBe(false);
        expect(before.get(anchor.orderId)).toEqual(empty);
        await deletion.deleteStoreData(removed, { scope: 'organization' });
        expect(
          (await read(own, phone, anchor.orderId)).get(anchor.orderId),
        ).toEqual({ ...empty, confirmed: 1, refused: 1, other_stores: 2 });
      });
    });

    describe('phone history read', () => {
      const read = async (phones: string[], excludeOrgId?: string) => {
        const result = await phoneArchive.findPhoneHistory(
          phones.map((phone) => phoneHasher.hash(phone)!),
          { excludeOrgId },
        );
        return phones.map((phone) => result.get(phoneHasher.hash(phone)!));
      };

      it('sums the live stores when no store was deleted', async () => {
        const first = await seedStore('read-live-a');
        const second = await seedStore('read-live-b');
        const phone = uniquePhone();
        await addOrder(first, { phone, status: 'confirmed' });
        await addOrder(first, { phone, status: 'delivered' });
        await addOrder(second, {
          phone,
          status: 'canceled',
          cancellationSource: 'customer',
        });
        await addOrder(second, { phone, status: 'no_whatsapp' });
        await addOrder(second, { phone, status: 'pending' });
        await history.sync();

        expect(await read([phone])).toEqual([
          zero({
            orders: 3,
            confirmed: 1,
            canceled_by_customer: 1,
            no_whatsapp: 1,
            stores: 2,
          }),
        ]);
        expect(await archived(phone)).toBeUndefined();
      });

      it('reads the same counts from the archive after the store is deleted', async () => {
        const store = await seedStore('read-archive');
        const phones = [uniquePhone(), uniquePhone()];
        await addOrder(store, { phone: phones[0], status: 'delivered' });
        const shipped = await addOrder(store, {
          phone: phones[0],
          status: 'confirmed',
        });
        await addOrder(store, {
          phone: phones[0],
          status: 'canceled',
          cancellationSource: 'automatic_deposit_overdue',
        });
        await addOrder(store, {
          phone: phones[1],
          status: 'canceled',
          cancellationSource: 'store',
        });
        await addOrder(store, { phone: phones[1], status: 'no_reply' });
        await history.sync();
        await client.unsafe(
          `UPDATE "${namespace}".customer_order_outcomes SET shipped_at = now() WHERE order_id = $1`,
          [shipped.orderId],
        );
        const before = await read(phones);

        await deletion.deleteStoreData(store, { scope: 'organization' });

        expect(await outcomeRows(store)).toBe(0);
        expect(await read(phones)).toEqual(before);
        expect(before).toEqual([
          zero({ orders: 2, confirmed: 1, no_reply: 1, shipped: 1, stores: 1 }),
          zero({ orders: 2, canceled_other: 1, no_reply: 1, stores: 1 }),
        ]);
      });

      it('adds live and archived counts without counting a store twice', async () => {
        const deleted = await seedStore('read-both-deleted');
        const live = await seedStore('read-both-live');
        const phone = uniquePhone();
        await addOrder(deleted, { phone, status: 'confirmed' });
        await addOrder(deleted, {
          phone,
          status: 'canceled',
          cancellationSource: 'customer',
        });
        await addOrder(live, { phone, status: 'confirmed' });
        await history.sync();
        await deletion.deleteStoreData(deleted, { scope: 'organization' });

        expect(await read([phone])).toEqual([
          zero({
            orders: 3,
            confirmed: 2,
            canceled_by_customer: 1,
            stores: 2,
          }),
        ]);
      });

      it("leaves out the current org's live rows and keeps everything else", async () => {
        const current = await seedStore('read-exclude-current');
        const other = await eligibleStore('read-exclude-other');
        const deleted = await eligibleStore('read-exclude-deleted');
        const phone = uniquePhone();
        await addOrder(current, { phone, status: 'confirmed' });
        await addOrder(current, { phone, status: 'confirmed' });
        await addOrder(other, {
          phone,
          status: 'canceled',
          cancellationSource: 'customer',
        });
        await addOrder(deleted, { phone, status: 'no_reply' });
        await history.sync();
        await deletion.deleteStoreData(deleted, { scope: 'organization' });

        expect(await read([phone], current.orgId)).toEqual([
          zero({ orders: 2, canceled_by_customer: 1, no_reply: 1, stores: 2 }),
        ]);
        expect(await read([phone])).toEqual([
          zero({
            orders: 4,
            confirmed: 2,
            canceled_by_customer: 1,
            no_reply: 1,
            stores: 3,
          }),
        ]);
      });

      it('never counts a test order, even one flagged after it was recorded', async () => {
        const store = await seedStore('read-tests');
        const phone = uniquePhone();
        await addOrder(store, { phone, status: 'confirmed', isTest: true });
        await addOrder(store, {
          phone,
          status: 'confirmed',
          externalOrderId: 'akeed-test-read',
        });
        const flagged = await addOrder(store, { phone, status: 'confirmed' });
        await addOrder(store, { phone, status: 'no_reply' });
        await history.sync();
        expect(await read([phone])).toEqual([
          zero({ orders: 2, confirmed: 1, no_reply: 1, stores: 1 }),
        ]);

        await client.unsafe(
          `UPDATE "${namespace}".orders SET is_test = true WHERE id = $1`,
          [flagged.orderId],
        );

        expect(await read([phone])).toEqual([
          zero({ orders: 1, no_reply: 1, stores: 1 }),
        ]);
      });

      it('returns zeros for an unknown phone and one entry per repeated hash', async () => {
        const phone = uniquePhone();
        const hash = phoneHasher.hash(phone)!;
        const result = await phoneArchive.findPhoneHistory([hash, hash]);
        expect([...result.entries()]).toEqual([[hash, zero()]]);
        expect(await phoneArchive.findPhoneHistory([])).toEqual(new Map());
      });

      it('reads a 100-phone page in one call', async () => {
        const live = await seedStore('read-page-live');
        const deleted = await seedStore('read-page-deleted');
        const phones = Array.from({ length: 100 }, () => uniquePhone());
        // 0–39 live only, 40–79 deleted only, 80–89 both, 90–99 unknown.
        for (const [index, phone] of phones.entries()) {
          if (index < 40 || (index >= 80 && index < 90))
            await addOrder(live, { phone, status: 'confirmed' });
          if (index >= 40 && index < 90)
            await addOrder(deleted, {
              phone,
              status: 'canceled',
              cancellationSource: 'customer',
            });
        }
        await history.sync();
        await deletion.deleteStoreData(deleted, { scope: 'organization' });

        const result = await phoneArchive.findPhoneHistory(
          phones.map((phone) => phoneHasher.hash(phone)!),
        );

        expect(result.size).toBe(100);
        const liveOnly = zero({ orders: 1, confirmed: 1, stores: 1 });
        const archivedOnly = zero({
          orders: 1,
          canceled_by_customer: 1,
          stores: 1,
        });
        const both = zero({
          orders: 2,
          confirmed: 1,
          canceled_by_customer: 1,
          stores: 2,
        });
        phones.forEach((phone, index) =>
          expect([index, result.get(phoneHasher.hash(phone)!)]).toEqual([
            index,
            index < 40
              ? liveOnly
              : index < 80
                ? archivedOnly
                : index < 90
                  ? both
                  : zero(),
          ]),
        );
      });
    });

    describe('network trust', () => {
      const hashOf = (phone: string) => phoneHasher.hash(phone)!;
      const otherView = async (phone: string, viewer: StoreIdentity) =>
        (
          await phoneArchive.findPhoneHistory([hashOf(phone)], {
            excludeOrgId: viewer.orgId,
          })
        ).get(hashOf(phone));
      const fullView = async (phone: string) =>
        (await phoneArchive.findPhoneHistory([hashOf(phone)])).get(
          hashOf(phone),
        );
      const anchorView = async (
        store: StoreIdentity,
        phone: string,
        orderId: string,
      ) =>
        (
          await phoneArchive.findOrderHistory(store.orgId, [
            { orderId, phoneHash: hashOf(phone) },
          ])
        ).get(orderId);
      const anchor = (store: StoreIdentity, phone: string, createdAt: string) =>
        addOrder(store, { phone, status: 'pending', createdAt });
      const refused = { status: 'canceled', cancellationSource: 'customer' };
      const setPhones = (
        store: StoreIdentity,
        phones: { merchant?: string; shop?: string },
      ) =>
        client.unsafe(
          `UPDATE "${namespace}".integrations
           SET merchant_whatsapp_phone = COALESCE($2, merchant_whatsapp_phone),
             shop_phone = COALESCE($3, shop_phone)
           WHERE id = $1`,
          [store.integrationId, phones.merchant ?? null, phones.shop ?? null],
        );
      const exclusionRows = (phones: string[]) =>
        client.unsafe<Array<Record<string, unknown>>>(
          `SELECT phone_hash, source, first_seen_at::text AS first_seen_at,
             refreshed_at::text AS refreshed_at
           FROM "${namespace}".customer_phone_exclusions
           WHERE phone_hash = ANY($1) ORDER BY phone_hash`,
          [phones.map(hashOf)],
        );

      it('never counts a merchant number from either field, including archived history', async () => {
        const viewer = await seedStore('trust-viewer');
        const live = await eligibleStore('trust-live');
        const gone = await eligibleStore('trust-gone');
        const whatsappOwner = await seedStore('trust-owner-whatsapp');
        const shopOwner = await seedStore('trust-owner-shop');
        const whatsapp = uniquePhone();
        const shop = uniquePhone();
        const before = '2026-03-01T00:00:00Z';
        const anchors = new Map<string, string>();
        for (const phone of [whatsapp, shop]) {
          await addOrder(viewer, {
            phone,
            status: 'confirmed',
            createdAt: before,
          });
          await addOrder(live, {
            phone,
            status: 'confirmed',
            createdAt: before,
          });
          await addOrder(live, { phone, ...refused, createdAt: before });
          await addOrder(gone, {
            phone,
            status: 'no_reply',
            createdAt: before,
          });
          anchors.set(
            phone,
            (await anchor(viewer, phone, '2026-03-05T00:00:00Z')).orderId,
          );
        }
        await history.sync();
        await deletion.deleteStoreData(gone, { scope: 'organization' });
        const full = zero({
          orders: 4,
          confirmed: 2,
          canceled_by_customer: 1,
          no_reply: 1,
          stores: 3,
        });

        for (const phone of [whatsapp, shop]) {
          expect(network(await archived(phone))).toEqual(
            netZero({ net_orders: 1, net_no_reply: 1, net_stores: 1 }),
          );
          expect(await otherView(phone, viewer)).toEqual(
            zero({
              orders: 3,
              confirmed: 1,
              canceled_by_customer: 1,
              no_reply: 1,
              stores: 2,
            }),
          );
          expect(await anchorView(viewer, phone, anchors.get(phone)!)).toEqual({
            confirmed: 2,
            refused: 1,
            no_reply: 1,
            other_stores: 2,
          });
        }

        await setPhones(whatsappOwner, { merchant: whatsapp });
        await setPhones(shopOwner, { shop });
        await exclusions.refresh();

        for (const phone of [whatsapp, shop]) {
          expect(await otherView(phone, viewer)).toEqual(zero());
          // Own history and the unrestricted internal read are unchanged.
          expect(await anchorView(viewer, phone, anchors.get(phone)!)).toEqual({
            confirmed: 1,
            refused: 0,
            no_reply: 0,
            other_stores: 0,
          });
          expect(await fullView(phone)).toEqual(full);
        }
      });

      it('leaves out excluded stores and stores below 20 real orders, keeping their own history', async () => {
        const viewer = await seedStore('trust-threshold-viewer');
        const excluded = await eligibleStore('trust-excluded');
        await client.unsafe(
          `UPDATE "${namespace}".integrations SET network_excluded = true WHERE id = $1`,
          [excluded.integrationId],
        );
        const small = await seedStore('trust-small');
        const exact = await seedStore('trust-exact');
        const phone = uniquePhone();
        const other = uniquePhone();
        const at = '2026-03-01T00:00:00Z';
        await addOrder(excluded, { phone, status: 'confirmed', createdAt: at });
        await addOrder(excluded, { phone, ...refused, createdAt: at });
        await addOrder(small, { phone, status: 'confirmed', createdAt: at });
        await addOrder(small, { phone, status: 'no_reply', createdAt: at });
        // The anchors are real orders too, so they come before the top-up.
        const excludedAnchor = await anchor(
          excluded,
          phone,
          '2026-03-05T00:00:00Z',
        );
        const smallAnchor = await anchor(small, phone, '2026-03-05T00:00:00Z');
        await realOrders(small, NETWORK_MIN_STORE_ORDERS - 1);
        // Test orders never reach the threshold.
        await addOrder(small, { phone, status: 'confirmed', isTest: true });
        await addOrder(small, {
          phone,
          status: 'confirmed',
          externalOrderId: `akeed-test-${randomUUID()}`,
        });
        await addOrder(exact, {
          phone: other,
          status: 'confirmed',
          createdAt: at,
        });
        await addOrder(exact, { phone: other, ...refused, createdAt: at });
        await realOrders(exact, NETWORK_MIN_STORE_ORDERS);
        await history.sync();

        expect(await otherView(phone, viewer)).toEqual(zero());
        expect(await otherView(other, viewer)).toEqual(
          zero({ orders: 2, confirmed: 1, canceled_by_customer: 1, stores: 1 }),
        );
        expect(
          await anchorView(excluded, phone, excludedAnchor.orderId),
        ).toEqual({ confirmed: 1, refused: 1, no_reply: 0, other_stores: 0 });
        expect(await anchorView(small, phone, smallAnchor.orderId)).toEqual({
          confirmed: 1,
          refused: 0,
          no_reply: 1,
          other_stores: 0,
        });

        await realOrders(small, NETWORK_MIN_STORE_ORDERS);
        expect(await otherView(phone, viewer)).toEqual(
          zero({ orders: 2, confirmed: 1, no_reply: 1, stores: 1 }),
        );

        await deletion.deleteStoreData(excluded, { scope: 'organization' });
        const row = await archived(phone);
        expect(counters(row)).toEqual(
          zero({ orders: 2, confirmed: 1, canceled_by_customer: 1, stores: 1 }),
        );
        expect(network(row)).toEqual(netZero());
      });

      it('lets one store add only its latest three outcomes, the same before and after the fold', async () => {
        const viewer = await seedStore('trust-seventy-viewer');
        const store = await eligibleStore('trust-seventy');
        const phone = uniquePhone();
        const minute = (index: number) =>
          new Date(Date.UTC(2026, 1, 1) + index * 60_000).toISOString();
        for (let index = 0; index < 70; index += 1)
          await addOrder(store, {
            phone,
            createdAt: minute(index),
            ...(index === 67
              ? refused
              : { status: index < 67 ? 'confirmed' : 'no_reply' }),
          });
        // Newer, but says nothing other stores see: it takes no slot.
        await addOrder(store, {
          phone,
          status: 'canceled',
          cancellationSource: 'store',
          createdAt: minute(70),
        });
        await history.sync();
        const shared = zero({
          orders: 3,
          canceled_by_customer: 1,
          no_reply: 2,
          stores: 1,
        });

        expect(await otherView(phone, viewer)).toEqual(shared);

        await deletion.deleteStoreData(store, { scope: 'organization' });

        expect(await otherView(phone, viewer)).toEqual(shared);
        const row = await archived(phone);
        expect(counters(row)).toEqual(
          zero({
            orders: 71,
            confirmed: 67,
            canceled_by_customer: 1,
            no_reply: 2,
            canceled_other: 1,
            stores: 1,
          }),
        );
        expect(network(row)).toEqual(
          netZero({
            net_orders: 3,
            net_refused: 1,
            net_no_reply: 2,
            net_stores: 1,
          }),
        );
        const snapshot = await archiveSnapshot();
        await deletion.deleteStoreData(store, { scope: 'organization' });
        expect(await archiveSnapshot()).toBe(snapshot);
      });

      it('cuts off before choosing the three, breaks ties by order id and hides a lone store', async () => {
        const viewer = await seedStore('trust-ties-viewer');
        const first = await eligibleStore('trust-ties-a');
        const second = await eligibleStore('trust-ties-b');
        const phone = uniquePhone();
        const lone = uniquePhone();
        const tie = '2026-04-03T00:00:00Z';
        const tied = [
          await addOrder(first, { phone, status: 'confirmed', createdAt: tie }),
          await addOrder(first, { phone, ...refused, createdAt: tie }),
          await addOrder(first, { phone, status: 'no_reply', createdAt: tie }),
          await addOrder(first, { phone, status: 'no_reply', createdAt: tie }),
        ];
        const statusOf = new Map([
          [tied[0].orderId, 'confirmed'],
          [tied[1].orderId, 'refused'],
          [tied[2].orderId, 'no_reply'],
          [tied[3].orderId, 'no_reply'],
        ]);
        await addOrder(first, {
          phone,
          status: 'confirmed',
          createdAt: '2026-04-01T00:00:00Z',
        });
        // Newer than the anchor's cutoff: never counted, never takes a slot.
        await addOrder(first, {
          phone,
          ...refused,
          createdAt: '2026-04-09T12:00:00Z',
        });
        await addOrder(second, {
          phone,
          status: 'confirmed',
          createdAt: '2026-04-05T00:00:00Z',
        });
        await addOrder(first, {
          phone: lone,
          status: 'confirmed',
          createdAt: '2026-04-01T00:00:00Z',
        });
        await addOrder(first, {
          phone: lone,
          status: 'no_reply',
          createdAt: '2026-04-02T00:00:00Z',
        });
        const target = await anchor(viewer, phone, '2026-04-10T00:00:00Z');
        const loneTarget = await anchor(viewer, lone, '2026-04-10T00:00:00Z');
        await history.sync();

        const kept = [...statusOf.keys()].sort().reverse().slice(0, 3);
        const count = (status: string) =>
          kept.filter((id) => statusOf.get(id) === status).length;
        const expected = {
          confirmed: count('confirmed') + 1,
          refused: count('refused'),
          no_reply: count('no_reply'),
          other_stores: 2,
        };
        expect(await anchorView(viewer, phone, target.orderId)).toEqual(
          expected,
        );
        expect(await anchorView(viewer, phone, target.orderId)).toEqual(
          expected,
        );
        expect(await anchorView(viewer, lone, loneTarget.orderId)).toEqual({
          confirmed: 1,
          refused: 0,
          no_reply: 1,
          other_stores: 0,
        });
      });

      it('adds each merchant number once, keeps first sightings and numbers changed away from', async () => {
        const one = await seedStore('exclusions-one');
        const two = await seedStore('exclusions-two');
        const merchant = uniquePhone();
        const shared = uniquePhone();
        const replacement = uniquePhone();
        await setPhones(one, { merchant, shop: shared });
        await setPhones(two, { shop: shared });

        await exclusions.refresh();
        const first = await exclusionRows([merchant, shared]);
        expect(first.map((row) => row.source).sort()).toEqual([
          'merchant_whatsapp_phone',
          'shop_phone',
        ]);
        // A rerun or a retry adds nothing and keeps the first sighting.
        await exclusions.refresh();
        const again = await exclusionRows([merchant, shared]);
        const firstSighting = (rows: typeof first) =>
          rows.map((row) => [row.phone_hash, row.source, row.first_seen_at]);
        expect(firstSighting(again)).toEqual(firstSighting(first));

        await setPhones(one, { merchant: replacement });
        await exclusions.refresh();
        expect(
          (await exclusionRows([merchant, shared, replacement])).length,
        ).toBe(3);

        const stored = JSON.stringify(
          await client.unsafe(
            `SELECT * FROM "${namespace}".customer_phone_exclusions`,
          ),
        );
        for (const phone of [merchant, shared, replacement])
          expect(stored).not.toContain(phone.replace(/\D/g, ''));
      });
    });

    describe('customers/redact', () => {
      const customerGdpr = new ShopifyGdprWebhookService(
        new OrdersRepository(db as never),
        new IntegrationsRepository(
          db as never,
          new ConfigService({ SHOPIFY_TOKEN_ENCRYPTION_KEY: 'k'.repeat(32) }),
        ),
        events,
        deletion,
        new PhoneService(),
        phoneHasher,
        phoneArchive,
      );

      it("deletes the archive row after the store is gone, and only that phone's", async () => {
        const store = await seedStore('gone');
        const phone = uniquePhone();
        const bystander = uniquePhone();
        await addOrder(store, { phone, status: 'confirmed' });
        await addOrder(store, { phone: bystander, status: 'confirmed' });
        await history.sync();
        await deletion.deleteStoreData(store, { scope: 'organization' });
        expect(await archived(phone)).toBeDefined();

        await expect(
          customerGdpr.handleCustomerRedact(
            { customer: { id: '77', phone } },
            store.storeDomain,
            `redact-gone-${randomUUID()}`,
            'customers/redact',
          ),
        ).resolves.toEqual({ received: true });

        expect(await archived(phone)).toBeUndefined();
        expect(await archived(bystander)).toBeDefined();
      });

      it('deletes the row of a phone found only through the matched orders', async () => {
        const gone = await seedStore('history-gone');
        const live = await seedStore('history-live');
        const phone = uniquePhone();
        await addOrder(gone, { phone, status: 'confirmed' });
        await history.sync();
        await deletion.deleteStoreData(gone, { scope: 'organization' });
        expect(await archived(phone)).toBeDefined();
        await addOrder(live, {
          phone,
          status: 'confirmed',
          externalOrderId: 'live-redact-1',
        });

        await customerGdpr.handleCustomerRedact(
          { customer: { id: '78' }, orders_to_redact: ['live-redact-1'] },
          live.storeDomain,
          `redact-live-${randomUUID()}`,
          'customers/redact',
        );

        expect(await archived(phone)).toBeUndefined();
      });
    });
  });

  describe('webhook retention', () => {
    let store: SeededStore;
    const ids: Record<string, string> = {};

    beforeAll(async () => {
      store = await seedStore('foxtrot');
      await client.unsafe(
        `DELETE FROM "${namespace}".webhook_events WHERE store_domain = $1`,
        [store.storeDomain],
      );
      const owned = {
        storeDomain: store.storeDomain,
        org_id: store.orgId,
        integration_id: store.integrationId,
      };
      ids.oldCompleted = await webhook({ ...owned });
      ids.oldSkipped = await webhook({ ...owned, status: 'skipped' });
      ids.oldFailed = await webhook({ ...owned, status: 'failed' });
      ids.newCompleted = await webhook({
        ...owned,
        received_at: ago(47 * HOUR),
      });
      ids.oldLinked = await webhook({ ...owned, order_id: store.orderId });
      ids.oldPending = await webhook({ ...owned, status: 'pending' });
      ids.oldProcessing = await webhook({ ...owned, status: 'processing' });
      ids.oldHeld = await webhook({
        ...owned,
        status: 'pending',
        hold_state: 'held',
      });
      ids.oldDispatchable = await webhook({
        ...owned,
        status: 'failed',
        dispatch_required: true,
      });
      ids.oldGdpr = await webhook({
        ...owned,
        job_type: 'customers/redact',
        raw_payload: { customer: { id: 1 } },
      });
      ids.noStorePendingOld = await webhook({
        storeDomain: 'unknown.myshopify.com',
        status: 'pending',
        received_at: ago(180 * 24 * HOUR),
      });
      ids.noStoreSkippedNew = await webhook({
        storeDomain: 'unknown.myshopify.com',
        status: 'skipped',
        received_at: ago(HOUR),
      });

      // A store still uninstalled after its 48-hour window: rows received
      // before the uninstall go, even linked ones; later rows follow the
      // normal rules.
      const expired = await seedStore('golf');
      await client.unsafe(
        `DELETE FROM "${namespace}".webhook_events WHERE store_domain = $1`,
        [expired.storeDomain],
      );
      await client.unsafe(
        `UPDATE "${namespace}".integrations SET is_active = false, uninstalled_at = $2 WHERE id = $1`,
        [expired.integrationId, ago(49 * HOUR)],
      );
      const expiredOwned = {
        storeDomain: expired.storeDomain,
        org_id: expired.orgId,
        integration_id: expired.integrationId,
      };
      ids.beforeUninstallPending = await webhook({
        ...expiredOwned,
        status: 'pending',
        received_at: ago(60 * HOUR),
      });
      ids.beforeUninstallLinked = await webhook({
        ...expiredOwned,
        order_id: expired.orderId,
        received_at: ago(60 * HOUR),
      });
      ids.afterUninstall = await webhook({
        ...expiredOwned,
        received_at: ago(2 * HOUR),
      });

      // Inside the window, and after a reinstall, the store keeps its orders,
      // so it keeps their webhook rows too, however old.
      const inWindow = await seedStore('golf-window');
      await client.unsafe(
        `DELETE FROM "${namespace}".webhook_events WHERE store_domain = $1`,
        [inWindow.storeDomain],
      );
      await client.unsafe(
        `UPDATE "${namespace}".integrations SET is_active = false, uninstalled_at = $2 WHERE id = $1`,
        [inWindow.integrationId, ago(47 * HOUR)],
      );
      ids.inWindowLinked = await webhook({
        storeDomain: inWindow.storeDomain,
        org_id: inWindow.orgId,
        integration_id: inWindow.integrationId,
        order_id: inWindow.orderId,
        received_at: ago(60 * HOUR),
      });
      const reinstalled = await seedStore('golf-reinstalled');
      await client.unsafe(
        `DELETE FROM "${namespace}".webhook_events WHERE store_domain = $1`,
        [reinstalled.storeDomain],
      );
      await client.unsafe(
        `UPDATE "${namespace}".admin_store_lifecycles SET uninstalled_at = $2 WHERE integration_id = $1`,
        [reinstalled.integrationId, ago(10 * HOUR)],
      );
      ids.reinstalledLinked = await webhook({
        storeDomain: reinstalled.storeDomain,
        org_id: reinstalled.orgId,
        integration_id: reinstalled.integrationId,
        order_id: reinstalled.orderId,
        received_at: ago(20 * HOUR),
      });

      // WooCommerce create marker: kept, payload cleared.
      const wooIntegration = store.integrationId;
      ids.wooMarker = await webhook({
        storeDomain: `woocommerce:${store.orgId}`,
        platform: 'woocommerce',
        org_id: store.orgId,
        integration_id: wooIntegration,
        status: 'skipped',
        last_error: 'non_cod_payment_method',
        idempotency_key: `order.create:${wooIntegration}:77`,
      });
      ids.wooStateKey = await webhook({
        storeDomain: `woocommerce:${store.orgId}`,
        platform: 'woocommerce',
        org_id: store.orgId,
        integration_id: wooIntegration,
        status: 'skipped',
        idempotency_key: `order.skip:${wooIntegration}:77:abc`,
      });
    });

    const exists = async (id: string) =>
      (await countWhere('webhook_events', `id = '${id}'`)) === 1;

    it('dry run reports the counts and changes nothing', async () => {
      const total = await countWhere('webhook_events', 'true');
      const report = await cleanupWebhookEventsBacklog(db as never, {
        now: NOW,
      });
      expect(report.applied).toBeUndefined();
      const byCategory = Object.fromEntries(
        report.before.categories.map((c) => [c.category, c.rows]),
      );
      // The seeded stores' other rows (alpha…echo) also count; assert this
      // fixture's rows by store instead of globally.
      const forStore = (category: string, storeDomain: string) =>
        report.before.stores
          .filter(
            (s) => s.category === category && s.storeDomain === storeDomain,
          )
          .reduce((sum, s) => sum + s.rows, 0);
      expect(forStore('unlinked_finished', store.storeDomain)).toBe(3);
      expect(forStore('no_store', 'unknown.myshopify.com')).toBe(1);
      expect(byCategory.before_uninstall).toBeGreaterThanOrEqual(2);
      expect(
        forStore('woocommerce_marker_scrub', `woocommerce:${store.orgId}`),
      ).toBe(1);
      expect(forStore('unlinked_finished', `woocommerce:${store.orgId}`)).toBe(
        1,
      );
      expect(report.before.categories.every((c) => c.payloadBytes >= 0)).toBe(
        true,
      );
      expect(await countWhere('webhook_events', 'true')).toBe(total);
    });

    it('deletes only what no reader needs, and a rerun is a no-op', async () => {
      const report = await cleanupWebhookEventsBacklog(db as never, {
        now: NOW,
        apply: true,
        batchSize: 2,
      });
      expect(report.applied?.truncated).toBe(false);

      for (const deleted of [
        'oldCompleted',
        'oldSkipped',
        'oldFailed',
        'noStorePendingOld',
        'beforeUninstallPending',
        'beforeUninstallLinked',
        'wooStateKey',
      ])
        expect([deleted, await exists(ids[deleted])]).toEqual([deleted, false]);
      for (const kept of [
        'newCompleted',
        'oldLinked',
        'oldPending',
        'oldProcessing',
        'oldHeld',
        'oldDispatchable',
        'oldGdpr',
        'noStoreSkippedNew',
        'afterUninstall',
        'inWindowLinked',
        'reinstalledLinked',
        'wooMarker',
      ])
        expect([kept, await exists(ids[kept])]).toEqual([kept, true]);

      const [marker] = await client.unsafe<
        Array<{ raw_payload: unknown; status: string; last_error: string }>
      >(
        `SELECT raw_payload, status, last_error FROM "${namespace}".webhook_events WHERE id = $1`,
        [ids.wooMarker],
      );
      expect(marker).toEqual({
        raw_payload: {},
        status: 'skipped',
        last_error: 'non_cod_payment_method',
      });
      // Routing reads the marker exactly as before.
      const found = await events.findBySourceAndIdempotency(
        'woocommerce',
        `woocommerce:${store.orgId}`,
        `order.create:${store.integrationId}:77`,
      );
      expect(found?.status).toBe('skipped');

      const again = await cleanupWebhookEventsBacklog(db as never, {
        now: NOW,
        apply: true,
      });
      expect(again.applied).toEqual({
        deleted: { unlinked_finished: 0, no_store: 0, before_uninstall: 0 },
        scrubbed: 0,
        passes: 4,
        truncated: false,
      });
    });

    it('the hourly job applies the same rules', async () => {
      const owned = {
        storeDomain: store.storeDomain,
        org_id: store.orgId,
        integration_id: store.integrationId,
      };
      const old = await webhook({ ...owned, idempotency_key: 'job-old' });
      const fresh = await webhook({
        ...owned,
        idempotency_key: 'job-fresh',
        received_at: ago(HOUR),
      });

      const result = await retention.run({ now: NOW });

      expect(result.deleted.unlinked_finished).toBe(1);
      expect(await exists(old)).toBe(false);
      expect(await exists(fresh)).toBe(true);
    });

    it('a resend inside 48h is still a duplicate; after deletion it is stored again', async () => {
      const owned = {
        storeDomain: store.storeDomain,
        org_id: store.orgId,
        integration_id: store.integrationId,
      };
      await webhook({
        ...owned,
        idempotency_key: 'resend-recent',
        received_at: ago(HOUR),
      });
      await webhook({ ...owned, idempotency_key: 'resend-old' });
      await retention.run({ now: NOW });

      const resend = (key: string) =>
        events.insertIfNew({
          platform: 'shopify',
          jobType: 'order.create',
          idempotencyKey: key,
          storeDomain: store.storeDomain,
          orgId: store.orgId,
          integrationId: store.integrationId,
          rawPayload: orderPayload,
        });
      expect(await resend('resend-recent')).toBeNull();
      // Accepted again: order creation itself is keyed by
      // (integration_id, external_order_id), so it cannot duplicate the order.
      expect(await resend('resend-old')).not.toBeNull();
      await expect(
        seed('orders', {
          org_id: store.orgId,
          integration_id: store.integrationId,
          external_order_id: 'foxtrot-1001',
        }),
      ).rejects.toThrow(/unique_external_order_per_integration/);
      expect(WEBHOOK_EVENT_RETENTION_MS).toBe(48 * HOUR);
    });
  });

  describe('Shopify 48-hour uninstall window', () => {
    const integrationsRepo = new IntegrationsRepository(
      db as never,
      new ConfigService({ SHOPIFY_TOKEN_ENCRYPTION_KEY: 'k'.repeat(32) }),
    );
    const verificationsRepo = new VerificationsRepository(db as never);
    const uninstall = new ShopifyBillingWebhookService(
      integrationsRepo,
      events,
      verificationsRepo,
      new VerificationAutoCancellationsRepository(db as never),
    );
    const gdpr = new ShopifyGdprWebhookService(
      {} as never,
      integrationsRepo,
      events,
      deletion,
      new PhoneService(),
      phoneHasher,
      phoneArchive,
    );
    const job = new ShopifyUninstallRetentionService(
      integrationsRepo,
      deletion,
    );
    const at = (ms: number) => new Date(Date.now() + ms);

    /** A store with one verification per open status, plus one confirmed. */
    async function installedStore(label: string) {
      const store = await seedStore(label);
      const statuses = ['pending', 'blocked', 'sent', 'delivered', 'read'];
      const open: Record<string, string> = {};
      for (const status of statuses) {
        const orderId = (await seed('orders', {
          org_id: store.orgId,
          integration_id: store.integrationId,
          external_order_id: `${label}-${status}`,
          customer_phone: '+201000000000',
        }))!;
        open[status] = (await seed('verifications', {
          org_id: store.orgId,
          order_id: orderId,
          status,
          metadata:
            status === 'blocked' ? { reason: 'plan_limit_reached' } : {},
        }))!;
      }
      await client.unsafe(
        `UPDATE "${namespace}".verifications SET status = 'confirmed' WHERE id = $1`,
        [store.verificationId],
      );
      return { store, open };
    }

    const uninstallStore = (store: SeededStore) =>
      uninstall.handleAppUninstalled({ id: 1 } as never, store.storeDomain);

    async function backdateUninstall(store: SeededStore, hoursAgo: number) {
      await client.unsafe(
        `UPDATE "${namespace}".integrations SET uninstalled_at = $2 WHERE id = $1`,
        [
          store.integrationId,
          new Date(Date.now() - hoursAgo * HOUR).toISOString(),
        ],
      );
    }

    const redact = (store: SeededStore, deliveryId: string) =>
      gdpr.handleShopRedact(
        { shop_id: '1', shop_domain: store.storeDomain },
        store.storeDomain,
        deliveryId,
        'shop/redact',
      );

    const accountRows = async (store: SeededStore) => ({
      organizations: await countWhere('organizations', `id = '${store.orgId}'`),
      integrations: await countWhere(
        'integrations',
        `id = '${store.integrationId}'`,
      ),
      memberships: await countWhere('memberships', `org_id = '${store.orgId}'`),
    });

    it('uninstall keeps every row, deactivates the store and closes open work for good', async () => {
      const { store, open } = await installedStore('hotel');
      const before = await inventory(store);

      await uninstallStore(store);

      // Nothing deleted; stopping the auto-cancellation records one event.
      expect(await inventory(store)).toEqual({
        ...before,
        verification_auto_cancellation_events:
          before.verification_auto_cancellation_events + 1,
      });
      expect(await accountRows(store)).toEqual({
        organizations: 1,
        integrations: 1,
        memberships: 1,
      });
      const [integration] = await client.unsafe<
        Array<{
          is_active: boolean;
          access_token: string | null;
          billing_status: string;
          shopify_subscription_id: string | null;
          uninstalled_at: Date | null;
        }>
      >(
        `SELECT is_active, access_token, billing_status, shopify_subscription_id, uninstalled_at FROM "${namespace}".integrations WHERE id = $1`,
        [store.integrationId],
      );
      expect(integration).toMatchObject({
        is_active: false,
        access_token: null,
        billing_status: 'cancelled',
        shopify_subscription_id: null,
      });
      expect(integration.uninstalled_at).not.toBeNull();

      const rows = await client.unsafe<
        Array<{ id: string; status: string; reason: string | null }>
      >(
        `SELECT id, status::text, metadata->>'reason' AS reason FROM "${namespace}".verifications WHERE org_id = $1`,
        [store.orgId],
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(open.pending)).toMatchObject({
        status: 'failed',
        reason: 'store_uninstalled',
      });
      expect(byId.get(open.blocked)).toMatchObject({
        status: 'failed',
        reason: 'store_uninstalled',
      });
      for (const status of ['sent', 'delivered', 'read'])
        expect(byId.get(open[status])).toMatchObject({
          status: 'expired',
          reason: 'store_uninstalled',
        });
      expect(byId.get(store.verificationId)?.status).toBe('confirmed');
      // Every closed row is final for every automation job, and no retry or
      // recovery path accepts its reason.
      for (const row of rows)
        expect(AUTOMATION_FINAL_STATUSES).toContain(row.status);
      expect(isRetryableVerificationReason('store_uninstalled')).toBe(false);
      expect(
        await verificationsRepo.reopenRetryableInitialFailure(
          open.pending,
          store.orgId,
        ),
      ).toBe(false);
      expect(
        await verificationsRepo.listCapacityRecoveryCandidates({
          orgId: store.orgId,
          reasons: CAPACITY_BLOCK_REASONS,
          legacyFailedSince: new Date(0).toISOString(),
          limit: 100,
        }),
      ).toEqual([]);
      const [autoCancel] = await client.unsafe<
        Array<{ status: string; reason: string }>
      >(
        `SELECT status, reason FROM "${namespace}".verification_auto_cancellations WHERE verification_id = $1`,
        [store.verificationId],
      );
      expect(autoCancel).toEqual({
        status: 'stopped',
        reason: 'store_uninstalled',
      });

      // A redelivered uninstall keeps the first time: the window never grows.
      await backdateUninstall(store, 30);
      await uninstallStore(store);
      const [again] = await client.unsafe<Array<{ uninstalled_at: Date }>>(
        `SELECT uninstalled_at FROM "${namespace}".integrations WHERE id = $1`,
        [store.integrationId],
      );
      expect(
        Date.now() - new Date(again.uninstalled_at).getTime(),
      ).toBeGreaterThan(29 * HOUR);
    });

    it('a reinstall at 47h keeps the history, cancels the deletion and never reopens old work', async () => {
      const { store, open } = await installedStore('india');
      await uninstallStore(store);
      await backdateUninstall(store, 47);
      const kept = await inventory(store);

      await integrationsRepo.upsertShopifyIntegration(
        store.orgId,
        store.storeDomain,
        'shopify',
        'new-offline-token',
      );

      const [integration] = await client.unsafe<
        Array<{ is_active: boolean; uninstalled_at: Date | null }>
      >(
        `SELECT is_active, uninstalled_at FROM "${namespace}".integrations WHERE id = $1`,
        [store.integrationId],
      );
      expect(integration).toEqual({ is_active: true, uninstalled_at: null });
      // The usual retention rules (unrelated to the uninstall) have run once;
      // from here on, nothing more of this store may go.
      await retention.run({ now: at(2 * HOUR) });
      const baseline = await inventory(store);
      const linkedWebhooks = () =>
        countWhere(
          'webhook_events',
          `org_id = '${store.orgId}' AND order_id IS NOT NULL`,
        );
      const linkedBefore = await linkedWebhooks();
      expect(linkedBefore).toBeGreaterThan(0);
      expect(baseline.orders).toBe(kept.orders);
      expect(baseline.verifications).toBe(kept.verifications);

      // Past the original 48h: the job and the hourly retention leave it.
      // (Other suites' stores past their window may be deleted by this run.)
      const result = await job.run(at(2 * HOUR));
      expect(result.failed).toBe(0);
      await retention.run({ now: at(2 * HOUR) });
      expect(await inventory(store)).toEqual(baseline);
      expect(await linkedWebhooks()).toBe(linkedBefore);
      expect(await accountRows(store)).toEqual({
        organizations: 1,
        integrations: 1,
        memberships: 1,
      });

      // The old pending order stays closed: an active store's retry and
      // capacity recovery both refuse it.
      expect(
        await verificationsRepo.reopenRetryableInitialFailure(
          open.pending,
          store.orgId,
        ),
      ).toBe(false);
      expect(
        await verificationsRepo.listCapacityRecoveryCandidates({
          orgId: store.orgId,
          reasons: CAPACITY_BLOCK_REASONS,
          legacyFailedSince: new Date(0).toISOString(),
          limit: 100,
        }),
      ).toEqual([]);
    });

    it('a reinstall inside 48h skips the deletion and leaves the phone archive unchanged', async () => {
      const { store } = await installedStore('archive-reinstall');
      await history.sync();
      await uninstallStore(store);
      await backdateUninstall(store, 47);
      await integrationsRepo.upsertShopifyIntegration(
        store.orgId,
        store.storeDomain,
        'shopify',
        'new-offline-token',
      );
      const archiveBefore = JSON.stringify(
        await client.unsafe(
          `SELECT * FROM "${namespace}".customer_phone_archive ORDER BY phone_hash`,
        ),
      );
      const ordersBefore = await countWhere(
        'orders',
        `org_id = '${store.orgId}'`,
      );

      await expect(
        deletion.deleteUninstalledShopifyStore(store, {
          dueBefore: new Date(Date.now() + HOUR).toISOString(),
        }),
      ).resolves.toEqual({ outcome: 'skipped', reason: 'reinstalled' });
      await redact(store, 'redact-archive-reinstall');

      expect(
        JSON.stringify(
          await client.unsafe(
            `SELECT * FROM "${namespace}".customer_phone_archive ORDER BY phone_hash`,
          ),
        ),
      ).toBe(archiveBefore);
      expect(await countWhere('orders', `org_id = '${store.orgId}'`)).toBe(
        ordersBefore,
      );
    });

    it('the job deletes a store still uninstalled after 48h, and only that store', async () => {
      const { store } = await installedStore('juliet');
      const { store: fresh } = await installedStore('kilo');
      const { store: live } = await installedStore('lima');
      await uninstallStore(store);
      await uninstallStore(fresh);
      await backdateUninstall(store, 48 * 1 + 1 / 60);
      await backdateUninstall(fresh, 47);
      const freshBefore = await inventory(fresh);
      const liveBefore = await inventory(live);

      const result = await job.run();

      expect(result.deletedStores).toBeGreaterThanOrEqual(1);
      expect(result.failed).toBe(0);
      expect(await accountRows(store)).toEqual({
        organizations: 0,
        integrations: 0,
        memberships: 0,
      });
      expect(
        Object.values(await inventory(store)).every((count) => count === 0),
      ).toBe(true);
      expect(await inventory(fresh)).toEqual(freshBefore);
      expect(await inventory(live)).toEqual(liveBefore);
      expect(SHOPIFY_UNINSTALL_DATA_RETENTION_MS).toBe(48 * HOUR);

      // A second run finds nothing for it.
      const again = await job.run();
      expect(again.deletedStores).toBe(0);
    });

    it('shop/redact deletes a still-uninstalled store at once', async () => {
      const { store } = await installedStore('mike');
      await uninstallStore(store);

      await expect(redact(store, 'redact-mike')).resolves.toEqual({
        received: true,
      });

      expect(await accountRows(store)).toEqual({
        organizations: 0,
        integrations: 0,
        memberships: 0,
      });
      const after = await inventory(store);
      // Only the redact request row, detached, remains.
      expect({ ...after, webhook_events: 0 }).toEqual(
        Object.fromEntries(Object.keys(after).map((k) => [k, 0])),
      );
    });

    it('shop/redact after a reinstall deletes nothing', async () => {
      const { store } = await installedStore('november');
      await uninstallStore(store);
      await integrationsRepo.upsertShopifyIntegration(
        store.orgId,
        store.storeDomain,
        'shopify',
        'new-offline-token',
      );
      const before = await inventory(store);

      await expect(redact(store, 'redact-november')).resolves.toEqual({
        received: true,
      });

      expect(await accountRows(store)).toEqual({
        organizations: 1,
        integrations: 1,
        memberships: 1,
      });
      const after = await inventory(store);
      // The request row itself is stored, as for any GDPR request.
      expect(after).toEqual({
        ...before,
        webhook_events: before.webhook_events + 1,
      });
    });

    it('the job and shop/redact are idempotent in any order, even together', async () => {
      const first = await installedStore('oscar');
      const second = await installedStore('papa');
      const third = await installedStore('quebec');
      for (const { store } of [first, second, third]) {
        await uninstallStore(store);
        await backdateUninstall(store, 49);
      }

      // Job, then redact.
      await job.run();
      await expect(redact(first.store, 'redact-oscar')).resolves.toEqual({
        received: true,
      });
      // Redact, then job (papa was already deleted by the run above; quebec
      // too). Recreate the race on a fresh store: both at once.
      const race = await installedStore('romeo');
      await uninstallStore(race.store);
      await backdateUninstall(race.store, 49);
      const [jobResult, redactResult] = await Promise.all([
        job.run(),
        redact(race.store, 'redact-romeo'),
      ]);
      expect(jobResult.failed).toBe(0);
      expect(redactResult).toEqual({ received: true });
      await expect(redact(race.store, 'redact-romeo-2')).resolves.toEqual({
        received: true,
      });
      const last = await job.run();
      expect(last).toMatchObject({ deletedStores: 0, failed: 0 });
      for (const { store } of [first, second, third, race])
        expect(await accountRows(store)).toEqual({
          organizations: 0,
          integrations: 0,
          memberships: 0,
        });

      // The guarded routine reports a gone store as not_found, not an error.
      await expect(
        deletion.deleteUninstalledShopifyStore(race.store),
      ).resolves.toEqual({ outcome: 'skipped', reason: 'not_found' });
    });

    it('the 0096 migration applies, and re-applies, cleanly', async () => {
      const migration = readFileSync(
        resolve(__dirname, '../drizzle/0096_integration_uninstalled_at.sql'),
        'utf8',
      );
      for (let run = 0; run < 2; run += 1)
        for (const statement of migration.split('--> statement-breakpoint'))
          if (statement.trim())
            await client.unsafe(
              statement.replaceAll(
                '"integrations"',
                `"${namespace}"."integrations"`,
              ),
            );
    });
  });

  describe('migrations 0135 and 0136', () => {
    const migration = readFileSync(
      resolve(__dirname, '../drizzle/0135_customer_phone_archive.sql'),
      'utf8',
    );
    const insert = (values: string) =>
      client.unsafe(
        `INSERT INTO "${namespace}".customer_phone_archive
           (phone_hash, orders, first_seen_month, last_seen_month) VALUES (${values})`,
      );
    const hash = 'a'.repeat(64);

    it('creates the archive with row security, and re-applies cleanly', async () => {
      await client.unsafe(`DROP TABLE "${namespace}".customer_phone_archive`);
      for (let run = 0; run < 2; run += 1)
        for (const statement of migration.split('--> statement-breakpoint'))
          if (statement.trim()) await client.unsafe(statement);

      await client.unsafe(
        readFileSync(
          resolve(
            __dirname,
            '../drizzle/0136_customer_phone_archive_shipped.sql',
          ),
          'utf8',
        ),
      );
      await client.unsafe(
        `SELECT shipped FROM "${namespace}".customer_phone_archive LIMIT 0`,
      );
      const [table] = await client<Array<{ secured: boolean }>>`
        SELECT c.relrowsecurity AS secured FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${namespace} AND c.relname = 'customer_phone_archive'`;
      expect(table.secured).toBe(true);
      const [foreign] = await client<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_constraint c
        JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = ${namespace} AND c.contype = 'f'
          AND c.conrelid = (${namespace + '.customer_phone_archive'})::regclass`;
      expect(foreign.n).toBe(0);
    });

    it('refuses a bad hash, a negative counter and a date that is not a month start', async () => {
      await insert(`'${hash}', 1, '2026-01-01', '2026-02-01'`);
      await expect(
        insert(`'not-a-hash', 1, '2026-01-01', '2026-01-01'`),
      ).rejects.toMatchObject({
        constraint_name: 'customer_phone_archive_hash_check',
      });
      await expect(
        insert(`'${'b'.repeat(64)}', -1, '2026-01-01', '2026-01-01'`),
      ).rejects.toMatchObject({
        constraint_name: 'customer_phone_archive_orders_check',
      });
      await expect(
        insert(`'${'c'.repeat(64)}', 1, '2026-01-15', '2026-02-01'`),
      ).rejects.toMatchObject({
        constraint_name: 'customer_phone_archive_months_check',
      });
      await expect(
        insert(`'${'d'.repeat(64)}', 1, '2026-03-01', '2026-02-01'`),
      ).rejects.toMatchObject({
        constraint_name: 'customer_phone_archive_months_check',
      });
    });
  });

  describe('migrations 0137 and 0138', () => {
    const apply = async (name: string) => {
      const migration = readFileSync(
        resolve(__dirname, '../drizzle', name),
        'utf8',
      );
      for (const statement of migration.split('--> statement-breakpoint'))
        if (statement.trim()) await client.unsafe(statement);
    };
    const secured = async (table: string) => {
      const [row] = await client<Array<{ secured: boolean }>>`
        SELECT c.relrowsecurity AS secured FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${namespace} AND c.relname = ${table}`;
      return row.secured;
    };

    it('create the exclusions and network counters, and re-apply cleanly', async () => {
      await client.unsafe(
        `DROP TABLE "${namespace}".customer_phone_exclusions;
         ALTER TABLE "${namespace}".integrations DROP COLUMN network_excluded;
         ALTER TABLE "${namespace}".customer_phone_archive
           DROP COLUMN IF EXISTS net_orders, DROP COLUMN IF EXISTS net_confirmed,
           DROP COLUMN IF EXISTS net_refused, DROP COLUMN IF EXISTS net_no_reply,
           DROP COLUMN IF EXISTS net_stores`,
      );
      for (let run = 0; run < 2; run += 1) {
        await apply('0137_customer_phone_exclusions.sql');
        await apply('0138_customer_phone_archive_network.sql');
      }

      expect(await secured('customer_phone_exclusions')).toBe(true);
      const orgId = (await seed('organizations', { name: 'migration org' }))!;
      const integrationId = (await seed('integrations', {
        org_id: orgId,
        platform_type: 'shopify',
        platform_store_url: `migration-${randomUUID().slice(0, 8)}.myshopify.com`,
      }))!;
      expect(
        await countWhere(
          'integrations',
          `id = '${integrationId}' AND network_excluded = false`,
        ),
      ).toBe(1);
      const [archive] = await client.unsafe<Array<Record<string, number>>>(
        `INSERT INTO "${namespace}".customer_phone_archive
           (phone_hash, orders, first_seen_month, last_seen_month)
         VALUES ($1, 1, '2026-01-01', '2026-01-01')
         RETURNING net_orders, net_confirmed, net_refused, net_no_reply, net_stores`,
        ['e'.repeat(64)],
      );
      expect(Object.values(archive)).toEqual([0, 0, 0, 0, 0]);
    });

    it('refuses a bad hash, an unknown source and a negative network counter', async () => {
      const exclude = (hash: string, source: string) =>
        client.unsafe(
          `INSERT INTO "${namespace}".customer_phone_exclusions (phone_hash, source)
           VALUES ($1, $2)`,
          [hash, source],
        );
      await exclude('f'.repeat(64), 'shop_phone');
      await expect(exclude('not-a-hash', 'shop_phone')).rejects.toMatchObject({
        constraint_name: 'customer_phone_exclusions_hash_check',
      });
      await expect(exclude('1'.repeat(64), 'staff')).rejects.toMatchObject({
        constraint_name: 'customer_phone_exclusions_source_check',
      });
      for (const column of [
        'net_orders',
        'net_confirmed',
        'net_refused',
        'net_no_reply',
        'net_stores',
      ])
        await expect(
          client.unsafe(
            `UPDATE "${namespace}".customer_phone_archive SET ${column} = -1
             WHERE phone_hash = $1`,
            ['e'.repeat(64)],
          ),
        ).rejects.toMatchObject({
          constraint_name: `customer_phone_archive_${column}_check`,
        });
    });
  });
});
