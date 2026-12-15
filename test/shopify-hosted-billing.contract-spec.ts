import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../src/infrastructure/database';
import { integrations } from '../src/infrastructure/database/schema';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';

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
const namespace = `shopify_hosted_${randomUUID().replaceAll('-', '')}`;
const client = postgres(databaseUrl, {
  max: 4,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema });
const repo = new IntegrationsRepository(
  db as never,
  { get: () => undefined } as never,
);
let createdSchema = false;

const MIGRATION = readFileSync(
  resolve(__dirname, '../drizzle/0117_shopify_hosted_billing.sql'),
  'utf8',
);
const MIGRATION_COLUMNS = new Set(
  [...MIGRATION.matchAll(/ADD COLUMN "([a-z_]+)"/g)].map((match) => match[1]),
);
const SHOP_GID = 'gid://shopify/Shop/123';

/**
 * The integrations table as the schema declares it before 0117, so the
 * repository's full-row reads and the migration itself run for real.
 */
async function createIntegrationsBefore0117() {
  const { columns } = getTableConfig(integrations);
  const enums = new Map<string, readonly string[]>();
  for (const column of columns) {
    const values = (column as { enumValues?: readonly string[] }).enumValues;
    if (values?.length) enums.set(column.getSQLType(), values);
  }
  for (const [name, values] of enums) {
    await client.unsafe(
      `CREATE TYPE "${namespace}"."${name}" AS ENUM (${values
        .map((value) => `'${value}'`)
        .join(', ')})`,
    );
  }
  const definitions = columns
    .filter((column) => !MIGRATION_COLUMNS.has(column.name))
    .map((column) => {
      const type = enums.has(column.getSQLType())
        ? `"${namespace}"."${column.getSQLType()}"`
        : column.getSQLType();
      return `"${column.name}" ${type}${column.name === 'id' ? ' PRIMARY KEY' : ''}`;
    });
  await client.unsafe(
    `CREATE TABLE "${namespace}".integrations (${definitions.join(', ')})`,
  );
  await client.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL search_path TO "${namespace}"`);
    const scoped = MIGRATION.replaceAll('"public".', `"${namespace}".`);
    for (const statement of scoped.split('--> statement-breakpoint'))
      if (statement.trim()) await tx.unsafe(statement);
  });
}

async function insertStore(overrides: Record<string, unknown> = {}) {
  const row = {
    id: randomUUID(),
    org_id: randomUUID(),
    platform_type: 'shopify',
    platform_store_url: `${randomUUID().slice(0, 8)}.myshopify.com`,
    is_active: true,
    billing_plan_id: 'starter',
    billing_status: 'active',
    billing_activated_at: '2026-10-01T00:00:00.000Z',
    billing_status_updated_at: '2026-10-01T00:00:00.000Z',
    shopify_shop_gid: SHOP_GID,
    metadata: '{}',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
  const keys = Object.keys(row);
  await client.unsafe(
    `INSERT INTO "${namespace}".integrations (${keys
      .map((key) => `"${key}"`)
      .join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row) as never[],
  );
  const stored = await repo.findById(row.id);
  if (!stored) throw new Error('fixture store missing');
  return stored;
}

const LITE_UPDATE = {
  planHandle: 'lite',
  planId: 'lite' as const,
  status: 'active',
  cycleStartAt: '2026-12-04T09:00:00.000Z',
  cycleEndAt: '2027-01-03T09:00:00.000Z',
  observedAt: '2026-12-04T10:00:00.000Z',
  transition: 'plan_change' as const,
};

describe('Shopify App Pricing billing PostgreSQL contract', () => {
  beforeAll(async () => {
    await client`CREATE SCHEMA ${client(namespace)}`;
    createdSchema = true;
    await createIntegrationsBefore0117();
  });

  afterAll(async () => {
    try {
      if (createdSchema) await client`DROP SCHEMA ${client(namespace)} CASCADE`;
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  it('adds the hosted columns with safe defaults for existing stores', async () => {
    const store = await insertStore();
    expect(store.shopifyHostedBilling).toBe(false);
    expect(store.shopifyHostedCheckoutPending).toBe(false);
    expect(store.shopifyHostedPlanHandle).toBeNull();
  });

  it('starts a new paid period on a hosted plan change', async () => {
    const store = await insertStore({
      paid_through_at: '2026-12-01T00:00:00.000Z',
      shopify_hosted_checkout_pending: true,
    });

    await expect(
      repo.applyShopifyHostedSubscription(store, LITE_UPDATE),
    ).resolves.toBe(true);

    const saved = await repo.findById(store.id);
    expect(saved).toMatchObject({
      billingPlanId: 'lite',
      billingStatus: 'active',
      shopifyHostedBilling: true,
      shopifyHostedCheckoutPending: false,
      shopifyHostedPlanHandle: 'lite',
      paidThroughAt: null,
      billingCanceledAt: null,
    });
    expect(new Date(saved!.billingActivatedAt!).toISOString()).toBe(
      LITE_UPDATE.cycleStartAt,
    );
  });

  it('keeps the period anchor when the same plan is observed again', async () => {
    const store = await insertStore();
    await repo.applyShopifyHostedSubscription(store, LITE_UPDATE);
    const first = (await repo.findById(store.id))!;

    await expect(
      repo.applyShopifyHostedSubscription(first, {
        ...LITE_UPDATE,
        observedAt: '2026-12-05T10:00:00.000Z',
        transition: 'preserve',
        pendingPlanHandle: 'starter',
        pendingAt: LITE_UPDATE.cycleEndAt,
      }),
    ).resolves.toBe(true);

    const second = (await repo.findById(store.id))!;
    expect(second.billingActivatedAt).toBe(first.billingActivatedAt);
    expect(second.shopifyHostedPendingPlanHandle).toBe('starter');
  });

  it('starts a new period on the same plan chosen during paid-through days', async () => {
    const store = await insertStore({
      billing_plan_id: 'business',
      billing_status: 'paid_through',
      billing_activated_at: '2026-09-13T22:28:12.348Z',
      paid_through_at: '2026-12-12T22:28:12.348Z',
    });

    await expect(
      repo.applyShopifyHostedSubscription(store, {
        ...LITE_UPDATE,
        planHandle: 'business',
        planId: 'business',
      }),
    ).resolves.toBe(true);

    const saved = (await repo.findById(store.id))!;
    expect(saved).toMatchObject({
      billingPlanId: 'business',
      billingStatus: 'active',
      paidThroughAt: null,
    });
    expect(new Date(saved.billingActivatedAt!).toISOString()).toBe(
      LITE_UPDATE.cycleStartAt,
    );
  });

  it('keeps the activation, and so a Pro allowance floor, when a legacy Pro subscriber moves to hosted pricing', async () => {
    const store = await insertStore({
      billing_plan_id: 'pro',
      billing_activated_at: '2026-11-01T00:00:00.000Z',
    });

    await expect(
      repo.applyShopifyHostedSubscription(store, {
        ...LITE_UPDATE,
        planHandle: 'pro',
        planId: 'pro',
      }),
    ).resolves.toBe(true);

    const saved = (await repo.findById(store.id))!;
    expect(saved.billingPlanId).toBe('pro');
    expect(new Date(saved.billingActivatedAt!).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
  });

  it('records the extra-message meter and clears it, never moving the activation', async () => {
    const store = await insertStore({
      billing_plan_id: 'pro',
      billing_activated_at: '2026-11-01T00:00:00.000Z',
    });
    const pro = { ...LITE_UPDATE, planHandle: 'pro', planId: 'pro' as const };

    await repo.applyShopifyHostedSubscription(store, {
      ...pro,
      usageMetered: true,
    });
    const metered = (await repo.findById(store.id))!;
    expect(metered.shopifyHostedUsageMetered).toBe(true);

    await repo.applyShopifyHostedSubscription(metered, {
      ...pro,
      observedAt: '2026-12-05T10:00:00.000Z',
      transition: 'preserve',
    });
    const untouched = (await repo.findById(store.id))!;
    expect(untouched.shopifyHostedUsageMetered).toBe(true);

    await repo.applyShopifyHostedSubscription(untouched, {
      ...pro,
      observedAt: '2026-12-06T10:00:00.000Z',
      transition: 'plan_change',
      usageMetered: false,
    });
    const cleared = (await repo.findById(store.id))!;
    expect(cleared.shopifyHostedUsageMetered).toBe(false);
    expect(new Date(cleared.billingActivatedAt!).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
  });

  it('refuses an observation older than the stored one or from a changed row', async () => {
    const store = await insertStore();
    await repo.applyShopifyHostedSubscription(store, LITE_UPDATE);
    const current = (await repo.findById(store.id))!;

    await expect(
      repo.applyShopifyHostedSubscription(current, {
        ...LITE_UPDATE,
        observedAt: '2026-12-04T09:59:00.000Z',
      }),
    ).resolves.toBe(false);

    // Stale snapshot: the row changed after it was read.
    await expect(
      repo.applyShopifyHostedSubscription(store, {
        ...LITE_UPDATE,
        observedAt: '2026-12-06T10:00:00.000Z',
      }),
    ).resolves.toBe(false);
  });

  it('refuses writes to an uninstalled store and to another organization', async () => {
    const store = await insertStore({ is_active: false });
    await expect(
      repo.applyShopifyHostedSubscription(store, LITE_UPDATE),
    ).resolves.toBe(false);
    const other = await insertStore();
    await expect(
      repo.beginShopifyHostedCheckout({ ...other, orgId: randomUUID() }),
    ).resolves.toBe(false);
  });

  it('marks a checkout pending and lists pending and hosted stores apart from Billing API ones', async () => {
    const pending = await insertStore();
    const legacy = await insertStore({
      billing_plan_id: 'basic',
      shopify_subscription_id: 'gid://shopify/AppSubscription/1',
    });
    const hosted = await insertStore({
      billing_plan_id: 'basic',
      shopify_subscription_id: 'gid://shopify/AppSubscription/2',
      shopify_hosted_billing: true,
    });

    await expect(repo.beginShopifyHostedCheckout(pending)).resolves.toBe(true);

    const hostedIds = (await repo.findActiveShopifyHostedSweepCandidates()).map(
      (row) => row.id,
    );
    expect(hostedIds).toEqual(expect.arrayContaining([pending.id, hosted.id]));
    expect(hostedIds).not.toContain(legacy.id);
    const legacyIds = (await repo.findActiveShopifySubscriptions()).map(
      (row) => row.id,
    );
    expect(legacyIds).toContain(legacy.id);
    expect(legacyIds).not.toContain(hosted.id);
  });

  it('ends a pending checkout once, and only for an unchanged billing row', async () => {
    const store = await insertStore();
    await expect(repo.beginShopifyHostedCheckout(store)).resolves.toBe(true);
    await expect(repo.endShopifyHostedCheckout(store)).resolves.toBe(true);
    await expect(repo.endShopifyHostedCheckout(store)).resolves.toBe(false);
    const ids = (await repo.findActiveShopifyHostedSweepCandidates()).map(
      (row) => row.id,
    );
    expect(ids).not.toContain(store.id);

    const moved = await insertStore();
    await repo.beginShopifyHostedCheckout(moved);
    await expect(
      repo.endShopifyHostedCheckout({
        ...moved,
        billingPlanId: 'basic',
      }),
    ).resolves.toBe(false);
    await expect(
      repo.endShopifyHostedCheckout({ ...moved, orgId: randomUUID() }),
    ).resolves.toBe(false);
  });

  it('stores the shop GID once and refuses a different one', async () => {
    const store = await insertStore({ shopify_shop_gid: null });
    await expect(repo.recordShopifyShopGid(store, SHOP_GID)).resolves.toBe(
      true,
    );
    await expect(repo.recordShopifyShopGid(store, SHOP_GID)).resolves.toBe(
      true,
    );
    await expect(
      repo.recordShopifyShopGid(store, 'gid://shopify/Shop/999'),
    ).resolves.toBe(false);
  });

  it('applies a Billing API callback only while the store is not hosted', async () => {
    const legacy = await insertStore({ billing_plan_id: 'basic' });
    const saved = await repo.updateLegacyShopifyBilling(legacy, {
      billingPlanId: 'pro',
      pendingBillingPlanId: null,
    });
    expect(saved).toMatchObject({ id: legacy.id, billingPlanId: 'pro' });

    const hosted = await insertStore({ shopify_hosted_billing: true });
    await expect(
      repo.updateLegacyShopifyBilling(hosted, { billingPlanId: 'pro' }),
    ).resolves.toBeUndefined();
  });

  it('ends a paid subscription replaced by a free one, only for the row as read', async () => {
    const store = await insertStore({
      billing_plan_id: 'basic',
      shopify_subscription_id: 'gid://shopify/AppSubscription/1',
      shopify_hosted_checkout_pending: true,
    });
    const paidThroughAt = '2027-01-01T00:00:00.000Z';
    const end = (row: typeof store) =>
      repo.endShopifySubscriptionForFreePlan(
        row,
        'gid://shopify/AppSubscription/1',
        paidThroughAt,
      );

    await expect(end({ ...store, orgId: randomUUID() })).resolves.toBe(false);
    await expect(
      end({ ...store, billingStatusUpdatedAt: '2026-09-01T00:00:00.000Z' }),
    ).resolves.toBe(false);
    await expect(end(store)).resolves.toBe(true);
    await expect(end(store)).resolves.toBe(false);

    const saved = await repo.findById(store.id);
    expect(saved).toMatchObject({
      billingPlanId: 'basic',
      billingStatus: 'paid_through',
      shopifySubscriptionId: null,
      shopifyHostedCheckoutPending: false,
    });
    expect(Date.parse(saved?.paidThroughAt ?? '')).toBe(
      Date.parse(paidThroughAt),
    );
    expect(Date.parse(saved?.billingActivatedAt ?? '')).toBe(
      Date.parse(store.billingActivatedAt ?? ''),
    );
  });
});
