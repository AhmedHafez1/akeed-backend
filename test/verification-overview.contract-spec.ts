import {
  createRequestContext,
  runRequestContext,
  rememberAuthIntegration,
  recordQuery,
} from '../src/shared/request-context/request-context';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { dirname } from 'node:path';
import { resolve } from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { eq, SQL, sql } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/infrastructure/database/schema';
import * as schema from '../src/infrastructure/database';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { AdminQueryRepository } from '../src/modules/admin/admin-query.repository';
import { VerificationsService } from '../src/modules/verifications/verifications.service';
import { RENEWAL_CHECKOUT_METADATA_KEY } from '../src/shared/billing/subscription-renewal.policy';
import type { AuthenticatedUser } from '../src/modules/auth/guards/dual-auth.guard';

/**
 * The embedded dashboard's SQL over PostgreSQL: the one needs-action rule, the
 * tab counts, search, the value sum, the overview composition, manual
 * confirmation, and that none of it crosses from one shop to another.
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

const namespace = `overview_${randomUUID().replaceAll('-', '')}`;
const client = postgres(isolatedDatabaseUrl(), {
  max: 4,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
let capturedStatements: { query: string; params: unknown[] }[] | null = null;
const db = drizzle(client, {
  schema,
  logger: {
    logQuery(query, params) {
      capturedStatements?.push({ query, params });
    },
  },
});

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
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const orgA = randomUUID();
const orgB = randomUUID();
const orgEmpty = randomUUID();
const integrationA = randomUUID();
const integrationB = randomUUID();
const integrationEmpty = randomUUID();

/** Verification ids by scenario, org A unless named otherwise. */
const ids = {
  deliveryFailed: randomUUID(),
  planFailed: randomUUID(),
  afterFollowUp: randomUUID(),
  readLongAgo: randomUUID(),
  readRecently: randomUUID(),
  noReply: randomUUID(),
  confirmed: randomUUID(),
  confirmedManually: randomUUID(),
  canceled: randomUUID(),
  testOrder: randomUUID(),
  outsidePeriod: randomUUID(),
  pending: randomUUID(),
  otherShop: randomUUID(),
};

interface Seed {
  id: string;
  orgId: string;
  integrationId: string;
  orderNumber: string;
  phone: string;
  total: string;
  isTest?: boolean;
  currency?: string;
  createdAt?: string;
  verification: Partial<typeof tables.verifications.$inferInsert>;
}

async function seed(row: Seed) {
  const orderId = randomUUID();
  await db.insert(tables.orders).values({
    id: orderId,
    orgId: row.orgId,
    integrationId: row.integrationId,
    externalOrderId: row.isTest ? `akeed-test-${orderId}` : `ext-${orderId}`,
    orderNumber: row.orderNumber,
    customerPhone: row.phone,
    customerName: 'Customer',
    totalPrice: row.total,
    currency: row.currency ?? 'USD',
    isTest: row.isTest ?? false,
    createdAt: row.createdAt ?? ago(DAY),
  });
  await db.insert(tables.verifications).values({
    id: row.id,
    orgId: row.orgId,
    orderId,
    createdAt: row.createdAt ?? ago(DAY),
    ...row.verification,
  });
}

const sentAt = ago(DAY - HOUR);

let repository: VerificationsRepository;
let service: VerificationsService;
const hasAvailableSlot = jest.fn();
const finalizeVerification = jest.fn().mockResolvedValue(undefined);

beforeAll(async () => {
  await client`CREATE SCHEMA ${client(namespace)}`;
  await client.unsafe(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  for (const candidate of Object.values(tables)) {
    if (
      typeof candidate === 'function' &&
      'enumName' in candidate &&
      'enumValues' in candidate
    ) {
      const values = candidate.enumValues as string[];
      await client.unsafe(
        `CREATE TYPE "${String(candidate.enumName)}" AS ENUM (${values.map((item) => `'${item}'`).join(', ')})`,
      );
    }
  }
  for (const table of [
    tables.organizations,
    tables.integrations,
    tables.orders,
    tables.deletedStoreOrderTotals,
    tables.verifications,
    tables.verificationMessageDispatches,
    tables.creditReservations,
    tables.verificationAutoCancellations,
    // Read by the Needs action rule (migration 0092).
    tables.verificationChangeRequests,
    tables.webhookEvents,
    tables.orderImportBatches,
    tables.orderImportRows,
    tables.customerMessages,
    tables.customerMessageReplies,
    tables.verificationDeposits,
    tables.verificationDepositReceipts,
    tables.metaWebhookEvents,
    tables.whatsappConnections,
    // Joined by the export for the Shipping columns.
    tables.verificationShippingNotifications,
    // Customer redact removes the erased orders' history.
    tables.customerOrderOutcomes,
  ])
    await scaffold(table);
  await client.unsafe(
    `ALTER TABLE "verifications" DROP COLUMN "confirmation_source"`,
  );
  await migrate('0043_verification_confirmation_source.sql');
  // The store's own refused-order cost, applied over the scaffold.
  await migrate('0130_refused_order_cost.sql');

  for (const [orgId, integrationId, slug] of [
    [orgA, integrationA, 'shop-a'],
    [orgB, integrationB, 'shop-b'],
    [orgEmpty, integrationEmpty, 'shop-empty'],
  ]) {
    await db
      .insert(tables.organizations)
      .values({ id: orgId, name: slug, slug });
    await db.insert(tables.integrations).values({
      id: integrationId,
      orgId,
      platformType: 'shopify',
      platformStoreUrl: `${slug}.myshopify.com`,
      isActive: true,
      timezone: 'UTC',
      escalationDelayMinutes: 360,
    });
  }

  const a = { orgId: orgA, integrationId: integrationA };
  await seed({
    ...a,
    id: ids.deliveryFailed,
    orderNumber: '1127',
    phone: '+201000000001',
    total: '1025.00',
    verification: {
      status: 'failed',
      lastSentAt: sentAt,
      metadata: {
        reason: 'provider_delivery_failed',
        providerErrorCode: 131026,
      },
    },
  });
  await seed({
    ...a,
    id: ids.planFailed,
    orderNumber: '1126',
    phone: '+201000000002',
    total: '5000.00',
    verification: {
      status: 'failed',
      metadata: { reason: 'plan_limit_reached' },
    },
  });
  await seed({
    ...a,
    id: ids.afterFollowUp,
    orderNumber: '1138',
    phone: '+201007611456',
    total: '2629.95',
    verification: {
      status: 'no_reply',
      lastSentAt: sentAt,
      deliveredAt: sentAt,
      readAt: ago(2 * HOUR),
      followUpSentAt: ago(3 * HOUR),
      followUpAttempts: 1,
      noReplyAt: ago(HOUR),
    },
  });
  await seed({
    ...a,
    id: ids.readLongAgo,
    orderNumber: '1129',
    phone: '+201000000004',
    total: '49.95',
    verification: {
      status: 'no_reply',
      lastSentAt: sentAt,
      deliveredAt: sentAt,
      readAt: ago(14 * HOUR),
      noReplyAt: ago(HOUR),
    },
  });
  await seed({
    ...a,
    id: ids.readRecently,
    orderNumber: '1130',
    phone: '+201000000005',
    total: '9999.00',
    verification: {
      status: 'read',
      lastSentAt: sentAt,
      deliveredAt: sentAt,
      readAt: ago(HOUR),
      followUpSentAt: ago(2 * HOUR),
      followUpAttempts: 1,
    },
  });
  await seed({
    ...a,
    id: ids.noReply,
    orderNumber: '1131',
    phone: '+201000000006',
    total: '10.00',
    verification: {
      status: 'no_reply',
      lastSentAt: sentAt,
      noReplyAt: ago(HOUR),
    },
  });
  await seed({
    ...a,
    id: ids.confirmed,
    orderNumber: '1132',
    phone: '+201000000007',
    total: '100.00',
    verification: {
      status: 'confirmed',
      lastSentAt: sentAt,
      deliveredAt: sentAt,
      readAt: sentAt,
      confirmedAt: ago(HOUR),
      confirmationSource: 'customer',
    },
  });
  await seed({
    ...a,
    id: ids.confirmedManually,
    orderNumber: '1133',
    phone: '+201000000008',
    total: '50.00',
    verification: {
      status: 'confirmed',
      lastSentAt: sentAt,
      confirmedAt: ago(HOUR),
      confirmationSource: 'merchant_manual',
    },
  });
  await seed({
    ...a,
    id: ids.canceled,
    orderNumber: '1134',
    phone: '+201000000009',
    total: '30.00',
    verification: {
      status: 'canceled',
      lastSentAt: sentAt,
      canceledAt: ago(HOUR),
      cancellationSource: 'customer',
    },
  });
  await seed({
    ...a,
    id: ids.testOrder,
    orderNumber: '1135',
    phone: '+201000000010',
    total: '70.00',
    isTest: true,
    verification: { status: 'no_reply', lastSentAt: sentAt },
  });
  await seed({
    ...a,
    id: ids.outsidePeriod,
    orderNumber: '1001',
    phone: '+201000000011',
    total: '80.00',
    createdAt: ago(40 * DAY),
    verification: { status: 'no_reply', lastSentAt: ago(40 * DAY) },
  });
  await seed({
    ...a,
    id: ids.pending,
    orderNumber: '1136',
    phone: '+201000000012',
    total: '20.00',
    verification: { status: 'pending' },
  });
  // Same order number and phone as a shop-A order, in another shop.
  await seed({
    orgId: orgB,
    integrationId: integrationB,
    id: ids.otherShop,
    orderNumber: '1138',
    phone: '+201007611456',
    total: '777.00',
    verification: { status: 'no_reply', lastSentAt: sentAt },
  });

  repository = new VerificationsRepository(db);
  service = new VerificationsService(
    repository,
    {
      beginReads: jest.fn(),
      evaluateAccess: (source: { billingStatus: string | null }) => ({
        reason: source.billingStatus === 'active' ? null : 'billing_not_active',
      }),
      hasAvailableSlot,
      readEntitlement: jest.fn().mockResolvedValue({
        consumedCount: 27,
        includedLimit: 60,
        planId: 'pro',
        periodEnd: '2026-11-01T00:00:00.000Z',
        pools: {
          akeed: { used: 27, limit: 60, remaining: 33 },
          ownNumber: { used: 4, limit: 200, remaining: 196 },
        },
      }),
      accountingModeFor: () => 'periodic_plan',
    } as never,
    new IntegrationsRepository(db as never, { get: () => undefined } as never),
    new OrdersRepository(db),
    { supports: () => true } as never,
    { finalizeVerification } as never,
  );
});

afterAll(async () => {
  await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
  await client.end();
});

const period = () => ({ startAt: ago(30 * DAY), endAt: ago(-DAY) });
const owner = (orgId: string): AuthenticatedUser => ({
  userId: randomUUID(),
  orgId,
  role: 'owner',
  source: 'shopify',
});

describe('public processed orders', () => {
  it('counts each real order across tenants and outcomes, including orders without verifications', async () => {
    const ordersRepo = new OrdersRepository(db);
    // The baseline has 12 real rows spanning confirmed, canceled, failed,
    // pending, read and no-reply verifications, and one synthetic test row.
    const baseline = await ordersRepo.countProductionOrders();
    expect(baseline).toBe(12);

    const order = {
      orgId: orgA,
      integrationId: integrationA,
      externalOrderId: 'public-stats-order',
      customerPhone: '+201007611456',
    };
    const created = await Promise.all([
      ordersRepo.createIfAbsent(order),
      ordersRepo.createIfAbsent(order),
    ]);
    expect(created[0].id).toBe(created[1].id);

    const flagged = await ordersRepo.create({
      ...order,
      externalOrderId: 'public-stats-flag-only',
      isTest: true,
    });
    const prefixed = await ordersRepo.create({
      ...order,
      externalOrderId: 'akeed-test-public-stats-prefix-only',
    });
    try {
      expect(await ordersRepo.countProductionOrders()).toBe(baseline + 1);
    } finally {
      await db.execute(
        sql`DELETE FROM ${tables.orders} WHERE id IN (${created[0].id}, ${flagged.id}, ${prefixed.id})`,
      );
    }
  });
});

describe('Shopify renewal checkout persistence', () => {
  it('keeps the first cancellation, discards lapsed intent, and rejects an old ID after replacement', async () => {
    const repo = new IntegrationsRepository(
      db as never,
      { get: () => undefined } as never,
    );
    const integration = { id: integrationEmpty, orgId: orgEmpty };
    const oldId = 'gid://shopify/AppSubscription/OLD';
    const newId = 'gid://shopify/AppSubscription/NEW';
    const statusAt = ago(180_000);
    const initiatedAt = ago(90_000);
    const canceledAt = ago(45_000);
    const duplicateAt = ago(15_000);
    const updates = (billingStatus: string, at: string) => ({
      billingStatus,
      billingStatusUpdatedAt: at,
      billingCanceledAt: at,
    });
    const renewal = {
      previousSubscriptionId: oldId,
      replacementSubscriptionId: newId,
      planId: 'pro' as const,
      initiatedAt,
    };
    const beginCheckout = () =>
      repo.beginShopifyBillingCheckout({
        integrationId: integration.id,
        orgId: integration.orgId,
        planId: renewal.planId,
        initiatedAt,
        observedStatusAt: statusAt,
        renewal,
      });
    const activateOld =
      () => client`UPDATE integrations SET billing_plan_id = 'pro',
      shopify_subscription_id = ${oldId}, billing_status = 'active', billing_canceled_at = NULL,
      billing_status_updated_at = ${statusAt}, metadata = '{"other":"kept"}' WHERE id = ${integration.id}`;
    try {
      await activateOld();
      await beginCheckout();
      await expect(
        repo.updateCurrentShopifySubscriptionStatus(
          integration,
          oldId,
          updates('cancelled', canceledAt),
        ),
      ).resolves.toBe(true);
      await expect(
        repo.updateCurrentShopifySubscriptionStatus(
          integration,
          oldId,
          updates('cancelled', duplicateAt),
        ),
      ).resolves.toBe(true);
      const afterCancellation = await repo.findById(integration.id);
      expect(Date.parse(afterCancellation?.billingCanceledAt ?? '')).toBe(
        Date.parse(canceledAt),
      );
      expect(afterCancellation?.metadata).toEqual({
        other: 'kept',
        [RENEWAL_CHECKOUT_METADATA_KEY]: renewal,
      });

      await activateOld();
      await beginCheckout();
      await repo.updateCurrentShopifySubscriptionStatus(
        integration,
        oldId,
        updates('frozen', canceledAt),
      );
      await repo.updateCurrentShopifySubscriptionStatus(
        integration,
        oldId,
        updates('cancelled', duplicateAt),
      );
      expect((await repo.findById(integration.id))?.metadata).toEqual({
        other: 'kept',
      });

      await activateOld();
      await beginCheckout();
      await repo.updateById(integration.id, {
        billingStatus: 'active',
        shopifySubscriptionId: newId,
        pendingBillingPlanId: null,
      });
      await expect(
        repo.updateCurrentShopifySubscriptionStatus(
          integration,
          oldId,
          updates('cancelled', duplicateAt),
        ),
      ).resolves.toBe(false);
      expect(await repo.findById(integration.id)).toMatchObject({
        billingStatus: 'active',
        shopifySubscriptionId: newId,
        metadata: { other: 'kept' },
      });
    } finally {
      await client`UPDATE integrations SET billing_plan_id = NULL, pending_billing_plan_id = NULL,
        shopify_subscription_id = NULL, billing_status = NULL, billing_initiated_at = NULL,
        billing_canceled_at = NULL, billing_status_updated_at = NULL, metadata = '{}' WHERE id = ${integration.id}`;
    }
  });
});

describe('activation confirmation history', () => {
  it('ignores tests and manual confirmations, finds the earliest customer reply, and isolates stores and tenants', async () => {
    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    const integrationId = randomUUID();
    const siblingIntegrationId = randomUUID();
    const otherIntegrationId = randomUUID();
    for (const id of [orgId, otherOrgId]) {
      await db
        .insert(tables.organizations)
        .values({ id, name: 'Activation', slug: id });
    }
    for (const [id, tenant] of [
      [integrationId, orgId],
      [siblingIntegrationId, orgId],
      [otherIntegrationId, otherOrgId],
    ]) {
      await db.insert(tables.integrations).values({
        id,
        orgId: tenant,
        platformType: 'shopify',
        platformStoreUrl: `${id}.myshopify.com`,
      });
    }
    const history = new OrdersRepository(db);
    const add = async (
      confirmedAt: string,
      overrides: Partial<Seed> = {},
      confirmationSource: 'customer' | 'merchant_manual' | null = 'customer',
    ) => {
      const id = randomUUID();
      await seed({
        id,
        orgId,
        integrationId,
        orderNumber: id,
        phone: '+201000000099',
        total: '10.00',
        verification: { status: 'confirmed', confirmedAt, confirmationSource },
        ...overrides,
      });
      return id;
    };
    await add('2026-11-01T08:00:00.000Z', {}, 'merchant_manual');
    await add('2026-11-02T08:00:00.000Z', { isTest: true });
    const legacyTestId = await add('2026-11-03T08:00:00.000Z', {
      isTest: true,
    });
    const [legacyTest] = await db
      .select({ orderId: tables.verifications.orderId })
      .from(tables.verifications)
      .where(sql`${tables.verifications.id} = ${legacyTestId}`);
    await client`UPDATE orders SET is_test=false WHERE id=${legacyTest.orderId}`;
    await add('2026-11-04T08:00:00.000Z', {
      integrationId: siblingIntegrationId,
    });
    await add('2026-11-05T08:00:00.000Z', {
      orgId: otherOrgId,
      integrationId: otherIntegrationId,
    });
    await expect(
      history.findFirstCustomerConfirmationAt(orgId, integrationId),
    ).resolves.toBeNull();
    await add('2026-11-12T08:00:00.000Z');
    // Older customer replies predate confirmation_source and legitimately have null provenance.
    await add('2026-11-10T08:00:00.000Z', {}, null);
    const first = await history.findFirstCustomerConfirmationAt(
      orgId,
      integrationId,
    );
    expect(new Date(first!).toISOString()).toBe('2026-11-10T08:00:00.000Z');
    await expect(
      history.findFirstCustomerConfirmationAt(otherOrgId, integrationId),
    ).resolves.toBeNull();
    await expect(
      history.findFirstCustomerConfirmationAt(orgId, otherIntegrationId),
    ).resolves.toBeNull();
  });
});

describe('0043 migration', () => {
  it('is re-runnable and rejects an unknown confirmation source', async () => {
    await migrate('0043_verification_confirmation_source.sql');
    await expect(
      client.unsafe(
        `UPDATE "verifications" SET "confirmation_source" = 'bogus' WHERE id = '${ids.pending}'`,
      ),
    ).rejects.toThrow(/verifications_confirmation_source_check/);
  });
});

describe('needs-action rule', () => {
  it('assigns each case its reason and leaves the rest out', async () => {
    const rows = await repository.findNeedsActionTop(orgA, period(), 50);
    expect(rows.map((row) => [row.id, row.actionReason])).toEqual([
      [ids.planFailed, 'send_failed'],
      [ids.afterFollowUp, 'no_reply_after_follow_up'],
      [ids.deliveryFailed, 'delivery_failed'],
      [ids.readLongAgo, 'read_no_reply'],
      [ids.noReply, 'no_reply'],
    ]);
  });

  it('caps the dashboard card and orders it by value', async () => {
    const rows = await repository.findNeedsActionTop(orgA, period(), 2);
    expect(rows.map((row) => row.order.totalPrice)).toEqual([
      '5000.00',
      '2629.95',
    ]);
  });

  it('waits for the no-reply escalation even after the reminder went out', async () => {
    const rows = await repository.findNeedsActionTop(orgA, period(), 50);
    expect(rows.map((row) => row.id)).not.toContain(ids.readRecently);
  });
});

describe('tab counts and list filters', () => {
  it('counts every tab over the same rows the list shows', async () => {
    const counts = await repository.countByTab(orgA, period());
    expect(counts).toEqual({
      all: 11,
      needs_action: 5,
      confirmed: 2,
      canceled: 1,
      failed: 2,
      no_whatsapp: 0,
      change_requested: 0,
    });

    for (const tab of [
      'needs_action',
      'confirmed',
      'canceled',
      'failed',
    ] as const) {
      const total = await repository.countByOrg(
        orgA,
        undefined,
        period(),
        undefined,
        {
          tab,
          withActionReason: true,
        },
      );
      expect(total).toBe(counts[tab]);
    }
  });

  it('searches by order number prefix and by phone digits, within the shop', async () => {
    const byNumber = await repository.findByOrg(orgA, undefined, period(), {
      searchDigits: '1138',
      withActionReason: true,
    });
    expect(byNumber.map((row) => row.id)).toEqual([ids.afterFollowUp]);
    expect(byNumber[0].actionReason).toBe('no_reply_after_follow_up');
    expect(byNumber[0].confirmationCycle).toBe(1);

    const byPhone = await repository.findByOrg(orgA, undefined, period(), {
      searchDigits: '1007611456',
    });
    expect(byPhone.map((row) => row.id)).toEqual([ids.afterFollowUp]);

    const wildcard = await repository.findByOrg(orgA, undefined, period(), {
      searchDigits: '99999999',
    });
    expect(wildcard).toEqual([]);
  });
});

describe('overview aggregate', () => {
  it('counts real orders in the period, with send-restricted numerators', async () => {
    const counts = await repository.getOverviewCounts(orgA, period());
    expect(counts).toEqual({
      sent: 8,
      delivered: 4,
      read: 4,
      confirmed: 2,
      confirmationRateSent: 7,
      confirmationRateConfirmed: 2,
      customerConfirmedAfterSend: 1,
      manualConfirmed: 1,
      customerCanceled: 1,
      customerCanceledAfterSend: 1,
      needsAction: 5,
      savedOrders: 1,
    });
  });

  it('uses the same eligible orders for merchant stats and admin store totals', async () => {
    const stats = await service.getStatsByOrg(orgA, {
      date_range: 'last_30_days',
    });
    expect(stats.totals).toMatchObject({
      sent: 8,
      confirmed: 2,
      confirmation_rate: 28.6,
      reply_rate: 37.5,
    });
    const rows = await new AdminQueryRepository(db).findStoreVerificationTotals(
      integrationA,
    );
    expect(
      rows.find((row) => row.status === 'failed' && !row.is_test),
    ).toMatchObject({
      sent: 1,
      confirmation_rate_sent: 0,
      confirmation_rate_confirmed: 0,
    });
  });

  it('sums confirmed value per currency in SQL', async () => {
    await expect(
      repository.getConfirmedValueByCurrency(orgA, period()),
    ).resolves.toEqual([{ currency: 'USD', amount: '150.00' }]);
  });

  it('sums the value of customer-canceled orders like the count', async () => {
    await expect(
      repository.getCanceledValueByCurrency(orgA, period()),
    ).resolves.toEqual([{ currency: 'USD', amount: '30.00' }]);
  });

  it.each([
    ['active', 'pro'],
    ['cancelled', null],
    ['frozen', null],
  ] as const)(
    'exposes renewal only for the current tenant subscription (%s)',
    async (billingStatus, expectedPlanId) => {
      const held = randomUUID();
      await seed({
        orgId: orgEmpty,
        integrationId: integrationEmpty,
        id: held,
        orderNumber: '9101',
        phone: '+201000000098',
        total: '50.00',
        createdAt: ago(HOUR),
        verification: {
          status: 'blocked',
          metadata: { reason: 'plan_limit_reached' },
        },
      });
      try {
        await client`UPDATE integrations SET billing_status = ${billingStatus},
          onboarding_status = 'completed' WHERE id = ${integrationEmpty}`;
        hasAvailableSlot.mockResolvedValueOnce({
          available: true,
          reason: null,
        });
        const sending = await service.getOverview(orgEmpty, {
          date_range: 'last_30_days',
        });
        expect(sending.capacity).toMatchObject({
          held_orders_state: billingStatus === 'active' ? 'sending' : 'waiting',
          renew_plan_id: null,
        });
        hasAvailableSlot.mockReset().mockResolvedValue({
          available: false,
          reason: 'plan_limit_reached',
        });
        const overview = await service.getOverview(orgEmpty, {
          date_range: 'last_30_days',
        });
        expect(overview.capacity?.held_orders_state).toBe(
          billingStatus === 'active' ? 'out_of_capacity' : 'waiting',
        );
        expect(overview.capacity?.renew_plan_id).toBe(expectedPlanId);
        const other = await service.getOverview(orgB, {
          date_range: 'last_30_days',
        });
        expect(other.capacity?.renew_plan_id).toBeNull();
      } finally {
        hasAvailableSlot.mockReset();
        const [deleted] = await client<
          { order_id: string }[]
        >`DELETE FROM verifications WHERE id = ${held} RETURNING order_id`;
        await client`DELETE FROM orders WHERE id = ${deleted.order_id}`;
        await client`UPDATE integrations SET billing_status = NULL,
          onboarding_status = 'pending' WHERE id = ${integrationEmpty}`;
      }
    },
  );

  it('composes the dashboard for one shop', async () => {
    const overview = await service.getOverview(orgA, {
      date_range: 'last_30_days',
    });
    expect(overview.kpis).toEqual({
      confirmed: { count: 2, value: [{ currency: 'USD', amount: '150.00' }] },
      canceled_before_shipping: {
        count: 1,
        value: [{ currency: 'USD', amount: '30.00' }],
      },
      confirmation_rate: { rate: 28.6, confirmed: 2, sent: 7 },
    });
    expect(overview.usage).toEqual({
      used: 27,
      limit: 60,
      percent: 45,
      state: 'ok',
      // Each pool exactly as persisted; the headline stays the Akeed pool.
      pools: {
        akeed: { used: 27, limit: 60, remaining: 33 },
        ownNumber: { used: 4, limit: 200, remaining: 196 },
      },
    });
    expect(overview.capacity).toEqual({
      blocked_count: 0,
      held_orders_state: null,
      mode: 'plan',
      remaining: 33,
      action: 'upgrade',
      renew_plan_id: null,
      reset_at: '2026-11-01T00:00:00.000Z',
    });
    // USD has no default cost and the store set none.
    expect(overview.savings).toEqual({
      orders: 1,
      cost: null,
      amount: null,
      currency: 'USD',
    });
    // Two customer replies are too few to call a typical time.
    expect(overview.reply_time).toEqual({ median_seconds: null, replies: 2 });
    expect(overview.needs_action.count).toBe(5);
    expect(overview.needs_action.items).toHaveLength(3);
    expect(overview.needs_action.items[1].customer_history).toEqual({
      other_orders: 0,
      confirmed: 0,
      canceled: 0,
      no_reply: 0,
      other_stores: 0,
    });
    expect(overview.needs_action.items[0].reason).toMatchObject({
      type: 'send_failed',
      failure_code: null,
    });
    expect(overview.needs_action.items[1]).toMatchObject({
      verification_id: ids.afterFollowUp,
      order_number: '1138',
      platform: 'shopify',
      reason: { type: 'no_reply_after_follow_up' },
    });
    expect(Date.parse(overview.needs_action.items[1].reason.since ?? '')).toBe(
      Date.parse(sentAt),
    );
    expect(overview.needs_action.items[2].reason).toMatchObject({
      type: 'delivery_failed',
      failure_code: '131026',
    });
  });

  it('times only the customer’s own replies, from the first send', async () => {
    const timing = await repository.getReplyTiming(orgA, period());
    expect(timing.replies).toBe(2);
    expect(timing.medianSeconds).toBeGreaterThan(0);
    await expect(
      repository.getReplyTiming(orgEmpty, period()),
    ).resolves.toEqual({ medianSeconds: null, replies: 0 });
  });

  it('reports an empty shop as zeros with no rate', async () => {
    const overview = await service.getOverview(orgEmpty, {});
    expect(overview.kpis.confirmation_rate).toEqual({
      rate: null,
      confirmed: 0,
      sent: 0,
    });
    expect(overview.funnel.sent).toEqual({ count: 0, percent_of_sent: null });
    expect(overview.needs_action).toEqual({ count: 0, items: [] });
  });
});

describe('money saved', () => {
  const orgSaved = randomUUID();
  const integrationSaved = randomUUID();

  beforeAll(async () => {
    await db
      .insert(tables.organizations)
      .values({ id: orgSaved, name: 'shop-saved', slug: 'shop-saved' });
    await db.insert(tables.integrations).values({
      id: integrationSaved,
      orgId: orgSaved,
      platformType: 'shopify',
      platformStoreUrl: 'shop-saved.myshopify.com',
      isActive: true,
      timezone: 'UTC',
    });
    const store = { orgId: orgSaved, integrationId: integrationSaved };
    const canceled = (
      orderNumber: string,
      cancellationSource: string,
      extra: Partial<Seed> = {},
    ) =>
      seed({
        ...store,
        id: randomUUID(),
        orderNumber,
        phone: `+2010000005${orderNumber.slice(-2)}`,
        total: '400.00',
        currency: 'EGP',
        verification: {
          status: 'canceled',
          canceledAt: ago(HOUR),
          cancellationSource,
        },
        ...extra,
      });
    await canceled('5001', 'customer');
    await canceled('5002', 'automatic_no_reply');
    await canceled('5003', 'merchant_duplicate');
    await canceled('5004', 'automatic_deposit_overdue');
    // Canceled in the store itself: Akeed did not stop it.
    await canceled('5005', 'store');
    await canceled('5006', 'customer', { isTest: true });
    await canceled('5007', 'customer', { createdAt: ago(40 * DAY) });
    await seed({
      ...store,
      id: randomUUID(),
      orderNumber: '5008',
      phone: '+201000000508',
      total: '400.00',
      currency: 'EGP',
      verification: { status: 'confirmed', confirmedAt: ago(HOUR) },
    });
  });

  it('counts every order canceled through Akeed at the default cost', async () => {
    const overview = await service.getOverview(orgSaved, {
      date_range: 'last_30_days',
    });
    expect(overview.savings).toEqual({
      orders: 4,
      cost: { amount: 80, currency: 'EGP', source: 'default' },
      amount: 320,
      currency: 'EGP',
    });
    // The customer-canceled card keeps its own count.
    expect(overview.kpis.canceled_before_shipping.count).toBe(1);
  });

  it('uses the cost the merchant saved, for their store only', async () => {
    await expect(
      new IntegrationsRepository(
        db as never,
        { get: () => undefined } as never,
      ).setRefusedOrderCost(orgA, integrationSaved, {
        amount: 95.5,
        currency: 'EGP',
      }),
    ).resolves.toBeNull();
    await expect(
      new IntegrationsRepository(
        db as never,
        { get: () => undefined } as never,
      ).setRefusedOrderCost(orgSaved, integrationSaved, {
        amount: 95.5,
        currency: 'EGP',
      }),
    ).resolves.toEqual({ amount: '95.500', currency: 'EGP' });

    const overview = await service.getOverview(orgSaved, {
      date_range: 'last_30_days',
    });
    expect(overview.savings).toEqual({
      orders: 4,
      cost: { amount: 95.5, currency: 'EGP', source: 'merchant' },
      amount: 382,
      currency: 'EGP',
    });
  });

  it('rejects a cost without its currency', async () => {
    await expect(
      db
        .update(tables.integrations)
        .set({ refusedOrderCost: '10', refusedOrderCostCurrency: null })
        .where(eq(tables.integrations.id, integrationSaved)),
    ).rejects.toThrow();
  });
});

describe('customer track record', () => {
  it('groups real orders by phone within the shop', async () => {
    const rows = await repository.getCustomerHistoryByPhones(orgA, [
      '+201007611456',
      '+201000000007',
      '+201000000010',
    ]);
    const byPhone = new Map(rows.map((row) => [row.phone, row]));
    // The same phone has an order in another shop; it is not counted here.
    expect(byPhone.get('+201007611456')?.orders).toBe(1);
    expect(byPhone.get('+201000000007')).toEqual({
      phone: '+201000000007',
      orders: 1,
      confirmed: 1,
      canceled: 0,
      noReply: 0,
    });
    // A test order describes no customer.
    expect(byPhone.has('+201000000010')).toBe(false);
  });

  it('reads a single order as a customer with no other orders', async () => {
    const list = await service.listByOrg(orgA, { q: '1132' });
    expect(list.data.map((row) => row.customer_history)).toEqual([
      {
        other_orders: 0,
        confirmed: 0,
        canceled: 0,
        no_reply: 0,
        other_stores: 0,
      },
    ]);
  });
});

describe('confirmations export', () => {
  it('exports the tab on screen without test orders or other shops', async () => {
    const rows = await repository.findForExport(
      orgA,
      period(),
      { tab: 'confirmed' },
      10,
    );
    expect(rows.map((row) => row.orderNumber).sort()).toEqual(['1132', '1133']);

    const everything = await service.exportByOrg(orgA, {});
    expect(everything).toContain('1132');
    expect(everything).not.toContain('1135');
    expect(everything).not.toContain('777.00');

    const otherShop = await service.exportByOrg(orgB, {});
    expect(otherShop).toContain('777.00');
    expect(otherShop).not.toContain('1132');
  });

  it('adds the Shipped message and reply from the same shop only', async () => {
    await db.insert(tables.verificationShippingNotifications).values([
      {
        orgId: orgA,
        verificationId: ids.confirmed,
        stage: 'shipped',
        trigger: 'tag',
        status: 'read',
        customerReply: 'address',
        customerRepliedAt: ago(HOUR),
        needsActionResolvedAt: ago(HOUR / 2),
      },
      // A row carrying another shop's id is never joined.
      {
        orgId: orgB,
        verificationId: ids.confirmedManually,
        stage: 'shipped',
        trigger: 'tag',
        status: 'failed',
        reasonCode: 'send_failed',
      },
    ]);
    try {
      const rows = await repository.findForExport(
        orgA,
        period(),
        { tab: 'confirmed' },
        10,
      );
      const byOrder = new Map(rows.map((row) => [row.orderNumber, row]));
      expect(byOrder.get('1132')).toMatchObject({
        status: 'confirmed',
        shippingStatus: 'read',
        shippingReasonCode: null,
        shippingReply: 'address',
      });
      expect(byOrder.get('1132')?.shippingReplyResolvedAt).not.toBeNull();
      expect(byOrder.get('1133')).toMatchObject({
        shippingStatus: null,
        shippingReply: null,
      });

      const csv = await service.exportByOrg(orgA, { tab: 'confirmed' });
      expect(csv).toContain(',confirmed,read,address (done),');
      expect(csv).not.toContain('send_failed');
    } finally {
      await db.delete(tables.verificationShippingNotifications);
    }
  });
});

describe('shop isolation', () => {
  it('never shows another shop its rows, counts or search hits', async () => {
    const overview = await service.getOverview(orgB, {});
    expect(
      overview.needs_action.items.map((item) => item.verification_id),
    ).toEqual([ids.otherShop]);

    const list = await service.listByOrg(orgB, { q: '1138' });
    expect(list.data.map((row) => row.id)).toEqual([ids.otherShop]);
    expect(list.page_context?.tab_counts).toEqual({
      all: 1,
      needs_action: 1,
      confirmed: 0,
      canceled: 0,
      failed: 0,
      no_whatsapp: 0,
      change_requested: 0,
    });
  });

  it('refuses to confirm another shop’s verification', async () => {
    await expect(
      service.confirmManually(owner(orgB), ids.noReply),
    ).rejects.toBeInstanceOf(NotFoundException);
    const untouched = await repository.findByIdForOrg(ids.noReply, orgA);
    expect(untouched?.status).toBe('no_reply');
  });
});

describe('manual confirmation', () => {
  it('confirms through the customer path and records it as manual', async () => {
    const user = owner(orgA);
    await expect(service.confirmManually(user, ids.noReply)).resolves.toEqual({
      success: true,
      verificationId: ids.noReply,
      status: 'confirmed',
    });
    const row = await repository.findByIdForOrg(ids.noReply, orgA);
    expect(row).toMatchObject({
      status: 'confirmed',
      confirmationSource: 'merchant_manual',
      metadata: { manualConfirmedBy: user.userId },
    });
    expect(row?.confirmedAt).toEqual(expect.any(String));
    expect(finalizeVerification).toHaveBeenCalledWith(ids.noReply, 'confirmed');

    await expect(service.confirmManually(user, ids.noReply)).resolves.toEqual({
      success: true,
      verificationId: ids.noReply,
      status: 'confirmed',
      alreadyConfirmed: true,
    });
  });

  it('does not confirm an order nothing was sent for', async () => {
    await expect(
      service.confirmManually(owner(orgA), ids.pending),
    ).rejects.toMatchObject({
      response: { code: 'VERIFICATION_NOT_CONFIRMABLE' },
    });
  });
});

describe('number not on WhatsApp', () => {
  const orgNoWa = randomUUID();
  const integrationNoWa = randomUUID();
  const noWhatsappId = randomUUID();

  beforeAll(async () => {
    await db
      .insert(tables.organizations)
      .values({ id: orgNoWa, name: 'shop-no-wa', slug: 'shop-no-wa' });
    await db.insert(tables.integrations).values({
      id: integrationNoWa,
      orgId: orgNoWa,
      platformType: 'shopify',
      platformStoreUrl: 'shop-no-wa.myshopify.com',
      isActive: true,
      timezone: 'UTC',
    });
    await seed({
      orgId: orgNoWa,
      integrationId: integrationNoWa,
      id: noWhatsappId,
      orderNumber: '1150',
      phone: '+201000000050',
      total: '75.00',
      verification: {
        status: 'no_whatsapp',
        lastSentAt: sentAt,
        noWhatsappAt: ago(HOUR),
        deliveryErrorCode: '131026',
        metadata: { providerErrorCode: '131026' },
      },
    });
  });

  it('gets its own tab and also needs action, in its own shop only', async () => {
    const counts = await repository.countByTab(orgNoWa, period());
    expect(counts).toMatchObject({ all: 1, needs_action: 1, no_whatsapp: 1 });
    const rows = await repository.findNeedsActionTop(orgNoWa, period(), 50);
    expect(rows.map((row) => [row.id, row.actionReason])).toEqual([
      [noWhatsappId, 'no_whatsapp'],
    ]);
    expect((await repository.countByTab(orgA, period())).no_whatsapp).toBe(0);
  });

  it('lists the row with its code and time, offering confirm and cancel but no retry', async () => {
    const list = await service.listByOrg(orgNoWa, { tab: 'no_whatsapp' });
    expect(list.data).toHaveLength(1);
    const [row] = list.data;
    expect(row).toMatchObject({
      status: 'no_whatsapp',
      action_reason: 'no_whatsapp',
      failure_code: '131026',
    });
    expect(row.no_whatsapp_at).not.toBeNull();
    const supported = Object.fromEntries(
      (row.capabilities ?? []).map((item) => [item.action, item.supported]),
    );
    expect(supported).toMatchObject({
      merchant_manual_confirmation: true,
      retry_verification: false,
    });
  });

  it('shows no eligible sends when all sends were undeliverable', async () => {
    const overview = await service.getOverview(orgNoWa, {});
    expect(overview.kpis.confirmation_rate).toEqual({
      rate: null,
      confirmed: 0,
      sent: 0,
    });
    expect(overview.funnel.sent.count).toBe(1);
    expect(
      (await service.getStatsByOrg(orgNoWa, {})).totals.confirmation_rate,
    ).toBe(0);
  });

  // Runs last: it cancels the row the tests above read.
  it('records why the merchant canceled it', async () => {
    const canceled = await repository.markMerchantNoReplyCanceled(
      noWhatsappId,
      orgNoWa,
      new Date().toISOString(),
    );
    expect(canceled).toMatchObject({
      status: 'canceled',
      cancellationSource: 'merchant_no_whatsapp',
    });
    expect(canceled?.merchantCanceledAt).not.toBeNull();
    const overview = await service.getOverview(orgNoWa, {});
    expect(overview.kpis.confirmation_rate.sent).toBe(0);
    await db
      .update(tables.verifications)
      .set({ deliveredAt: ago(HOUR) })
      .where(eq(tables.verifications.id, noWhatsappId));
    const withDeliveryEvidence = await service.getOverview(orgNoWa, {});
    expect(withDeliveryEvidence.kpis.confirmation_rate).toEqual({
      rate: 0,
      confirmed: 0,
      sent: 1,
    });
    // A no-reply row keeps its own source.
    const noReply = await repository.markMerchantNoReplyCanceled(
      ids.readLongAgo,
      orgA,
      new Date().toISOString(),
    );
    expect(noReply?.cancellationSource).toBe('merchant_no_reply');
  });
});

describe('list count reuse over PostgreSQL', () => {
  it.each([
    'all',
    'confirmed',
    'canceled',
    'failed',
    'no_whatsapp',
    'needs_action',
  ] as const)(
    'keeps the total equal to the repository aggregate for %s',
    async (tab) => {
      const count = jest.spyOn(repository, 'countByOrg');
      try {
        const counts = await repository.countByTab(orgA, period());
        const response = await service.listByOrg(orgA, { tab });
        const held =
          tab === 'all' ? await repository.countHeldByOrg(orgA, period()) : 0;
        expect(response.total_count).toBe(counts[tab] + held);
        expect(count).not.toHaveBeenCalled();
      } finally {
        count.mockRestore();
      }
    },
  );

  it('keeps continuation rows and tenant scope while skipping repeat context reads', async () => {
    const first = await service.listByOrg(orgA, {
      limit: 1,
      include_context: 'false',
    });
    expect(first.page_context).toBeDefined();
    expect(first.next_cursor).toBeTruthy();
    const request = { limit: 30, cursor: first.next_cursor! };
    try {
      capturedStatements = [];
      const legacy = await service.listByOrg(orgA, request);
      const originalQueries = capturedStatements.length;
      expect(legacy.data.length).toBeGreaterThan(0);
      capturedStatements = [];
      const lean = await service.listByOrg(orgA, {
        ...request,
        include_context: 'false',
      });
      expect(lean).toEqual({
        data: legacy.data,
        next_cursor: legacy.next_cursor,
      });
      expect(capturedStatements.length).toBeLessThan(originalQueries);
      expect(
        capturedStatements.map(({ query }) => query).join(' '),
      ).not.toMatch(/"access_token"|"webhook_secret"|"wa_message_id"/);
      const foreign = await service.listByOrg(orgB, {
        ...request,
        include_context: 'false',
      });
      const own = new Set(lean.data.map((row) => row.id));
      expect(foreign.data.some((row) => own.has(row.id))).toBe(false);
    } finally {
      capturedStatements = null;
    }
  });

  it('reuses only the authenticated source of this organization while it is current', async () => {
    const sources = new IntegrationsRepository(
      db as never,
      { get: () => undefined } as never,
    );
    const [source] = await sources.findByOrg(orgA);
    const readsFullSource = async (orgId: string) => {
      capturedStatements = [];
      await service.listByOrg(orgId, { limit: 1 });
      return capturedStatements.some(({ query }) =>
        query.includes('"access_token"'),
      );
    };
    try {
      await runRequestContext(createRequestContext(), async () => {
        rememberAuthIntegration(source);
        expect(await readsFullSource(orgA)).toBe(false);
        expect(await readsFullSource(orgB)).toBe(true);
        rememberAuthIntegration({
          ...source,
          updatedAt: '2001-01-01T00:00:00Z',
        });
        expect(await readsFullSource(orgA)).toBe(true);
        rememberAuthIntegration(source);
        recordQuery('update integrations', 1);
        expect(await readsFullSource(orgA)).toBe(true);
      });
    } finally {
      capturedStatements = null;
    }
  });

  it('refreshes just the first 30 after ten pages and reuses only matching details', async () => {
    const orgId = randomUUID();
    const integrationId = randomUUID();
    await db
      .insert(tables.organizations)
      .values({ id: orgId, name: 'Refresh', slug: orgId });
    await db.insert(tables.integrations).values({
      id: integrationId,
      orgId,
      platformType: 'shopify',
      platformStoreUrl: orgId + '.myshopify.com',
      isActive: true,
      timezone: 'UTC',
    });
    await client`
      WITH inserted AS (
        INSERT INTO orders (org_id, integration_id, external_order_id, order_number, customer_phone, created_at)
        SELECT ${orgId}, ${integrationId}, 'refresh-' || n, n::text, '+201' || lpad(n::text,9,'0'), date_trunc('second',now()) - n * interval '1 minute'
        FROM generate_series(1, 301) n RETURNING id,created_at
      )
      INSERT INTO verifications (org_id, order_id, status, created_at)
      SELECT ${orgId},id,'confirmed',created_at FROM inserted`;
    try {
      let cursor: string | undefined;
      capturedStatements = [];
      for (let page = 0; page < 10; page++) {
        const result = await service.listByOrg(orgId, { limit: 30, cursor });
        cursor = result.next_cursor!;
      }
      const oldQueries = capturedStatements.length;
      const initial = await service.listByOrg(orgId, {
        limit: 30,
        known_details: 'initial',
      });
      const ids = initial.data.map((row) => row.id);
      const versions = initial.data.map((row) => row.details_version).join(',');
      expect(versions.split(',')).toHaveLength(30);
      expect(initial.data[0].details_version).toMatch(/^[0-9a-f]{32}$/);
      await client`UPDATE orders SET shipping_address='changed' WHERE id=${initial.data[0].order_id}`;
      await client`UPDATE verifications SET status='canceled' WHERE id=${ids[1]}`;
      capturedStatements = [];
      const next = await service.listByOrg(orgId, {
        limit: 30,
        known_details: versions,
      });
      expect(capturedStatements.length).toBeLessThanOrEqual(oldQueries / 5);
      expect(next.data.map((row) => row.id)).toEqual(ids);
      expect(next.data[0]).toMatchObject({
        reuse_details: false,
        shipping_address: 'changed',
      });
      expect(next.data[1]).toMatchObject({
        reuse_details: true,
        status: 'canceled',
      });
      expect(next.data.filter((row) => row.reuse_details)).toHaveLength(29);
      const target = await service.progress(orgId, {
        kind: 'row',
        ids: [ids[1]],
      });
      expect(target.data).toHaveLength(1);
      expect(target.data[0]).toMatchObject({ id: ids[1], status: 'canceled' });
      expect(
        await service.progress(orgB, { kind: 'row', ids: [ids[1]] }),
      ).toEqual({ data: [] });
      await client`UPDATE verifications SET status='blocked' WHERE id=${ids[0]}`;
      expect(
        await repository.completedProgress(orgId, ids.slice(0, 2), 'capacity'),
      ).toEqual([ids[1]]);
      expect(
        await repository.completedProgress(orgB, ids.slice(0, 2), 'deposits'),
      ).toEqual([]);
      expect(
        await repository.completedProgress(orgId, [ids[1]], 'deposits'),
      ).toEqual([ids[1]]);
    } finally {
      capturedStatements = null;
    }
  });

  it('keeps an explicit status and search narrower than the tab counts', async () => {
    const count = jest.spyOn(repository, 'countByOrg');
    try {
      const response = await service.listByOrg(orgA, {
        status: 'confirmed',
        q: '1130',
      });
      expect(response.total_count).toBe(response.data.length);
      expect(count).toHaveBeenCalledTimes(1);
    } finally {
      count.mockRestore();
    }
  });

  it('scopes reused import totals and rows to both the batch and organization', async () => {
    const batch = randomUUID();
    const [order] = await client<
      { id: string }[]
    >`SELECT order_id AS id FROM verifications WHERE id = ${ids.planFailed}`;
    await db.insert(tables.orderImportBatches).values({
      id: batch,
      orgId: orgA,
      integrationId: integrationA,
      createdBy: randomUUID(),
      status: 'completed',
      fileName: 'synthetic.csv',
      fileSha256: '0'.repeat(64),
      fileSize: 10,
      fileFormat: 'csv',
      headers: [],
      rowCount: 1,
      expiresAt: ago(-DAY),
      shortCode: 'synthetic-batch',
    });
    await db.insert(tables.orderImportRows).values({
      batchId: batch,
      orgId: orgA,
      rowNumber: 1,
      orderId: order.id,
    });
    const matching = await service.listByOrg(orgA, { importBatchId: batch });
    expect(matching.total_count).toBe(1);
    expect(matching.data.map((row) => row.id)).toEqual([ids.planFailed]);
    const otherShop = await service.listByOrg(orgB, { importBatchId: batch });
    expect(otherShop).toMatchObject({ data: [], total_count: 0 });
    expect(otherShop.page_context?.tab_counts?.all).toBe(0);
  });
});

const sqlBenchmark = process.env.PERFORMANCE_AUDIT_SQL_OUTPUT ? it : it.skip;
sqlBenchmark(
  'benchmarks only disposable PostgreSQL with synthetic tenants',
  async () => {
    const tenants = Array.from({ length: 14 }, (_, index) => ({
      orgId: randomUUID(),
      integrationId: randomUUID(),
      slug: `perf-${index}`,
    }));
    await db.insert(tables.organizations).values(
      tenants.map((tenant) => ({
        id: tenant.orgId,
        name: tenant.slug,
        slug: tenant.slug,
      })),
    );
    await db.insert(tables.integrations).values(
      tenants.map((tenant) => ({
        id: tenant.integrationId,
        orgId: tenant.orgId,
        platformType: 'shopify',
        platformStoreUrl: `${tenant.slug}.myshopify.com`,
        isActive: true,
        timezone: 'UTC',
      })),
    );
    await client`
    WITH tenants AS (
      SELECT unnest(${tenants.map((tenant) => tenant.orgId)}::uuid[]) AS org_id,
             unnest(${tenants.map((tenant) => tenant.integrationId)}::uuid[]) AS integration_id
    ), inserted AS (
      INSERT INTO orders (org_id, integration_id, external_order_id, order_number, customer_phone, created_at)
      SELECT org_id, integration_id, 'perf-' || row_number, row_number::text,
             '+201' || lpad(row_number::text, 9, '0'), NOW() - row_number * INTERVAL '1 minute'
      FROM tenants CROSS JOIN generate_series(1, 500) row_number
      RETURNING id, org_id, created_at
    )
    INSERT INTO verifications (org_id, order_id, status, created_at, last_sent_at, confirmed_at)
    SELECT org_id, id, 'confirmed', created_at, created_at, created_at + INTERVAL '5 minutes'
    FROM inserted`;
    await client.unsafe(`
    CREATE INDEX IF NOT EXISTS idx_verifications_org_created_id ON verifications (org_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_verifications_org_created_status ON verifications (org_id, created_at, status);
    CREATE INDEX IF NOT EXISTS idx_orders_org_created_id ON orders (org_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders (customer_phone);
    ANALYZE orders; ANALYZE verifications; ANALYZE integrations; ANALYZE webhook_events;`);
    const baselinePath = process.env.PERFORMANCE_AUDIT_BASELINE_SOURCE;
    if (!baselinePath)
      throw new Error('PERFORMANCE_AUDIT_BASELINE_SOURCE is required.');
    const nativeRequire = createRequire(__filename);
    const { createSourceLoader } = nativeRequire(
      '../scripts/perf/load-audit-source.cjs',
    ) as {
      createSourceLoader: (
        source: string,
        entry: string,
      ) => () => { VerificationsService: typeof VerificationsService };
    };
    const BaselineService = createSourceLoader(
      readFileSync(baselinePath, 'utf8'),
      resolve(
        __dirname,
        '../src/modules/verifications/verifications.service.ts',
      ),
    )().VerificationsService;
    const buildService = (Service: typeof VerificationsService) =>
      new Service(
        repository,
        {
          beginReads: () => undefined as never,
          readEntitlement: () =>
            Promise.resolve({
              consumedCount: 27,
              includedLimit: 60,
              periodEnd: null,
            }),
        } as never,
        new IntegrationsRepository(
          db as never,
          { get: () => undefined } as never,
        ),
        {} as never,
        { supports: () => false } as never,
        {} as never,
      );
    const baseline = buildService(BaselineService);
    const optimized = buildService(VerificationsService);
    expect(await optimized.listByOrg(tenants[0].orgId, {})).toEqual(
      await baseline.listByOrg(tenants[0].orgId, {}),
    );
    const results: Record<string, unknown>[] = [];
    let planStatements: NonNullable<typeof capturedStatements> = [];
    for (const concurrency of [1, 4, 8]) {
      for (const [label, instance] of [
        ['before', baseline],
        ['after', optimized],
      ] as const) {
        const samples: number[] = [];
        let queryCount = 0;
        const histogram = monitorEventLoopDelay({ resolution: 1 });
        histogram.enable();
        const startMemory = process.memoryUsage();
        let peakHeap = startMemory.heapUsed;
        let peakRss = startMemory.rss;
        for (let batch = 0; batch < 25; batch++) {
          capturedStatements = [];
          const timings = await Promise.all(
            Array.from({ length: concurrency }, async (_, index) => {
              const started = performance.now();
              const response = await instance.listByOrg(
                tenants[index].orgId,
                {},
              );
              expect(response.total_count).toBe(500);
              return performance.now() - started;
            }),
          );
          if (batch === 4) histogram.reset();
          if (batch >= 5) {
            samples.push(...timings);
            queryCount += capturedStatements.length;
            const memory = process.memoryUsage();
            peakHeap = Math.max(peakHeap, memory.heapUsed);
            peakRss = Math.max(peakRss, memory.rss);
          }
          if (label === 'after') planStatements = capturedStatements;
        }
        histogram.disable();
        samples.sort((left, right) => left - right);
        results.push({
          label,
          concurrency,
          requests: samples.length,
          queriesPerRequest: queryCount / samples.length,
          p50Ms: samples[Math.ceil(samples.length * 0.5) - 1],
          p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
          eventLoopP95Ms: histogram.percentile(95) / 1e6,
          startHeapBytes: startMemory.heapUsed,
          peakObservedHeapBytes: peakHeap,
          peakObservedRssBytes: peakRss,
        });
      }
    }
    capturedStatements = null;
    const plans: { query: string; plan: unknown }[] = [];
    for (const statement of [
      ...new Map(
        planStatements.map((statement) => [statement.query, statement]),
      ).values(),
    ]) {
      const plan = await client.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.query}`,
        statement.params as never[],
      );
      plans.push({ query: statement.query, plan });
    }
    const output = process.env.PERFORMANCE_AUDIT_SQL_OUTPUT!;
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(
      output,
      JSON.stringify(
        {
          node: process.version,
          postgres: '17',
          tenants: 14,
          rowsPerTenant: 500,
          poolMax: 4,
          warmupBatches: 5,
          measuredBatches: 20,
          externalRequests: 0,
          results,
          plans,
        },
        null,
        2,
      ),
    );
  },
  120_000,
);

describe('stored order details on verification lists', () => {
  const lineItems = [
    {
      name: 'Synthetic cotton shirt',
      quantity: 2,
      unitPrice: '125.50',
      options: [{ name: 'Colour', value: 'Red' }, { value: 'XL' }],
    },
  ];

  it('reads the stored columns and keeps other shops out of the response', async () => {
    await client`UPDATE orders SET shipping_region = 'Synthetic Cairo', shipping_address = ${'12 Synthetic Street\nFloor 3'}, line_items = ${JSON.stringify(lineItems)}::jsonb, raw_payload = ${JSON.stringify({ private: 'synthetic payload must stay private' })}::jsonb WHERE id = (SELECT order_id FROM verifications WHERE id = ${ids.confirmed})`;
    await client`UPDATE orders SET shipping_region = 'Other shop region', shipping_address = 'Other shop address', line_items = ${JSON.stringify(lineItems)}::jsonb WHERE id = (SELECT order_id FROM verifications WHERE id = ${ids.otherShop})`;

    const result = await service.listByOrg(orgA, { q: '1132' });
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      id: ids.confirmed,
      line_items: [
        {
          name: 'Synthetic cotton shirt',
          quantity: 2,
          unit_price: '125.50',
          options: [{ name: 'Colour', value: 'Red' }, { value: 'XL' }],
        },
      ],
      shipping_region: 'Synthetic Cairo',
      shipping_address: '12 Synthetic Street\nFloor 3',
    });
    expect(JSON.stringify(result)).not.toContain(
      'synthetic payload must stay private',
    );
    expect(JSON.stringify(result)).not.toContain('Other shop');
    expect(result.data[0]).not.toHaveProperty('raw_payload');

    const foreignResult = await service.listByOrg(orgB, { q: '1132' });
    expect(foreignResult.data).toEqual([]);
    const ownResult = await service.listByOrg(orgB, { q: '1138' });
    expect(ownResult.data[0]).toMatchObject({
      shipping_region: 'Other shop region',
      shipping_address: 'Other shop address',
    });
  });

  it('returns null fields for stored orders without details', async () => {
    const result = await service.listByOrg(orgA, { q: '1136' });
    expect(result.data[0]).toMatchObject({
      line_items: null,
      shipping_region: null,
      shipping_address: null,
    });
  });

  it('returns null fields after the existing customer-redaction operation', async () => {
    const [order] = await client<
      { external_order_id: string }[]
    >`SELECT external_order_id FROM orders WHERE id = (SELECT order_id FROM verifications WHERE id = ${ids.confirmed})`;
    const result = await new OrdersRepository(db).redactShopifyCustomer(
      orgA,
      integrationA,
      {
        phones: [],
        externalOrderIds: [order.external_order_id],
      },
    );
    expect(result.orders).toBe(1);

    const list = await service.listByOrg(orgA, { q: '1132' });
    expect(list.data[0]).toMatchObject({
      line_items: null,
      shipping_region: null,
      shipping_address: null,
    });
    const foreignList = await service.listByOrg(orgB, { q: '1138' });
    expect(foreignList.data[0].shipping_address).toBe('Other shop address');
  });
});
