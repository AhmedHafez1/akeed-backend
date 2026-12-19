import { AdminQueryRepository } from '../src/modules/admin/admin-query.repository';
import { weeklyHistoryMetrics } from '../src/modules/admin/admin-customer-history';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/infrastructure/database/schema';
import * as schema from '../src/infrastructure/database';
import { CustomerOrderOutcomesRepository } from '../src/infrastructure/database/repositories/customer-order-outcomes.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { CustomerHistoryService } from '../src/modules/customer-history/customer-history.service';
import { hashCustomerPhone } from '../src/shared/customers/customer-phone-hash';

/**
 * Migration 0129 and the customer history sync over PostgreSQL: which orders
 * are recorded, that the phone is kept only as a hash, that changes reach
 * recent rows, and that a redact or a delete removes them.
 */

function isolatedDatabaseUrl(): string {
  const value = process.env.E01_TEST_DATABASE_URL;
  if (!value)
    throw new Error(
      'NOT RUN: E01_TEST_DATABASE_URL is required; application DATABASE_URL is never used.',
    );
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/akeed_e01_test' ||
    url.username !== 'e01_test' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'NOT RUN: use local PostgreSQL, user e01_test, database akeed_e01_test, without query parameters.',
    );
  return value;
}

const namespace = `history_${randomUUID().replaceAll('-', '')}`;
const client = postgres(isolatedDatabaseUrl(), {
  max: 4,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema });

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
  for (const unique of definition.uniqueConstraints)
    columns.push(
      `CONSTRAINT "${unique.name}" UNIQUE (${unique.columns.map((column) => `"${column.name}"`).join(', ')})`,
    );
  await client.unsafe(
    `CREATE TABLE "${definition.name}" (${columns.join(', ')})`,
  );
}

/** One transaction, as the migrator applies pending migrations. */
async function migrate(name: string) {
  const statements = readFileSync(
    resolve(__dirname, '../drizzle', name),
    'utf8',
  )
    .split('--> statement-breakpoint')
    .filter((part) => part.trim());
  await client.begin(async (tx) => {
    for (const statement of statements) await tx.unsafe(statement);
  });
}

const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const key = 'k'.repeat(32);
const phone = '+201001234567';

const orgA = randomUUID();
const orgB = randomUUID();
const storeA = randomUUID();
const storeB = randomUUID();

interface Seeded {
  orderId: string;
  verificationId: string;
  externalOrderId: string;
}

async function seed(params: {
  orgId?: string;
  integrationId?: string;
  phone?: string;
  isTest?: boolean;
  externalOrderId?: string;
  createdAt?: string;
  status?: 'pending' | 'sent' | 'confirmed' | 'canceled' | 'no_reply';
  confirmedAt?: string | null;
}): Promise<Seeded> {
  const orderId = randomUUID();
  const verificationId = randomUUID();
  const externalOrderId = params.externalOrderId ?? `ext-${orderId}`;
  const createdAt = params.createdAt ?? ago(DAY);
  await db.insert(tables.orders).values({
    id: orderId,
    orgId: params.orgId ?? orgA,
    integrationId: params.integrationId ?? storeA,
    externalOrderId,
    orderNumber: `#${orderId.slice(0, 4)}`,
    customerPhone: params.phone ?? phone,
    customerName: 'Customer',
    totalPrice: '450.00',
    currency: 'EGP',
    isTest: params.isTest ?? false,
    createdAt,
  });
  await db.insert(tables.verifications).values({
    id: verificationId,
    orgId: params.orgId ?? orgA,
    orderId,
    status: params.status ?? 'confirmed',
    confirmedAt:
      params.confirmedAt === undefined ? createdAt : params.confirmedAt,
    confirmationSource: 'customer',
    createdAt,
  });
  return { orderId, verificationId, externalOrderId };
}

async function row(verificationId: string) {
  const [found] = await client<Record<string, unknown>[]>`
    SELECT * FROM customer_order_outcomes WHERE verification_id = ${verificationId}`;
  return found;
}

const config = { get: () => key } as unknown as ConfigService;
let outcomes: CustomerOrderOutcomesRepository;
let history: CustomerHistoryService;

beforeAll(async () => {
  await client`CREATE SCHEMA ${client(namespace)}`;
  await client.unsafe(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);
  for (const candidate of Object.values(tables)) {
    if (
      typeof candidate === 'function' &&
      'enumName' in candidate &&
      'enumValues' in candidate
    )
      await client.unsafe(
        `CREATE TYPE "${String(candidate.enumName)}" AS ENUM (${(candidate.enumValues as string[]).map((item) => `'${item}'`).join(', ')})`,
      );
  }
  for (const table of [
    tables.orders,
    tables.verifications,
    tables.verificationShippingNotifications,
    tables.verificationDeposits,
    // Touched by the customer redact.
    tables.webhookEvents,
    tables.customerMessages,
    tables.customerMessageReplies,
    tables.verificationDepositReceipts,
    tables.metaWebhookEvents,
    tables.whatsappConnections,
  ])
    await scaffold(table);
  await client.unsafe(`DO $$ BEGIN
    CREATE ROLE service_role NOLOGIN;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  // Recreate the pre-snapshot verification shape and apply the real migration.
  await client`ALTER TABLE verifications DROP COLUMN risk_level, DROP COLUMN risk_counts`;
  await migrate('0139_verification_risk_snapshot.sql');
  await migrate('0129_customer_order_outcomes.sql');
  outcomes = new CustomerOrderOutcomesRepository(db as never);
  history = new CustomerHistoryService(outcomes, config);
});

afterAll(async () => {
  await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
  await client.end();
});

describe('migration 0129', () => {
  it('re-applies cleanly', async () => {
    await expect(
      migrate('0129_customer_order_outcomes.sql'),
    ).resolves.toBeUndefined();
  });

  it('adds the table with row security and the creation-order index', async () => {
    const [table] = await client`
      SELECT relrowsecurity FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${namespace} AND c.relname = 'customer_order_outcomes'`;
    expect(table?.relrowsecurity).toBe(true);
    const [index] = await client`
      SELECT 1 AS ok FROM pg_indexes
      WHERE schemaname = ${namespace} AND indexname = 'idx_verifications_created_id'`;
    expect(index?.ok).toBe(1);
  });

  it('refuses anything but a 64-character hash', async () => {
    const seeded = await seed({});
    await expect(
      client`INSERT INTO customer_order_outcomes (org_id, integration_id,
        order_id, verification_id, phone_hash, order_created_at,
        verification_created_at, status)
        VALUES (${orgA}, ${storeA}, ${seeded.orderId}, ${seeded.verificationId},
          ${phone}, now(), now(), 'confirmed')`,
    ).rejects.toThrow();
    await client`DELETE FROM verifications WHERE id = ${seeded.verificationId}`;
    await client`DELETE FROM orders WHERE id = ${seeded.orderId}`;
  });
});

describe('the sync', () => {
  let real: Seeded;
  let otherOrg: Seeded;
  let old: Seeded;
  let skipped: Seeded[];

  beforeAll(async () => {
    old = await seed({ createdAt: ago(90 * DAY) });
    real = await seed({ phone: '+20 100 123 4567' });
    otherOrg = await seed({ orgId: orgB, integrationId: storeB });
    skipped = [
      await seed({ isTest: true }),
      await seed({ externalOrderId: `akeed-test-${randomUUID()}` }),
      await seed({ phone: '' }),
    ];
  });

  it('records real orders with their outcome and only a hash of the phone', async () => {
    const result = await history.sync();
    expect(result).toMatchObject({ recorded: 3, caughtUp: true });

    const recorded = await row(real.verificationId);
    expect(recorded).toMatchObject({
      org_id: orgA,
      integration_id: storeA,
      order_id: real.orderId,
      phone_hash: hashCustomerPhone(phone, key),
      phone_country: 'EG',
      status: 'confirmed',
      confirmation_source: 'customer',
      order_currency: 'EGP',
    });
    expect(recorded.confirmed_at).not.toBeNull();
    expect(JSON.stringify(recorded)).not.toContain('1001234567');
    expect(await row(otherOrg.verificationId)).toMatchObject({
      org_id: orgB,
      integration_id: storeB,
    });
    // Past orders are filled in with their outcome, however old.
    expect(await row(old.verificationId)).toMatchObject({
      status: 'confirmed',
    });
    for (const seeded of skipped)
      expect(await row(seeded.verificationId)).toBeUndefined();
  });

  it('adds nothing and rewrites nothing on a second run', async () => {
    const before = await row(real.verificationId);
    await expect(history.sync()).resolves.toEqual({
      recorded: 0,
      refreshed: 0,
      caughtUp: true,
    });
    expect((await row(real.verificationId)).synced_at).toEqual(
      before.synced_at,
    );
  });

  it('refreshes a recent order that was canceled, shipped and took a deposit', async () => {
    await client`UPDATE verifications SET status = 'canceled',
      canceled_at = now(), cancellation_source = 'customer'
      WHERE id = ${real.verificationId}`;
    await client`INSERT INTO verification_shipping_notifications
      (org_id, verification_id, stage, trigger, status)
      VALUES (${orgA}, ${real.verificationId}, 'shipped', 'fulfillment', 'sent')`;
    await client`INSERT INTO verification_deposits
      (org_id, integration_id, verification_id, order_id, confirmation_cycle,
       amount_minor, currency, order_total_minor, amount_type, amount_value,
       overdue_hours, customer_confirmed_at, state)
      VALUES (${orgA}, ${storeA}, ${real.verificationId}, ${real.orderId}, 1,
        5000, 'EGP', 45000, 'fixed', 5000, 24, now(), 'requested'),
             (${orgA}, ${storeA}, ${real.verificationId}, ${real.orderId}, 2,
        5000, 'EGP', 45000, 'fixed', 5000, 24, now(), 'received')`;

    await expect(history.sync()).resolves.toMatchObject({ refreshed: 1 });
    const refreshed = await row(real.verificationId);
    expect(refreshed).toMatchObject({
      status: 'canceled',
      cancellation_source: 'customer',
      deposit_state: 'received',
      store_canceled_at: null,
    });
    expect(refreshed.canceled_at).not.toBeNull();
    expect(refreshed.shipped_at).not.toBeNull();
  });

  it('records a store cancellation seen at shipping time apart from shipping', async () => {
    const seeded = await seed({});
    await client`INSERT INTO verification_shipping_notifications
      (org_id, verification_id, stage, trigger, status, reason_code)
      VALUES (${orgA}, ${seeded.verificationId}, 'shipped', 'tag', 'failed', 'order_cancelled')`;
    await history.sync();
    const recorded = await row(seeded.verificationId);
    expect(recorded.shipped_at).toBeNull();
    expect(recorded.store_canceled_at).not.toBeNull();
  });

  it('leaves rows older than the refresh window as they are', async () => {
    await client`UPDATE verifications SET status = 'canceled', canceled_at = now()
      WHERE id = ${old.verificationId}`;
    await history.sync();
    expect(await row(old.verificationId)).toMatchObject({
      status: 'confirmed',
    });
  });

  it('records a confirmation written after the last run', async () => {
    const late = await seed({ createdAt: new Date().toISOString() });
    await expect(history.sync()).resolves.toMatchObject({ recorded: 1 });
    expect(await row(late.verificationId)).toBeDefined();
  });

  it('removes a redacted customer and never adds them back', async () => {
    const erased = await seed({});
    await history.sync();
    expect(await row(erased.verificationId)).toBeDefined();

    const result = await new OrdersRepository(db).redactShopifyCustomer(
      orgA,
      storeA,
      { phones: [], externalOrderIds: [erased.externalOrderId] },
    );
    expect(result.orders).toBe(1);
    expect(await row(erased.verificationId)).toBeUndefined();
    expect(await row(real.verificationId)).toBeDefined();

    await history.sync();
    expect(await row(erased.verificationId)).toBeUndefined();
  });

  it('goes with its confirmation or its order', async () => {
    const byVerification = await seed({});
    const byOrder = await seed({});
    await history.sync();
    await client`DELETE FROM verifications WHERE id = ${byVerification.verificationId}`;
    expect(await row(byVerification.verificationId)).toBeUndefined();

    await client`DELETE FROM orders WHERE id = ${byOrder.orderId}`;
    const [left] = await client`
      SELECT count(*)::int AS n FROM customer_order_outcomes
      WHERE order_id IN (${byVerification.orderId}, ${byOrder.orderId})`;
    expect(left.n).toBe(0);
  });
});

describe('weekly verification history', () => {
  it('keeps the first level and counts when another insert loses the order conflict', async () => {
    const { orderId, verificationId } = await seed({});
    await client`DELETE FROM verifications WHERE id=${verificationId}`;
    const repo = new VerificationsRepository(db);
    const riskCounts = {
      confirmed: 2,
      refused: 1,
      no_reply: 0,
      other_stores: 2,
    };
    const original = await repo.createForOrderIfAbsent({
      orderId,
      orgId: orgA,
      riskLevel: 'risky',
      riskCounts,
    });
    expect(original.created).toBe(true);
    const retry = await repo.createForOrderIfAbsent({
      orderId,
      orgId: orgA,
      riskLevel: null,
      riskCounts: null,
    });
    expect(retry).toMatchObject({
      created: false,
      verification: {
        id: original.verification.id,
        riskLevel: 'risky',
        riskCounts,
      },
    });
  });

  it('rejects invalid snapshot levels', async () => {
    const { verificationId } = await seed({});
    await expect(
      client`UPDATE verifications SET risk_level='unknown' WHERE id=${verificationId}`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('counts an order once across deposits and dispatches, with UTC and store boundaries', async () => {
    const store = randomUUID(),
      excluded = randomUUID();
    await client`CREATE TABLE integrations (id uuid PRIMARY KEY, org_id uuid, network_excluded boolean)`;
    await client`INSERT INTO integrations VALUES (${store},${orgA},false),(${excluded},${orgA},true)`;
    await client`CREATE TABLE verification_message_dispatches (verification_id uuid, org_id uuid, accepted_at timestamptz)`;
    const monday = '2026-12-14T00:00:00Z';
    const add = async (
      level: 'reliable' | 'risky' | null,
      status: 'confirmed' | 'canceled' | 'no_reply' | 'pending',
      source: string | null = null,
      options: Parameters<typeof seed>[0] = {},
      country: string | null = 'EG',
    ) => {
      const item = await seed({
        integrationId: store,
        createdAt: monday,
        status,
        ...options,
      });
      await client`UPDATE orders SET customer_country=${country} WHERE id=${item.orderId}`;
      await client`UPDATE verifications SET risk_level=${level}, cancellation_source=${source},
        canceled_at=CASE WHEN status='canceled' THEN created_at + interval '1 hour' END WHERE id=${item.verificationId}`;
      return item;
    };
    const first = await add('reliable', 'confirmed');
    await add('reliable', 'canceled', 'customer');
    await add('reliable', 'no_reply');
    await add('reliable', 'pending');
    const deposit = await add('risky', 'confirmed');
    await add('risky', 'canceled', 'customer');
    await add('risky', 'canceled', 'automatic_no_reply');
    const held = await add('risky', 'canceled', 'merchant_duplicate');
    await client`UPDATE verifications SET duplicate_of_order_id=${first.orderId} WHERE id=${held.verificationId}`;
    const sent = await add('risky', 'canceled', 'merchant_no_reply');
    await client`INSERT INTO verification_message_dispatches VALUES
      (${sent.verificationId},${orgA},${monday}),
      (${sent.verificationId},${orgA},${monday})`;
    await client`INSERT INTO verification_deposits
      (org_id,integration_id,verification_id,order_id,confirmation_cycle,amount_minor,currency,order_total_minor,amount_type,amount_value,overdue_hours,customer_confirmed_at,requested_at)
      SELECT ${orgA},${store},${deposit.verificationId},${deposit.orderId},cycle,5000,'EGP',45000,'fixed',5000,24,now(),now() FROM generate_series(1,2) cycle`;
    await add(null, 'confirmed');
    await add('risky', 'confirmed', null, { isTest: true });
    await add('risky', 'confirmed', null, {
      externalOrderId: 'akeed-test-weekly',
    });
    await add('risky', 'confirmed', null, { integrationId: excluded });
    await add('risky', 'confirmed', null, {
      createdAt: '2026-09-27T23:59:59Z',
    });
    await add(
      null,
      'pending',
      null,
      { createdAt: '2026-09-28T00:00:00Z' },
      null,
    );
    await add('reliable', 'confirmed', null, {}, 'SA');
    const rows = (
      await new AdminQueryRepository(db).weeklyCustomerHistory(
        new Date('2026-12-19T12:00:00Z'),
      )
    ).map(weeklyHistoryMetrics);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      week: '2026-12-14',
      country: 'EG',
      total: 10,
      badged: { count: 9, rate: 0.9 },
      reliable: {
        total: 4,
        confirmed: { count: 1, rate: 0.25 },
        refused: { count: 1, rate: 0.25 },
        no_reply: { count: 1, rate: 0.25 },
      },
      risky: {
        total: 5,
        confirmed: { count: 1, rate: 0.2 },
        refused: { count: 1, rate: 0.2 },
        no_reply: { count: 2, rate: 0.4 },
        duplicate_held: { count: 1, rate: 0.2 },
        deposit_requested: { count: 1, rate: 0.2 },
        canceled_before_message: { count: 1, rate: 0.2 },
      },
    });
    expect(rows[1]).toMatchObject({
      week: '2026-12-14',
      country: 'SA',
      total: 1,
      badged: { count: 1, rate: 1 },
      reliable: { confirmed: { count: 1, rate: 1 } },
      risky: { total: 0, confirmed: { count: 0, rate: null } },
    });
    expect(rows[2]).toMatchObject({
      week: '2026-09-28',
      country: null,
      total: 1,
      badged: { count: 0, rate: 0 },
      reliable: { total: 0 },
      risky: { total: 0 },
    });
    expect(JSON.stringify(rows)).not.toContain(phone);
  });
});
