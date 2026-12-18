import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/infrastructure/database/schema';
import * as schema from '../src/infrastructure/database';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { DepositReceiptsRepository } from '../src/infrastructure/database/repositories/deposit-receipts.repository';
import { DepositWorkflowRepository } from '../src/infrastructure/database/repositories/deposit-workflow.repository';
import { VerificationDepositsRepository } from '../src/infrastructure/database/repositories/verification-deposits.repository';
import { DepositWorkflowService } from '../src/modules/deposits/deposit-workflow.service';
import type {
  DepositCommerceOperation,
  DepositCommerceResult,
  DepositOrderSnapshot,
} from '../src/shared/commerce/deposit-commerce-outcome';

/**
 * COD deposits over PostgreSQL, from the merchant's decision to the order
 * release: the default Shopify order edit, a waiver, a failed edit that falls
 * back to the merchant handoff, recovery of waiting orders after the global
 * switch is turned off, tenant isolation and receipt expiry. Shopify is a fake
 * that keeps one order's totals; no provider is called.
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

const namespace = `deposits_${randomUUID().replaceAll('-', '')}`;
const client = postgres(isolatedDatabaseUrl(), {
  max: 8,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema });
const deposits = new DepositWorkflowRepository(db as never);
const receipts = new DepositReceiptsRepository(db as never);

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

const orgA = randomUUID();
const orgB = randomUUID();
const integrationA = randomUUID();
const integrationB = randomUUID();
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const owner = (orgId = orgA) =>
  ({
    userId: 'synthetic-merchant',
    orgId,
    role: 'owner',
    source: 'shopify',
  }) as const;

/**
 * An order waiting for its deposit: an EGP 1,000 order asking EGP 200, with
 * the accepted deposit request that a customer's receipt would quote.
 */
async function waiting(
  options: {
    orgId?: string;
    integrationId?: string;
    totalMinor?: number;
    amountMinor?: number;
    rawPayload?: Record<string, unknown>;
    deposit?: Partial<typeof tables.verificationDeposits.$inferInsert>;
  } = {},
) {
  const orgId = options.orgId ?? orgA;
  const integrationId = options.integrationId ?? integrationA;
  const totalMinor = options.totalMinor ?? 100_000;
  const orderId = randomUUID();
  const verificationId = randomUUID();
  const dispatchId = randomUUID();
  await db.insert(tables.orders).values({
    id: orderId,
    orgId,
    integrationId,
    externalOrderId: `ext-${orderId}`,
    orderNumber: '1001',
    customerPhone: '+201000000001',
    customerName: 'Customer',
    totalPrice: (totalMinor / 100).toFixed(2),
    currency: 'EGP',
    rawPayload: options.rawPayload,
  });
  await db.insert(tables.verifications).values({
    id: verificationId,
    orgId,
    orderId,
    status: 'awaiting_deposit',
    lastSentAt: ago(2 * HOUR),
    deliveredAt: ago(2 * HOUR),
  });
  await db.insert(tables.verificationMessageDispatches).values({
    id: dispatchId,
    orgId,
    integrationId,
    verificationId,
    dispatchKey: `${verificationId}:deposit_request:1`,
    kind: 'deposit_request',
    state: 'accepted',
    providerMessageId: `wamid.${randomUUID()}`,
    acceptedAt: ago(HOUR),
    deliveredAt: ago(HOUR),
  });
  const [deposit] = await db
    .insert(tables.verificationDeposits)
    .values({
      orgId,
      integrationId,
      verificationId,
      orderId,
      confirmationCycle: 1,
      state: 'requested',
      amountMinor: options.amountMinor ?? 20_000,
      currency: 'EGP',
      orderTotalMinor: totalMinor,
      amountType: 'fixed',
      amountValue: (options.amountMinor ?? 20_000) / 100,
      overdueHours: 24,
      customerConfirmedAt: ago(HOUR),
      requestedAt: ago(HOUR),
      requestDispatchId: dispatchId,
      ...options.deposit,
    })
    .returning();
  return { orderId, verificationId, deposit };
}

async function settings(
  values: Partial<typeof tables.integrationDepositSettings.$inferInsert>,
  orgId = orgA,
  integrationId = integrationA,
) {
  await db
    .insert(tables.integrationDepositSettings)
    .values({
      orgId,
      integrationId,
      enabled: true,
      amountType: 'fixed',
      amountValue: 200,
      accountHolderName: 'Synthetic store',
      walletNumber: '201000000000',
      ...values,
    })
    .onConflictDoUpdate({
      target: tables.integrationDepositSettings.integrationId,
      set: { ...values },
    });
}

/**
 * One Shopify order. A committed edit applies Akeed's deposit discount, as the
 * default order edit does; `editRejected` makes Shopify refuse the edit.
 */
function fakeShopify(totalMinor: number, editRejected = false) {
  const operations: DepositCommerceOperation[] = [];
  const order: DepositOrderSnapshot = {
    revision: 'r1',
    currency: 'EGP',
    totalMinor,
    outstandingMinor: totalMinor,
    unpaid: true,
    paid: false,
    canceled: false,
    unshipped: true,
    hasDepositDiscount: false,
  };
  const dispatched: string[] = [];
  const outcomes = {
    depositOutcome: (
      _target: unknown,
      operation: DepositCommerceOperation,
    ): Promise<DepositCommerceResult> => {
      operations.push(operation);
      if (operation.kind === 'inspect')
        return Promise.resolve({ outcome: 'inspected', order: { ...order } });
      if (operation.kind === 'stage')
        return Promise.resolve(
          editRejected
            ? { outcome: 'rejected' }
            : {
                outcome: 'staged',
                attempt: {
                  sessionId: 'gid://shopify/CalculatedOrder/1',
                  discountMarker: operation.marker,
                  orderRevision: order.revision,
                },
              },
        );
      if (operation.kind === 'commit') {
        order.revision = 'r2';
        order.totalMinor = operation.balance.codToCollectMinor;
        order.outstandingMinor = operation.balance.codToCollectMinor;
        order.hasDepositDiscount = true;
      }
      return Promise.resolve({ outcome: 'applied' });
    },
    dispatch: (command: { action: string }) => {
      dispatched.push(command.action);
      return Promise.resolve({ status: 'applied' });
    },
  };
  return { operations, order, outcomes, dispatched };
}

function workflow(outcomes: unknown, enabled = true) {
  return new DepositWorkflowService(
    deposits,
    receipts,
    {} as never,
    outcomes as never,
    new ConfigService({ depositRequests: { enabled } }),
    {
      schedule: jest.fn(() => Promise.resolve()),
      kickSync: jest.fn(() => Promise.resolve()),
      kickReplies: jest.fn(() => Promise.resolve()),
    } as never,
  );
}

async function statusOf(verificationId: string) {
  const [row] = await client<
    { status: string }[]
  >`SELECT status FROM verifications WHERE id = ${verificationId}`;
  return row.status;
}

async function decide(
  service: DepositWorkflowService,
  verificationId: string,
  action:
    | 'received'
    | 'waive'
    | 'confirm_handoff'
    | 'reject'
    | 'cancel_overdue',
  orgId = orgA,
) {
  const current = await service.get(owner(orgId), verificationId);
  return service.decide(owner(orgId), verificationId, {
    action,
    expectedRevision: current.revision,
    idempotencyKey: randomUUID(),
  });
}

beforeAll(async () => {
  await client`CREATE SCHEMA ${client(namespace)}`;
  await client.unsafe(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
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
    tables.verifications,
    tables.verificationMessageDispatches,
    tables.commerceOutcomeSyncs,
    tables.verificationAutoCancellations,
    tables.verificationAutoCancellationEvents,
    tables.verificationShippingNotifications,
    tables.verificationServiceMessages,
    tables.customerMessages,
  ])
    await scaffold(table);
  // The migrations below add these columns themselves.
  await client.unsafe(`
    ALTER TABLE integrations DROP COLUMN change_requests_enabled;
    ALTER TABLE verifications DROP COLUMN confirmation_cycle;
    ALTER TABLE verification_message_dispatches DROP COLUMN confirmation_cycle;
  `);
  await db.insert(tables.organizations).values([
    { id: orgA, name: 'Store A', slug: `store-${orgA}` },
    { id: orgB, name: 'Store B', slug: `store-${orgB}` },
  ]);
  await client`
    INSERT INTO integrations (id, org_id, platform_type, platform_store_url, is_active, quiet_hours_enabled)
    VALUES (${integrationA}, ${orgA}, 'shopify', 'deposit-a.myshopify.com', true, false),
           (${integrationB}, ${orgB}, 'shopify', 'deposit-b.myshopify.com', true, false)`;
  await migrate('0092_change_requests.sql');
  await migrate('0094_change_request_reconfirmation.sql');
  await migrate('0095_change_request_notifications.sql');
  await migrate('0111_outbound_webhooks.sql');
  await migrate('0112_deposit_requests.sql');
  await migrate('0113_deposit_receipts_and_handoff.sql');
  await migrate('0118_deposit_reconciliation.sql');
});

afterAll(async () => {
  await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
  await client.end();
});

describe('COD deposits against PostgreSQL', () => {
  it('reads the Shopify financial status from the tenant-scoped order, including older orders without it', async () => {
    const repository = new VerificationDepositsRepository(db as never);
    const paid = await waiting({
      rawPayload: {
        financial_status: 'paid',
        payment_gateway_names: ['Cash on Delivery (COD)'],
      },
    });
    const older = await waiting();
    expect(
      await repository.loadConfirmFacts(paid.verificationId, orgA),
    ).toMatchObject({ orderPaid: true });
    expect(
      await repository.loadConfirmFacts(older.verificationId, orgA),
    ).toMatchObject({ orderPaid: false });
    expect(
      await repository.loadConfirmFacts(paid.verificationId, orgB),
    ).toBeNull();
  });

  describe('release to shipping', () => {
    it('edits an EGP 1,025 order with an EGP 80 deposit to EGP 945 once and verifies it', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting({
        totalMinor: 102_500,
        amountMinor: 8_000,
      });
      const shopify = fakeShopify(102_500);
      const service = workflow(shopify.outcomes);

      await decide(service, verificationId, 'received');
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      await service.sync(orgA, deposit.id);

      expect(shopify.operations.map((operation) => operation.kind)).toEqual(
        expect.arrayContaining(['stage', 'commit', 'publish', 'tags']),
      );
      expect(
        shopify.operations.find((operation) => operation.kind === 'publish'),
      ).toMatchObject({
        balance: {
          orderTotalMinor: 102_500,
          depositReceivedMinor: 8_000,
          codToCollectMinor: 94_500,
          currency: 'EGP',
        },
      });
      expect(shopify.order).toMatchObject({
        totalMinor: 94_500,
        outstandingMinor: 94_500,
      });
      expect(shopify.operations.at(-1)).toMatchObject({
        kind: 'tags',
        tag: 'deposit_received',
        verified: true,
      });
      expect(await service.get(owner(), verificationId)).toMatchObject({
        state: 'received',
        handoffState: 'ready',
        codToCollectMinor: 94_500,
        allowedActions: [],
      });
      expect(await statusOf(verificationId)).toBe('confirmed');

      await service.sync(orgA, deposit.id);
      expect(
        shopify.operations.filter(({ kind }) => kind === 'commit'),
      ).toHaveLength(1);
    });

    it('reconciles an accepted deposit on a paid Shopify order and resumes review if it becomes unpaid', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting({
        totalMinor: 102_500,
        amountMinor: 8_000,
      });
      const shopify = fakeShopify(102_500);
      Object.assign(shopify.order, {
        paid: true,
        unpaid: false,
        outstandingMinor: 0,
      });
      const service = workflow(shopify.outcomes);
      await decide(service, verificationId, 'received');
      await service.sync(orgA, deposit.id);
      await service.sync(orgA, deposit.id);

      expect(await service.get(owner(), verificationId)).toMatchObject({
        state: 'received',
        receivedAmountMinor: 8_000,
        handoffState: 'reconciliation_required',
        codToCollectMinor: null,
        allowedActions: [],
      });
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      expect(shopify.operations.map(({ kind }) => kind)).toEqual([
        'inspect',
        'tags',
        'publish',
        'inspect',
        'tags',
        'publish',
      ]);
      expect(shopify.operations).toContainEqual({
        kind: 'publish',
        balance: null,
      });

      Object.assign(shopify.order, {
        paid: false,
        unpaid: true,
        outstandingMinor: 102_500,
        revision: 'unpaid',
      });
      await service.sync(orgA, deposit.id);
      expect(await service.get(owner(), verificationId)).toMatchObject({
        state: 'received',
        handoffState: 'review_required',
        allowedActions: ['review_balance'],
      });
      expect(shopify.operations.some(({ kind }) => kind === 'stage')).toBe(
        false,
      );
    });

    it('requires review when a later Shopify total changes', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const service = workflow(shopify.outcomes);
      await decide(service, verificationId, 'received');
      await service.sync(orgA, deposit.id);

      Object.assign(shopify.order, {
        totalMinor: 85_000,
        outstandingMinor: 85_000,
        revision: 'changed',
      });
      await service.sync(orgA, deposit.id);
      expect(await service.get(owner(), verificationId)).toMatchObject({
        state: 'received',
        handoffState: 'review_required',
        allowedActions: ['review_balance'],
      });
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      expect(shopify.operations.at(-1)).toEqual({
        kind: 'publish',
        balance: null,
      });
    });

    it('publishes the full amount for a waived deposit and verifies it without an edit', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const service = workflow(shopify.outcomes);

      await decide(service, verificationId, 'waive');
      await service.sync(orgA, deposit.id);

      expect(
        shopify.operations.some(
          (operation) =>
            operation.kind === 'stage' || operation.kind === 'commit',
        ),
      ).toBe(false);
      expect(
        shopify.operations.find((operation) => operation.kind === 'publish'),
      ).toMatchObject({
        balance: { depositReceivedMinor: 0, codToCollectMinor: 100_000 },
      });
      expect(shopify.operations.at(-1)).toMatchObject({
        kind: 'tags',
        verified: true,
      });
      expect(await statusOf(verificationId)).toBe('confirmed');
    });

    it('keeps the order unverified when Shopify refuses the edit, until the merchant confirms the handoff', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000, true);
      const service = workflow(shopify.outcomes);

      await decide(service, verificationId, 'received');
      await service.sync(orgA, deposit.id);
      const failed = await service.get(owner(), verificationId);
      expect(failed).toMatchObject({
        handoffState: 'edit_failed',
        codToCollectMinor: 80_000,
      });
      expect(failed.allowedActions).toEqual(
        expect.arrayContaining(['retry_sync', 'confirm_handoff']),
      );
      expect(
        shopify.operations.some(
          (operation) => operation.kind === 'tags' && operation.verified,
        ),
      ).toBe(false);
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');

      await decide(service, verificationId, 'confirm_handoff');
      await service.sync(orgA, deposit.id);
      expect(shopify.order.totalMinor).toBe(100_000);
      expect(shopify.operations.at(-1)).toMatchObject({
        kind: 'tags',
        verified: true,
      });
      expect(await statusOf(verificationId)).toBe('confirmed');
    });
  });

  describe('rollback with the global switch off', () => {
    it('lets the merchant accept a waiting order without a receipt and releases it', async () => {
      await settings({ discountOrder: false });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const service = workflow(shopify.outcomes, false);

      const waitingView = await service.get(owner(), verificationId);
      expect(waitingView.allowedActions).toEqual(
        expect.arrayContaining(['received', 'waive']),
      );
      await decide(service, verificationId, 'received');
      await service.sync(orgA, deposit.id);
      expect(await service.get(owner(), verificationId)).toMatchObject({
        handoffState: 'manual_required',
        codToCollectMinor: 80_000,
      });
      await decide(service, verificationId, 'confirm_handoff');
      await service.sync(orgA, deposit.id);
      expect(shopify.operations.at(-1)).toMatchObject({
        kind: 'tags',
        verified: true,
      });
      expect(await statusOf(verificationId)).toBe('confirmed');
    });

    it('marks an unpaid order overdue for the merchant and never cancels it automatically', async () => {
      await settings({
        discountOrder: false,
        autoCancelUnpaid: true,
        autoCancelRevision: 1,
      });
      const { verificationId, deposit } = await waiting({
        deposit: { dueAt: ago(1000), autoCancelRevision: 1 },
      });
      const shopify = fakeShopify(100_000);
      const service = workflow(shopify.outcomes, false);

      await service.sync(orgA, deposit.id);
      const overdue = await service.get(owner(), verificationId);
      expect(overdue.overdueAt).toBeTruthy();
      expect(overdue.allowedActions).toEqual(
        expect.arrayContaining(['cancel_overdue', 'waive', 'received']),
      );
      expect(shopify.dispatched).toEqual([]);
      expect(shopify.operations.at(-1)).toMatchObject({
        kind: 'tags',
        tag: 'deposit_not_paid',
        verified: false,
      });
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');

      await decide(service, verificationId, 'waive');
      await service.sync(orgA, deposit.id);
      expect(await statusOf(verificationId)).toBe('confirmed');
    });
  });

  describe('unpaid deposit deadlines after switching off new requests', () => {
    const overdue = { dueAt: ago(2 * HOUR), autoCancelRevision: 4 };
    const configure = () =>
      settings({
        enabled: false,
        autoCancelUnpaid: true,
        autoCancelRevision: 4,
        autoCancelRestock: true,
        autoCancelNotifyCustomer: true,
      });
    function store() {
      const shop = fakeShopify(100_000);
      const inspectForCancellation = jest.fn(() =>
        Promise.resolve({
          state: 'cancellable',
        }),
      );
      const dispatch = jest.fn((command: { action: string }) => {
        shop.dispatched.push(command.action);
        return Promise.resolve(
          command.action === 'automatic_no_reply_cancellation'
            ? {
                status: 'pending_provider_operation',
                providerOperationId: 'job',
              }
            : { status: 'applied' },
        );
      });
      const outcomes = { ...shop.outcomes, inspectForCancellation, dispatch };
      return {
        ...shop,
        dispatch,
        inspectForCancellation,
        outcomes,
        service: workflow(outcomes),
      };
    }

    it('cancels once with no-reply off and verifies Shopify before finishing after a restart', async () => {
      await configure();
      const { deposit, verificationId } = await waiting({ deposit: overdue });
      const shop = store();
      await Promise.all([
        shop.service.sync(orgA, deposit.id),
        shop.service.sync(orgA, deposit.id),
      ]);
      expect(shop.dispatch).toHaveBeenCalledTimes(1);
      expect(shop.dispatch.mock.calls[0][0]).toMatchObject({
        cancellation: { restock: true, notifyCustomer: true },
      });
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          (row) => row.id === deposit.id,
        ),
      ).toBe(true);
      shop.order.canceled = true;
      const restarted = workflow(shop.outcomes);
      await restarted.sync(orgA, deposit.id);
      await restarted.sync(orgA, deposit.id);
      expect(
        shop.dispatched.filter((a) => a === 'automatic_no_reply_cancellation'),
      ).toHaveLength(1);
      expect((await deposits.context(orgA, deposit.id))?.deposit).toMatchObject(
        {
          state: 'voided',
          voidReason: 'order_canceled',
          cancelSource: 'automatic',
          storeSyncState: 'synced',
        },
      );
      expect(
        await client`SELECT status,cancellation_source FROM verifications WHERE id=${verificationId}`,
      ).toMatchObject([
        {
          status: 'canceled',
          cancellation_source: 'automatic_deposit_overdue',
        },
      ]);
      const events = await client<
        { event: string }[]
      >`SELECT event FROM verification_auto_cancellation_events WHERE verification_id=${verificationId} ORDER BY event`;
      expect(events.map((e) => e.event)).toEqual([
        'dispatch_started',
        'succeeded',
      ]);
    });

    it.each([
      ['missing opt-in', { autoCancelRevision: null }],
      ['old policy', { autoCancelRevision: 3 }],
      ['pending receipt', { lastReceiptAt: ago(1000) }],
      ['receipt review', { state: 'receipt_received' as const }],
      ['future deadline', { dueAt: ago(-HOUR) }],
      ['already marked', { overdueAt: ago(HOUR) }],
    ] as const)('protects %s', async (_, patch) => {
      await configure();
      const { deposit } = await waiting({ deposit: { ...overdue, ...patch } });
      const shop = store();
      await shop.service.sync(orgA, deposit.id);
      expect(shop.dispatch).not.toHaveBeenCalled();
      const current = await deposits.context(orgA, deposit.id);
      expect(Date.parse(current!.deposit.dueAt!)).toBe(
        Date.parse(deposit.dueAt!),
      );
    });

    it.each(['paid', 'fulfilled', 'canceled', 'opted-out', 'policy-changed'])(
      'protects %s during inspection',
      async (reason) => {
        await configure();
        const { deposit, verificationId } = await waiting({ deposit: overdue });
        const shop = store();
        if (reason === 'paid')
          Object.assign(shop.order, { unpaid: false, paid: true });
        if (reason === 'fulfilled') shop.order.unshipped = false;
        if (reason === 'canceled') shop.order.canceled = true;
        if (reason === 'opted-out') await settings({ autoCancelUnpaid: false });
        if (reason === 'policy-changed')
          shop.inspectForCancellation.mockImplementationOnce(async () => {
            await settings({ autoCancelRevision: 5 });
            return { state: 'cancellable' };
          });
        await shop.service.sync(orgA, deposit.id);
        expect(shop.dispatched).not.toContain(
          'automatic_no_reply_cancellation',
        );
        expect(await statusOf(verificationId)).toBe(
          reason === 'canceled' ? 'canceled' : 'awaiting_deposit',
        );
      },
    );

    it('lets an incoming receipt stop an automatic claim before dispatch', async () => {
      await configure();
      const { deposit } = await waiting({ deposit: overdue });
      const phoneNumberId = randomUUID();
      await client`UPDATE verification_message_dispatches SET sender_phone_number_id=${phoneNumberId} WHERE id=${deposit.requestDispatchId}`;
      const shop = store();
      shop.inspectForCancellation.mockImplementationOnce(async () => {
        expect(
          await receipts.admit(
            { phoneNumberId, orgId: null, connectionId: null },
            {
              from: '201000000001',
              messageId: randomUUID(),
              mediaId: 'test',
              receivedAt: ago(1),
            },
          ),
        ).toBe('matched');
        return { state: 'cancellable' };
      });
      await shop.service.sync(orgA, deposit.id);
      expect(shop.dispatch).not.toHaveBeenCalled();
      const current = (await deposits.context(orgA, deposit.id))?.deposit;
      expect(current?.cancelClaimedAt).toBeNull();
      expect(current?.lastReceiptAt).toBeTruthy();
    });

    it('rechecks an ambiguous Shopify result without repeating the mutation', async () => {
      await configure();
      const { deposit, verificationId } = await waiting({ deposit: overdue });
      const shop = store();
      shop.dispatch.mockRejectedValueOnce(new Error('lost response'));
      await expect(shop.service.sync(orgA, deposit.id)).rejects.toThrow(
        'lost response',
      );
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          (r) => r.id === deposit.id,
        ),
      ).toBe(true);
      await workflow(shop.outcomes).sync(orgA, deposit.id);
      expect(shop.dispatch).toHaveBeenCalledTimes(1);
      shop.order.canceled = true;
      await client`UPDATE verification_deposits SET next_sync_at=now() WHERE id=${deposit.id}`;
      await workflow(shop.outcomes).sync(orgA, deposit.id);
      expect(await statusOf(verificationId)).toBe('canceled');
    });

    it('holds the marked backlog and queues only an approved revision once per tenant', async () => {
      await configure();
      await settings(
        { enabled: false, autoCancelUnpaid: true, autoCancelRevision: 4 },
        orgB,
        integrationB,
      );
      for (const [orgId, integrationId, other] of [
        [orgA, integrationA, orgB],
        [orgB, integrationB, orgA],
      ]) {
        const { deposit } = await waiting({
          orgId,
          integrationId,
          deposit: {
            ...overdue,
            overdueAt: ago(HOUR),
            storeSyncState: 'synced',
          },
        });
        const shop = store();
        await shop.service.sync(orgId, deposit.id);
        expect(shop.dispatch).not.toHaveBeenCalled();
        const recover = () =>
          shop.service.sync(orgId, deposit.id, {
            reviewedRevision: deposit.revision,
          });
        expect(
          await deposits.recoveryCandidate(other, deposit.id, deposit.revision),
        ).toBe(false);
        expect(
          await deposits.recoveryCandidate(
            orgId,
            deposit.id,
            deposit.revision + 1,
          ),
        ).toBe(false);
        expect(
          await deposits.recoveryCandidate(orgId, deposit.id, deposit.revision),
        ).toBe(true);
        expect(
          (await deposits.maintenanceSnapshot()).counts.stuck,
        ).toBeGreaterThan(0);
        await Promise.all([recover(), recover()]);
        await recover();
        expect(
          (await deposits.maintenanceSnapshot()).work.some(
            (r) => r.id === deposit.id,
          ),
        ).toBe(true);
        expect(shop.dispatch).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('tenancy and receipts', () => {
    it('hides one store’s deposit from another store, for reads and decisions', async () => {
      const { verificationId } = await waiting();
      const service = workflow(fakeShopify(100_000).outcomes);
      await expect(
        service.get(owner(orgB), verificationId),
      ).rejects.toMatchObject({ response: { code: 'DEPOSIT_NOT_FOUND' } });
      await expect(
        service.decide(owner(orgB), verificationId, {
          action: 'waive',
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ response: { code: 'DEPOSIT_NOT_FOUND' } });
      await expect(
        service.decide({ ...owner(), role: 'viewer' }, verificationId, {
          action: 'waive',
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({
        response: { code: 'VERIFICATION_ROLE_REQUIRED' },
      });
    });

    it('expires a receipt at its retention date and clears its media reference', async () => {
      const { deposit } = await waiting({
        orgId: orgB,
        integrationId: integrationB,
      });
      const [old, fresh] = await db
        .insert(tables.verificationDepositReceipts)
        .values([
          {
            orgId: orgB,
            depositId: deposit.id,
            providerMessageId: `wamid.${randomUUID()}`,
            mediaId: '111',
            state: 'saved',
            contentType: 'image/png',
            receivedAt: ago(31 * 24 * HOUR),
            expiresAt: ago(24 * HOUR),
          },
          {
            orgId: orgB,
            depositId: deposit.id,
            providerMessageId: `wamid.${randomUUID()}`,
            mediaId: '222',
            state: 'saved',
            contentType: 'image/png',
            receivedAt: ago(HOUR),
            expiresAt: new Date(Date.now() + 29 * 24 * HOUR).toISOString(),
          },
        ])
        .returning();
      await receipts.expire();
      const rows = await client<
        { id: string; state: string; media_id: string | null }[]
      >`SELECT id, state, media_id FROM verification_deposit_receipts WHERE deposit_id = ${deposit.id}`;
      expect(rows.find((row) => row.id === old.id)).toMatchObject({
        state: 'expired',
        media_id: null,
      });
      expect(rows.find((row) => row.id === fresh.id)).toMatchObject({
        state: 'saved',
        media_id: '222',
      });
      expect(await receipts.latest(orgA, deposit.id)).toBeUndefined();
    });
  });

  describe('latency, echoes and concurrency', () => {
    function queued(outcomes: unknown) {
      const queue = {
        schedule: jest.fn(() => Promise.resolve()),
        kickSync: jest.fn(() => Promise.resolve()),
        kickReplies: jest.fn(() => Promise.resolve()),
      };
      const service = new DepositWorkflowService(
        deposits,
        receipts,
        {} as never,
        outcomes as never,
        new ConfigService({ depositRequests: { enabled: true } }),
        queue as never,
      );
      return { service, queue };
    }

    /** Shopify only echoes mutations that actually changed the order. */
    function echoing(
      outcomes: ReturnType<typeof fakeShopify>['outcomes'],
      orderId: string,
    ) {
      let committed = false;
      let published = JSON.stringify(null);
      let tagged = JSON.stringify([null, false]);
      return {
        ...outcomes,
        depositOutcome: async (
          target: unknown,
          operation: DepositCommerceOperation,
        ) => {
          const result = await outcomes.depositOutcome(target, operation);
          if (result.outcome !== 'applied') return result;
          let changed = false;
          if (operation.kind === 'commit') {
            changed = !committed;
            committed = true;
          } else if (operation.kind === 'publish') {
            const balance = operation.balance;
            const value = JSON.stringify(
              balance && [
                balance.orderTotalMinor,
                balance.depositReceivedMinor,
                balance.codToCollectMinor,
                balance.currency,
              ],
            );
            changed = value !== published;
            published = value;
          } else if (operation.kind === 'tags') {
            const value = JSON.stringify([operation.tag, operation.verified]);
            changed = value !== tagged;
            tagged = value;
          }
          if (changed)
            await deposits.markOrderChanged(
              orgA,
              integrationA,
              'ext-' + orderId,
            );
          return result;
        },
      };
    }

    async function syncRow(depositId: string) {
      const [row] = await client<
        {
          store_sync_state: string;
          next_sync_at: string | null;
          sync_lease_until: string | null;
        }[]
      >`SELECT store_sync_state, next_sync_at, sync_lease_until
        FROM verification_deposits WHERE id = ${depositId}`;
      return row;
    }

    it('queues the sync and the reply as soon as the decision commits, and confirms after one follow-up pass when Shopify echoes Akeed’s own writes', async () => {
      await settings({ discountOrder: true });
      const { orderId, verificationId, deposit } = await waiting({
        totalMinor: 504_700,
        amountMinor: 10_000,
      });
      const shopify = fakeShopify(504_700);
      const { service, queue } = queued(echoing(shopify.outcomes, orderId));

      expect(await decide(service, verificationId, 'received')).toMatchObject({
        state: 'received',
        syncState: 'pending',
      });
      expect(queue.kickSync).toHaveBeenCalledWith(orgA, deposit.id, 'decision');
      expect(queue.kickReplies).toHaveBeenCalledTimes(1);
      expect(shopify.operations).toEqual([]);

      await service.sync(orgA, deposit.id, { trigger: 'decision' });
      // The echo fenced the confirmation: still pending, due now (not held
      // back by the two-minute commit guard) and a follow-up is queued.
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');
      const afterFirst = await syncRow(deposit.id);
      expect(afterFirst.store_sync_state).toBe('pending');
      const progress = new VerificationsRepository(db as never);
      expect(
        await progress.completedProgress(orgA, [verificationId], 'deposits'),
      ).toEqual([]);
      expect(
        afterFirst.next_sync_at === null ||
          Date.parse(afterFirst.next_sync_at) <= Date.now() + 1_000,
      ).toBe(true);
      expect(afterFirst.sync_lease_until).toBeNull();
      expect(queue.kickSync).toHaveBeenLastCalledWith(
        orgA,
        deposit.id,
        'follow_up',
        3_000,
        1,
      );

      const operationsBefore = shopify.operations.length;
      await client`UPDATE verification_deposits SET next_sync_at = now() - interval '1 second' WHERE id = ${deposit.id}`;
      await service.sync(orgA, deposit.id, {
        trigger: 'follow_up',
        followUps: 1,
      });
      expect(await statusOf(verificationId)).toBe('confirmed');
      expect((await syncRow(deposit.id)).store_sync_state).toBe('synced');
      expect(
        await progress.completedProgress(orgA, [verificationId], 'deposits'),
      ).toEqual([verificationId]);
      expect(
        await progress.completedProgress(orgB, [verificationId], 'deposits'),
      ).toEqual([]);
      // The follow-up only re-reads the order: no second edit.
      expect(
        shopify.operations
          .slice(operationsBefore)
          .filter(({ kind }) => kind === 'stage' || kind === 'commit'),
      ).toEqual([]);
      expect(
        shopify.operations.filter(({ kind }) => kind === 'commit'),
      ).toHaveLength(1);
      expect(await service.get(owner(), verificationId)).toMatchObject({
        state: 'received',
        handoffState: 'ready',
        syncState: 'synced',
        orderTotalMinor: 504_700,
        receivedAmountMinor: 10_000,
        codToCollectMinor: 494_700,
      });
      expect(queue.kickSync).toHaveBeenCalledTimes(2);
    });

    it('stops chaining follow-ups at the cap and leaves the rest to the sweep', async () => {
      const { orderId, verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const { service, queue } = queued(echoing(shopify.outcomes, orderId));
      await decide(service, verificationId, 'received');
      queue.kickSync.mockClear();
      await service.sync(orgA, deposit.id, {
        trigger: 'follow_up',
        followUps: 3,
      });
      expect((await syncRow(deposit.id)).store_sync_state).toBe('pending');
      expect(queue.kickSync).not.toHaveBeenCalled();
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          ({ id }) => id === deposit.id,
        ),
      ).toBe(true);
    });

    it('backs off when Shopify is unavailable and retries safely through the sweep', async () => {
      await settings({ discountOrder: true });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const depositOutcome = jest
        .fn(shopify.outcomes.depositOutcome)
        .mockResolvedValueOnce({ outcome: 'unavailable' });
      const { service, queue } = queued({
        depositOutcome,
      });
      await decide(service, verificationId, 'received');
      queue.kickSync.mockClear();
      await service.sync(orgA, deposit.id, { trigger: 'decision' });
      const row = await syncRow(deposit.id);
      expect(row.store_sync_state).toBe('pending');
      expect(Date.parse(row.next_sync_at ?? '')).toBeGreaterThan(Date.now());
      expect(queue.kickSync).not.toHaveBeenCalled();
      expect(await statusOf(verificationId)).toBe('awaiting_deposit');

      await service.sync(orgA, deposit.id, { trigger: 'sweep' });
      expect(depositOutcome).toHaveBeenCalledTimes(1);

      await client`UPDATE verification_deposits SET next_sync_at = now() - interval '1 second' WHERE id = ${deposit.id}`;
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          ({ id }) => id === deposit.id,
        ),
      ).toBe(true);
      await service.sync(orgA, deposit.id, { trigger: 'sweep' });
      expect(await statusOf(verificationId)).toBe('confirmed');
      expect(
        shopify.operations.filter(({ kind }) => kind === 'commit'),
      ).toHaveLength(1);
    });

    it('skips a pass while another worker holds the lease, and the sweep recovers an expired lease', async () => {
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const { service } = queued(shopify.outcomes);
      await decide(service, verificationId, 'received');
      await client`UPDATE verification_deposits SET sync_lease_until = now() + interval '5 minutes' WHERE id = ${deposit.id}`;
      await service.sync(orgA, deposit.id, { trigger: 'order_changed' });
      expect(shopify.operations).toEqual([]);
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          ({ id }) => id === deposit.id,
        ),
      ).toBe(false);

      // A worker that died mid-sync: its lease runs out and the sweep finds it.
      await client`UPDATE verification_deposits SET sync_lease_until = now() - interval '1 second' WHERE id = ${deposit.id}`;
      expect(
        (await deposits.maintenanceSnapshot()).work.some(
          ({ id }) => id === deposit.id,
        ),
      ).toBe(true);
      await service.sync(orgA, deposit.id, { trigger: 'sweep' });
      expect(await statusOf(verificationId)).toBe('confirmed');
    });

    it('applies one of two concurrent decisions and replays a repeated key without a second action', async () => {
      const { verificationId, deposit } = await waiting();
      const { service } = queued(fakeShopify(100_000).outcomes);
      const input = (idempotencyKey: string) => ({
        action: 'received' as const,
        expectedRevision: deposit.revision,
        idempotencyKey,
      });
      const results = await Promise.allSettled([
        service.decide(owner(), verificationId, input(randomUUID())),
        service.decide(owner(), verificationId, input(randomUUID())),
      ]);
      expect(
        results.filter(({ status }) => status === 'fulfilled'),
      ).toHaveLength(1);
      const rejected = results.find(({ status }) => status === 'rejected') as
        | PromiseRejectedResult
        | undefined;
      expect(rejected?.reason).toMatchObject({
        response: { code: 'DEPOSIT_STATE_CONFLICT' },
      });

      const key = randomUUID();
      const other = await waiting();
      for (let attempt = 0; attempt < 2; attempt++)
        await service.decide(owner(), other.verificationId, {
          action: 'received',
          expectedRevision: other.deposit.revision,
          idempotencyKey: key,
        });
      for (const id of [deposit.id, other.deposit.id]) {
        const [actions] = await client<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM verification_deposit_actions WHERE deposit_id = ${id}`;
        expect(actions.count).toBe(1);
        const [row] = await client<
          { revision: number; state: string }[]
        >`SELECT revision, state FROM verification_deposits WHERE id = ${id}`;
        expect(row).toEqual({
          revision: deposit.revision + 1,
          state: 'received',
        });
      }
    });

    it('never cancels an accepted deposit automatically, even past its old deadline', async () => {
      await settings({ autoCancelUnpaid: true });
      const { verificationId, deposit } = await waiting();
      const shopify = fakeShopify(100_000);
      const { service } = queued(shopify.outcomes);
      await decide(service, verificationId, 'received');
      await client`UPDATE verification_deposits SET due_at = now() - interval '1 hour', next_sync_at = NULL WHERE id = ${deposit.id}`;
      await service.sync(orgA, deposit.id);
      expect(shopify.dispatched).toEqual([]);
      const [row] = await client<
        { overdue_at: string | null; cancel_claimed_at: string | null }[]
      >`SELECT overdue_at, cancel_claimed_at FROM verification_deposits WHERE id = ${deposit.id}`;
      expect(row).toEqual({ overdue_at: null, cancel_claimed_at: null });
      expect(await statusOf(verificationId)).not.toBe('canceled');
    });
  });
});
