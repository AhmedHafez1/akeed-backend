import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SQL, eq } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/infrastructure/database/schema';
import * as schema from '../src/infrastructure/database';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { DUPLICATE_ORDER_WINDOW_HOURS } from '../src/shared/verification/duplicate-order.policy';

/**
 * Migration 0128 and the duplicate-order hold over PostgreSQL: the lookup that
 * finds an earlier order, the status guard on release and cancel, and that
 * nothing crosses from one store or org to another.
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

const namespace = `duplicate_${randomUUID().replaceAll('-', '')}`;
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

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const orgA = randomUUID();
const orgB = randomUUID();
const storeA = randomUUID();
const storeA2 = randomUUID();
const storeB = randomUUID();

async function order(params: {
  orgId?: string;
  integrationId?: string;
  phone?: string;
  total?: string | null;
  createdAt: string;
  isTest?: boolean;
  id?: string;
}): Promise<string> {
  const id = params.id ?? randomUUID();
  await db.insert(tables.orders).values({
    id,
    orgId: params.orgId ?? orgA,
    integrationId: params.integrationId ?? storeA,
    externalOrderId: `ext-${id}`,
    orderNumber: `#${id.slice(0, 4)}`,
    customerPhone: params.phone ?? '+201001234567',
    customerName: 'Customer',
    totalPrice: params.total === undefined ? '450.00' : params.total,
    currency: 'EGP',
    isTest: params.isTest ?? false,
    createdAt: params.createdAt,
  });
  return id;
}

let orders: OrdersRepository;
let verifications: VerificationsRepository;

beforeAll(async () => {
  await client`CREATE SCHEMA ${client(namespace)}`;
  await client.unsafe(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);
  for (const candidate of Object.values(tables)) {
    if (
      typeof candidate === 'function' &&
      'enumName' in candidate &&
      'enumValues' in candidate
    ) {
      // The status enum as production has it before 0128.
      const values = (candidate.enumValues as string[]).filter(
        (value) =>
          !(
            candidate.enumName === 'verification_status' && value === 'on_hold'
          ),
      );
      await client.unsafe(
        `CREATE TYPE "${String(candidate.enumName)}" AS ENUM (${values.map((item) => `'${item}'`).join(', ')})`,
      );
    }
  }
  for (const table of [
    tables.orders,
    tables.verifications,
    tables.verificationChangeRequests,
    tables.verificationShippingNotifications,
    tables.verificationAutoCancellations,
  ])
    await scaffold(table);
  await client.unsafe(
    `ALTER TABLE "verifications" DROP COLUMN "duplicate_of_order_id"`,
  );
  await migrate('0128_duplicate_order_hold.sql');
  orders = new OrdersRepository(db as never);
  verifications = new VerificationsRepository(db as never);
});

afterAll(async () => {
  await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
  await client.end();
});

describe('migration 0128', () => {
  it('re-applies cleanly', async () => {
    await expect(
      migrate('0128_duplicate_order_hold.sql'),
    ).resolves.toBeUndefined();
  });

  it('adds the status, the column and the store-phone index', async () => {
    const [enumRow] = await client`
      SELECT 1 AS ok FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'verification_status' AND e.enumlabel = 'on_hold'`;
    expect(enumRow?.ok).toBe(1);
    const [index] = await client`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = ${namespace} AND indexname = 'idx_orders_integration_phone_created'`;
    expect(index?.indexdef).toContain('WHERE (is_test = false)');
  });

  it('refuses a held row without the order it duplicates', async () => {
    const orderId = await order({ createdAt: ago(HOUR) });
    await expect(
      db.insert(tables.verifications).values({
        orgId: orgA,
        orderId,
        status: 'on_hold',
      }),
    ).rejects.toThrow();
  });

  it('refuses a duplicate reference to another org', async () => {
    const foreign = await order({
      orgId: orgB,
      integrationId: storeB,
      createdAt: ago(HOUR),
    });
    const orderId = await order({ createdAt: ago(HOUR) });
    await expect(
      db.insert(tables.verifications).values({
        orgId: orgA,
        orderId,
        status: 'on_hold',
        duplicateOfOrderId: foreign,
      }),
    ).rejects.toThrow();
  });
});

describe('findPossibleDuplicateOf', () => {
  const lookup = (orgId: string, orderId: string) =>
    orders.findPossibleDuplicateOf({
      orgId,
      orderId,
      windowHours: DUPLICATE_ORDER_WINDOW_HOURS,
    });

  it('finds the newest earlier order with the same phone and total', async () => {
    const phone = '+201000000001';
    await order({ phone, createdAt: ago(20 * HOUR) });
    const newest = await order({
      phone,
      total: '450',
      createdAt: ago(2 * HOUR),
    });
    const candidate = await order({ phone, createdAt: ago(HOUR) });

    await expect(lookup(orgA, candidate)).resolves.toBe(newest);
  });

  it.each<[string, Parameters<typeof order>[0]]>([
    ['a different total', { total: '451.00', createdAt: ago(2 * HOUR) }],
    ['an order over 24 hours earlier', { createdAt: ago(25 * HOUR) }],
    ['a test order', { isTest: true, createdAt: ago(2 * HOUR) }],
    [
      'another store of the org',
      { integrationId: storeA2, createdAt: ago(2 * HOUR) },
    ],
    [
      'another org',
      { orgId: orgB, integrationId: storeB, createdAt: ago(2 * HOUR) },
    ],
    ['a later order', { createdAt: ago(0) }],
  ])('ignores %s', async (_label, earlier) => {
    const phone = `+2010${Math.floor(Math.random() * 1e8)}`;
    await order({ ...earlier, phone });
    const candidate = await order({ phone, createdAt: ago(HOUR) });

    await expect(lookup(orgA, candidate)).resolves.toBeNull();
  });

  it('of two orders created together, holds only the later one', async () => {
    const phone = '+201000000002';
    const at = ago(HOUR);
    const [low, high] = [randomUUID(), randomUUID()].sort();
    await order({ phone, createdAt: at, id: low });
    await order({ phone, createdAt: at, id: high });

    await expect(lookup(orgA, low)).resolves.toBeNull();
    await expect(lookup(orgA, high)).resolves.toBe(low);
  });

  it('does not look up an order of another org', async () => {
    const phone = '+201000000003';
    await order({ phone, createdAt: ago(2 * HOUR) });
    const candidate = await order({ phone, createdAt: ago(HOUR) });

    await expect(lookup(orgB, candidate)).resolves.toBeNull();
  });

  it('never matches an order without a total', async () => {
    const phone = '+201000000004';
    await order({ phone, total: null, createdAt: ago(2 * HOUR) });
    const candidate = await order({ phone, total: null, createdAt: ago(HOUR) });

    await expect(lookup(orgA, candidate)).resolves.toBeNull();
  });
});

describe('findDuplicateSummaries', () => {
  it('returns the earlier order with its verification, for its own org only', async () => {
    const withVerification = await order({ createdAt: ago(3 * HOUR) });
    const verificationId = randomUUID();
    await db.insert(tables.verifications).values({
      id: verificationId,
      orgId: orgA,
      orderId: withVerification,
      status: 'confirmed',
    });
    const without = await order({ createdAt: ago(2 * HOUR) });
    const other = await order({
      orgId: orgB,
      integrationId: storeB,
      createdAt: ago(HOUR),
    });

    const rows = await orders.findDuplicateSummaries(orgA, [
      withVerification,
      without,
      other,
    ]);

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === withVerification)).toMatchObject({
      status: 'confirmed',
      verificationId,
    });
    expect(rows.find((row) => row.id === without)).toMatchObject({
      status: null,
      verificationId: null,
    });
  });
});

describe('held order transitions', () => {
  async function heldVerification(): Promise<string> {
    const earlier = await order({ createdAt: ago(2 * HOUR) });
    const orderId = await order({ createdAt: ago(HOUR) });
    const id = randomUUID();
    await db.insert(tables.verifications).values({
      id,
      orgId: orgA,
      orderId,
      status: 'on_hold',
      duplicateOfOrderId: earlier,
      metadata: { reason: 'possible_duplicate' },
    });
    return id;
  }

  const read = async (id: string) =>
    (
      await db
        .select()
        .from(tables.verifications)
        .where(eq(tables.verifications.id, id))
    )[0];

  it('reads as possible_duplicate in Needs action', async () => {
    const id = await heldVerification();
    await expect(verifications.findNeedsActionReason(id, orgA)).resolves.toBe(
      'possible_duplicate',
    );
  });

  it('releases once, for its own org only', async () => {
    const id = await heldVerification();

    await expect(verifications.releaseHeld(id, orgB, 'user-b')).resolves.toBe(
      false,
    );
    await expect(verifications.releaseHeld(id, orgA, 'user-a')).resolves.toBe(
      true,
    );
    await expect(verifications.releaseHeld(id, orgA, 'user-a')).resolves.toBe(
      false,
    );
    const row = await read(id);
    expect(row.status).toBe('pending');
    expect(row.duplicateOfOrderId).not.toBeNull();
    expect(row.metadata).toMatchObject({ hold_released_by: 'user-a' });
    expect(row.metadata).not.toHaveProperty('reason');
  });

  it('goes back on hold only while unsent', async () => {
    const id = await heldVerification();
    await verifications.releaseHeld(id, orgA, 'user-a');

    await expect(verifications.returnToHold(id, orgA)).resolves.toBe(true);
    expect((await read(id)).status).toBe('on_hold');

    await verifications.releaseHeld(id, orgA, 'user-a');
    await db
      .update(tables.verifications)
      .set({ lastSentAt: ago(0) })
      .where(eq(tables.verifications.id, id));
    await expect(verifications.returnToHold(id, orgA)).resolves.toBe(false);
  });

  it('is canceled by the merchant with the duplicate source', async () => {
    const id = await heldVerification();

    const row = await verifications.markMerchantNoReplyCanceled(
      id,
      orgA,
      ago(0),
    );

    expect(row?.status).toBe('canceled');
    expect(row?.cancellationSource).toBe('merchant_duplicate');
    await expect(
      verifications.markMerchantNoReplyCanceled(id, orgA, ago(0)),
    ).resolves.toBeNull();
  });
});
