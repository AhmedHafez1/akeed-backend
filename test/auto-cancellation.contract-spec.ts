import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/infrastructure/database/schema';
import * as schema from '../src/infrastructure/database';
import { VerificationAutoCancellationsRepository } from '../src/infrastructure/database/repositories/verification-auto-cancellations.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { AutoCancellationService } from '../src/modules/auto-cancellation/auto-cancellation.service';
import { CustomerCancellationService } from '../src/modules/auto-cancellation/customer-cancellation.service';
import {
  CustomerCancellationsRepository,
  queueCustomerCancellationInTx,
} from '../src/infrastructure/database/repositories/customer-cancellations.repository';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';
import { CustomerOrderEditorRepository } from '../src/infrastructure/database/repositories/customer-order-editor.repository';
import { CustomerOrderEditorService } from '../src/modules/change-requests/customer-order-editor.service';
import { customerRecipientHash } from '../src/shared/messaging/change-request-messaging';
import { ConfigService } from '@nestjs/config';
import type {
  CommerceCancellationInspection,
  CommerceOutcomeDispatchCommand,
  CommerceOutcomeOperationResult,
} from '../src/shared/commerce/commerce-outcome';

/**
 * Automatic cancellation over PostgreSQL: the migration and its constraints,
 * one claim per row under concurrent workers, the guarded finish, the
 * customer-message hook and the needs-action reasons it adds.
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

const namespace = `auto_cancel_${randomUUID().replaceAll('-', '')}`;
const client = postgres(isolatedDatabaseUrl(), {
  max: 6,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const db = drizzle(client, { schema });
const repo = new VerificationAutoCancellationsRepository(db as never);
const verificationsRepo = new VerificationsRepository(db as never);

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

const orgId = randomUUID();
const integrationId = randomUUID();
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** An unanswered order whose two messages were delivered a day ago. */
async function seedNoReply(
  overrides: {
    phone?: string;
    verification?: Partial<typeof tables.verifications.$inferInsert>;
  } = {},
): Promise<string> {
  const orderId = randomUUID();
  const verificationId = randomUUID();
  await db.insert(tables.orders).values({
    id: orderId,
    orgId,
    integrationId,
    externalOrderId: `ext-${orderId}`,
    orderNumber: '1001',
    customerPhone: overrides.phone ?? '+201000000001',
    customerName: 'Customer',
    totalPrice: '100.00',
    currency: 'EGP',
  });
  await db.insert(tables.verifications).values({
    id: verificationId,
    orgId,
    orderId,
    status: 'no_reply',
    lastSentAt: ago(30 * HOUR),
    deliveredAt: ago(30 * HOUR),
    followUpAttempts: 1,
    followUpSentAt: ago(24 * HOUR),
    ...overrides.verification,
  });
  for (const [kind, at] of [
    ['initial', ago(30 * HOUR)],
    ['follow_up', ago(24 * HOUR)],
  ] as const) {
    await db.insert(tables.verificationMessageDispatches).values({
      orgId,
      integrationId,
      verificationId,
      dispatchKey: `${verificationId}:${kind}:1`,
      kind,
      state: 'accepted',
      acceptedAt: at,
      deliveredAt: at,
    });
  }
  return verificationId;
}

function service(options: {
  inspect?: () => Promise<unknown>;
  dispatch?: () => Promise<unknown>;
}) {
  const registry = {
    inspectForCancellation: jest.fn(
      options.inspect ?? (() => Promise.resolve({ state: 'cancellable' })),
    ),
    dispatch: jest.fn(async (command: { action: string }) =>
      command.action === 'automatic_no_reply_cancellation'
        ? ((await options.dispatch?.()) ?? { status: 'applied' })
        : { status: 'applied' },
    ),
    resolveOperation: jest.fn(() => Promise.resolve({ state: 'done' })),
  };
  const producer = {
    enqueueExecute: jest.fn(() => Promise.resolve()),
    enqueueConfirm: jest.fn(() => Promise.resolve()),
  };
  return {
    registry,
    producer,
    service: new AutoCancellationService(
      repo,
      registry as never,
      producer as never,
    ),
  };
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
    // Read by the snapshot and the Needs action rule (migration 0092).
    tables.verificationChangeRequests,
    tables.verificationShippingNotifications,
    tables.outboundWebhookEndpoints,
    tables.outboundWebhookEvents,
  ])
    await scaffold(table);
  // The new columns came from the scaffold; drop them so the migration adds
  // them, then apply it twice to prove it re-runs.
  await client.unsafe(`
    ALTER TABLE integrations DROP COLUMN auto_cancel_enabled, DROP COLUMN auto_cancel_restock, DROP COLUMN auto_cancel_notify_customer;
    ALTER TABLE verifications DROP COLUMN customer_last_message_at, DROP COLUMN auto_cancel_excluded_at, DROP COLUMN auto_cancel_excluded_by;
  `);
  await migrate('0075_auto_cancel_unanswered.sql');
  await migrate('0075_auto_cancel_unanswered.sql');
  await client.unsafe(`ALTER TABLE integrations DROP COLUMN customer_cancellation_mode,
    DROP COLUMN customer_cancellation_revision;`);
  await migrate('0123_customer_cancellations.sql');
  await client.unsafe(`
    ALTER TABLE integrations DROP COLUMN automatic_order_edits_enabled;
    ALTER TABLE verifications DROP COLUMN customer_order_edit_claim_id;
    ALTER TABLE verification_message_dispatches DROP COLUMN automatic_order_edit_button;
  `);
  await migrate('0124_customer_order_editor.sql');
  await migrate('0131_customer_message_replies.sql');
  await migrate('0132_security_advisor_hardening.sql');
  await migrate('0133_service_role_policies.sql');
  await migrate('0134_purchase_bonus.sql');

  await db
    .insert(tables.organizations)
    .values({ id: orgId, name: 'Store', slug: `store-${orgId}` });
  await db.insert(tables.integrations).values({
    id: integrationId,
    orgId,
    platformType: 'shopify',
    platformStoreUrl: 'auto-cancel.myshopify.com',
    isActive: true,
    autoCancelEnabled: true,
    quietHoursEnabled: false,
  });
});

afterAll(async () => {
  await client`DROP SCHEMA IF EXISTS ${client(namespace)} CASCADE`;
  await client.end();
});

describe('customer order edit timing', () => {
  const edits = new CustomerOrderEditorRepository(db as never);
  const customerCancellations = new CustomerCancellationsRepository(
    db as never,
  );

  afterEach(async () => {
    await db
      .update(tables.integrations)
      .set({
        changeRequestsEnabled: false,
        automaticOrderEditsEnabled: false,
        customerCancellationMode: 'tag_order',
        autoCancelEnabled: true,
      })
      .where(eq(tables.integrations.id, integrationId));
  });

  async function eligibleOrder() {
    await db
      .update(tables.integrations)
      .set({
        changeRequestsEnabled: true,
        automaticOrderEditsEnabled: true,
      })
      .where(eq(tables.integrations.id, integrationId));
    const verificationId = await seedNoReply({
      verification: { status: 'delivered' },
    });
    const messages = await db
      .update(tables.verificationMessageDispatches)
      .set({
        changeRequestButtons: true,
        recipientHash: customerRecipientHash('+201000000001'),
        resolvedLanguage: 'en',
      })
      .where(
        eq(tables.verificationMessageDispatches.verificationId, verificationId),
      )
      .returning();
    return {
      verificationId,
      initial: messages.find((message) => message.kind === 'initial')!,
      reminder: messages.find((message) => message.kind === 'follow_up')!,
    };
  }

  function issue(
    dispatchId: string,
    eventId: string = randomUUID(),
    now = new Date(),
  ) {
    return edits.issue({ orgId, dispatchId, eventId, now });
  }

  it.each([false, true])(
    'recovers an uncertain Shopify commit from a private link (product edits: %s)',
    async (productEdits) => {
      const { reminder, verificationId } = await eligibleOrder();
      const total = { amount: '100.00', currencyCode: 'EGP' };
      const provider = {
        available: () => true,
        productEditsAvailable: jest.fn().mockResolvedValue(productEdits),
        catalog: jest.fn(),
        prepareProductEdit: jest.fn(),
        load: jest.fn().mockResolvedValue({
          number: '1001',
          revision: 'revision',
          lines: [],
          total,
        }),
        prepare: jest.fn().mockResolvedValue({
          sessionId: 'calculated-1',
          target: { quantities: { large: 1 }, total },
        }),
        commit: jest
          .fn()
          .mockRejectedValue(new Error('synthetic Shopify timeout')),
        verify: jest.fn().mockResolvedValue(true),
      };
      const sendFreeFormText = jest
        .fn<
          Promise<{ outcome: 'accepted'; providerMessageId: string }>,
          [{ body: string }]
        >()
        .mockResolvedValue({
          outcome: 'accepted',
          providerMessageId: 'synthetic-link-message',
        });
      const dispatches = {
        claim: jest.fn().mockResolvedValue({
          outcome: 'claimed',
          dispatch: { ...reminder, id: randomUUID() },
        }),
        markAccepted: jest.fn(),
      };
      const hub = { finalizeVerification: jest.fn() };
      const editor = new CustomerOrderEditorService(
        edits,
        provider,
        { sendFreeFormText } as never,
        dispatches as never,
        { planForConfirm: jest.fn().mockResolvedValue(null) } as never,
        hub as never,
        new ConfigService({
          SHOPIFY_TOKEN_ENCRYPTION_KEY: '00'.repeat(32),
          FRONTEND_DASHBOARD_URL: 'https://fixture.example',
        }),
        { recordMessageStatus: jest.fn() } as never,
      );
      const inboundId = randomUUID();
      expect(
        await editor.handleChangeButton(
          reminder,
          inboundId,
          new Date().toISOString(),
        ),
      ).toBe(true);
      expect(
        await editor.handleChangeButton(
          reminder,
          inboundId,
          new Date().toISOString(),
        ),
      ).toBe(true);
      expect(sendFreeFormText).toHaveBeenCalledTimes(1);
      const [text] = sendFreeFormText.mock.calls[0];
      const url = new URL(text.body.split('\n').at(-1)!);
      expect(url.href).toMatch(/^https:\/\/fixture\.example\/en\/order-edit#/);
      const token = url.hash.slice(1);
      expect(await editor.load(token)).toEqual({
        number: '1001',
        revision: 'revision',
        lines: [],
        total,
        ...(productEdits && { productEdits: true }),
      });

      const submissionId = randomUUID();
      const changes = {
        revision: 'revision',
        variants: [{ lineId: 'shirt', variantId: 'large' }],
      };
      const draft = {
        ...changes,
        additions: [{ variantId: 'tote', quantity: 1 }],
        removals: [],
      };
      let reviewToken = '';
      if (productEdits) {
        const staged = (amount: string) => ({
          sessionId: 'calculated-2',
          originalTotal: total,
          target: {
            quantities: { large: 1, tote: 1 },
            total: { ...total, amount },
          },
        });
        provider.prepareProductEdit
          .mockResolvedValueOnce(staged('120.00'))
          .mockResolvedValue(staged('130.00'));
        const review = await editor.review(token, draft);
        expect(review.difference.amount).toBe('20.00');
        const changed = await editor.submitProductEdit(
          token,
          randomUUID(),
          draft,
          review.reviewToken,
        );
        expect(changed).toMatchObject({
          state: 'failed',
          code: 'CUSTOMER_ORDER_EDIT_TOTAL_CHANGED',
          review: { updatedTotal: { amount: '130.00' } },
        });
        expect(provider.commit).not.toHaveBeenCalled();
        if (!('review' in changed) || !changed.review)
          throw new Error('Expected a new review');
        reviewToken = changed.review.reviewToken;
      }
      const submit = () =>
        productEdits
          ? editor.submitProductEdit(token, submissionId, draft, reviewToken)
          : editor.submit(token, submissionId, changes);
      expect(await submit()).toEqual({
        state: 'pending',
      });
      expect(await submit()).toEqual({
        state: 'pending',
      });
      if (productEdits)
        expect(provider.prepareProductEdit).toHaveBeenCalledTimes(3);
      else {
        expect(provider.prepare).toHaveBeenCalledTimes(1);
        expect(provider.prepare).toHaveBeenCalledWith(
          expect.anything(),
          changes,
        );
      }
      expect(
        await verificationsRepo.updateStatus(verificationId, 'no_reply'),
      ).toEqual([]);
      expect(hub.finalizeVerification).not.toHaveBeenCalled();
      await db
        .update(tables.verificationOrderEditAttempts)
        .set({ submittedAt: ago(HOUR) })
        .where(
          eq(
            tables.verificationOrderEditAttempts.verificationId,
            verificationId,
          ),
        );
      await editor.recover();
      expect(await editor.status(token, submissionId)).toEqual({
        state: 'confirmed',
      });
      expect(provider.commit).toHaveBeenCalledTimes(1);
      expect(hub.finalizeVerification).toHaveBeenCalledWith(
        verificationId,
        'confirmed',
        { skipIfSynced: true },
      );
    },
  );

  it.each([
    { enabled: false, excluded: false, schedulesCancellation: false },
    { enabled: true, excluded: false, schedulesCancellation: true },
    { enabled: true, excluded: true, schedulesCancellation: false },
  ])(
    'keeps the no-reply schedule after a reminder link and applies auto-cancel eligibility %j',
    async ({ enabled, excluded, schedulesCancellation }) => {
      const { initial, reminder, verificationId } = await eligibleOrder();
      await db
        .update(tables.integrations)
        .set({ autoCancelEnabled: enabled })
        .where(eq(tables.integrations.id, integrationId));
      if (excluded)
        await db
          .update(tables.verifications)
          .set({ autoCancelExcludedAt: new Date().toISOString() })
          .where(eq(tables.verifications.id, verificationId));
      const first = await issue(
        initial.id,
        undefined,
        new Date(Date.now() - 16 * 60_000),
      );
      const current = await issue(reminder.id);
      expect(first?.link.id).toBeDefined();
      expect(current?.link.id).toBeDefined();
      expect(current?.link.id).not.toBe(first?.link.id);
      expect(await issue(reminder.id, current!.link.sourceEventId)).toBeNull();
      expect(await edits.claim(first!, randomUUID())).toBeNull();
      expect(await edits.findLink(current!.link.id)).not.toBeNull();
      expect(
        await db
          .select()
          .from(tables.verificationChangeRequests)
          .where(
            eq(
              tables.verificationChangeRequests.verificationId,
              verificationId,
            ),
          ),
      ).toEqual([]);
      expect(
        await verificationsRepo.updateStatus(verificationId, 'no_reply'),
      ).toHaveLength(1);
      expect(await edits.claim(current!, randomUUID())).toBeNull();
      expect(await issue(reminder.id)).toBeNull();
      const { service: cancellation } = service({});
      await cancellation.scheduleAfterNoReply(verificationId);
      const entries = await db
        .select()
        .from(tables.verificationAutoCancellations)
        .where(
          eq(
            tables.verificationAutoCancellations.verificationId,
            verificationId,
          ),
        );
      expect(entries.some((entry) => entry.status === 'scheduled')).toBe(
        schedulesCancellation,
      );
    },
  );

  it('fences no-reply and cancellation while a save is pending, then releases after a definitive failure', async () => {
    const { initial, verificationId } = await eligibleOrder();
    const link = (await issue(initial.id))!;
    const [left, right] = await Promise.all([
      edits.claim(link, randomUUID()),
      edits.claim(link, randomUUID()),
    ]);
    const attempt = (left ?? right)!;
    expect([left, right].filter(Boolean)).toHaveLength(1);
    expect(await edits.cancel(link)).toBe(false);
    expect(
      await verificationsRepo.updateStatus(verificationId, 'no_reply'),
    ).toEqual([]);
    await edits.finish(attempt, 'failed', 'CUSTOMER_ORDER_EDIT_REJECTED');
    expect(
      await verificationsRepo.updateStatus(verificationId, 'no_reply'),
    ).toHaveLength(1);
  });

  it.each(['tag_order', 'cancel_in_shopify'] as const)(
    'uses the Story 1 cancellation setting %s after discarding a draft',
    async (mode) => {
      const { initial, verificationId } = await eligibleOrder();
      await db
        .update(tables.integrations)
        .set({ customerCancellationMode: mode })
        .where(eq(tables.integrations.id, integrationId));
      const context = (await issue(initial.id))!;
      expect(await edits.cancel(context)).toBe(true);
      expect(await edits.cancel(context)).toBe(false);
      const verification = await verificationsRepo.findById(verificationId);
      expect(verification).toMatchObject({
        status: 'canceled',
        cancellationSource: 'customer',
      });
      expect(
        await customerCancellations.findByVerificationIds(orgId, [
          verificationId,
        ]),
      ).toHaveLength(mode === 'cancel_in_shopify' ? 1 : 0);
    },
  );
});

describe('customer-requested Shopify cancellation', () => {
  const customerRepo = new CustomerCancellationsRepository(db as never);
  const integrationsRepo = new IntegrationsRepository(
    db as never,
    new ConfigService(),
  );
  const preference = { orgId, acknowledgmentAvailable: false };

  async function queue(verificationId: string) {
    await db.transaction(async (tx) => {
      const [verification] = await tx
        .select()
        .from(tables.verifications)
        .where(eq(tables.verifications.id, verificationId))
        .for('update');
      await queueCustomerCancellationInTx(tx, verification);
    });
    return (
      await customerRepo.findByVerificationIds(orgId, [verificationId])
    )[0];
  }

  function worker() {
    const inspectForCancellation = jest
      .fn<
        Promise<CommerceCancellationInspection>,
        [CommerceOutcomeDispatchCommand]
      >()
      .mockResolvedValue({ state: 'cancellable' });
    const dispatch = jest
      .fn<
        Promise<CommerceOutcomeOperationResult>,
        [CommerceOutcomeDispatchCommand]
      >()
      .mockImplementation((command) =>
        Promise.resolve(
          command.action === 'customer_cancellation'
            ? { status: 'applied' }
            : { status: 'retryable_failure', errorCode: 'source_unavailable' },
        ),
      );
    const producer = { enqueueCustomerCancellation: jest.fn() };
    return {
      process: new CustomerCancellationService(
        customerRepo,
        { inspectForCancellation, dispatch } as never,
        producer as never,
      ),
      inspectForCancellation,
      dispatch,
    };
  }

  it('defaults to tagging and stores one request per order across concurrent replies', async () => {
    const verificationId = await seedNoReply();
    expect(await queue(verificationId)).toBeUndefined();
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'cancel_in_shopify' },
      preference,
    );
    const rows = await Promise.all([
      queue(verificationId),
      queue(verificationId),
    ]);
    expect(rows[0].id).toBe(rows[1].id);
    expect(
      await customerRepo.findByVerificationIds(randomUUID(), [verificationId]),
    ).toEqual([]);
  });

  it('submits once even after an uncertain response and verifies from the order', async () => {
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'cancel_in_shopify' },
      preference,
    );
    const { id } = await queue(await seedNoReply());
    const { process, dispatch, inspectForCancellation } = worker();
    await Promise.all([process.process(id), process.process(id)]);
    expect(
      dispatch.mock.calls
        .filter(([command]) => command.action === 'customer_store_cancellation')
        .map(([command]) => command.cancellation),
    ).toMatchObject([{ restock: true, notifyCustomer: false }]);
    const pending = await customerRepo.findById(id);
    expect(pending?.status).toBe('submitted');
    if (!pending) throw new Error('Expected a submitted cancellation');
    await customerRepo.advance(pending, { nextCheckAt: ago(1_000) });
    inspectForCancellation.mockResolvedValue({ state: 'already_canceled' });
    await process.process(id);
    expect((await customerRepo.findById(id))?.status).toBe('verified');
    expect(
      dispatch.mock.calls.filter(
        ([command]) => command.action === 'customer_store_cancellation',
      ),
    ).toHaveLength(1);
  });

  it.each(['paid', 'fulfilled', 'not_cod'] as const)(
    'keeps the tag and makes no cancellation for %s',
    async (reason) => {
      await integrationsRepo.updateById(
        integrationId,
        { customerCancellationMode: 'cancel_in_shopify' },
        preference,
      );
      const { id } = await queue(await seedNoReply());
      const { process, dispatch, inspectForCancellation } = worker();
      inspectForCancellation.mockResolvedValue({
        state: 'not_cancellable',
        reason,
      });
      await process.process(id);
      expect(dispatch.mock.calls.map(([command]) => command.action)).toEqual([
        'customer_cancellation',
      ]);
      expect(await customerRepo.findById(id)).toMatchObject({
        status: 'failed',
        reason,
      });
    },
  );

  it('does not resume a stopped request after the merchant opts back in', async () => {
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'cancel_in_shopify' },
      preference,
    );
    const { id } = await queue(await seedNoReply());
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'tag_order' },
      preference,
    );
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'cancel_in_shopify' },
      preference,
    );
    const { process, dispatch } = worker();
    await process.process(id);
    expect(dispatch.mock.calls.map(([command]) => command.action)).toEqual([
      'customer_cancellation',
    ]);
    expect(await customerRepo.findById(id)).toMatchObject({
      status: 'stopped',
      reason: 'setting_changed',
    });
  });

  it('keeps the tag and shows a definitive Shopify rejection', async () => {
    await integrationsRepo.updateById(
      integrationId,
      { customerCancellationMode: 'cancel_in_shopify' },
      preference,
    );
    const { id } = await queue(await seedNoReply());
    const { process, dispatch } = worker();
    dispatch
      .mockResolvedValueOnce({ status: 'applied' })
      .mockResolvedValueOnce({
        status: 'permanent_failure',
        errorCode: 'remote_rejected',
      });
    await process.process(id);
    await process.process(id);
    expect(dispatch.mock.calls.map(([command]) => command.action)).toEqual([
      'customer_cancellation',
      'customer_store_cancellation',
    ]);
    expect(await customerRepo.findById(id)).toMatchObject({
      status: 'failed',
      reason: 'remote_rejected',
    });
  });
});

describe('auto-cancellation against PostgreSQL', () => {
  it('ships the defaults and the widened outcome action check', async () => {
    const [store] = await client`
      SELECT column_default FROM information_schema.columns
      WHERE table_schema = ${namespace} AND table_name = 'integrations'
        AND column_name = 'auto_cancel_enabled'`;
    expect(store.column_default).toBe('false');

    const verificationId = await seedNoReply();
    const [order] = await client<{ order_id: string }[]>`
      SELECT order_id FROM verifications WHERE id = ${verificationId}`;
    const insert = (action: string) => client`
      INSERT INTO commerce_outcome_syncs (org_id, integration_id, order_id, external_order_id, correlation_id, action, state)
      VALUES (${orgId}, ${integrationId}, ${order.order_id}, 'ext', ${verificationId}, ${action}, 'pending')`;
    await expect(
      insert('automatic_no_reply_cancellation'),
    ).resolves.toBeDefined();
    await expect(insert('automatic_cancel_everything')).rejects.toThrow(
      /commerce_outcome_syncs_action_check/,
    );
  });

  it('keeps one cancellation row per verification', async () => {
    const verificationId = await seedNoReply();
    const [{ order_id: orderId }] = await client`
      SELECT order_id FROM verifications WHERE id = ${verificationId}`;
    const values = {
      orgId,
      verificationId,
      orderId: orderId as string,
      integrationId,
      status: 'scheduled' as const,
    };
    expect(await repo.insert(db as never, values)).not.toBeNull();
    expect(await repo.insert(db as never, values)).toBeNull();
    await expect(
      client`UPDATE verification_auto_cancellations SET status = 'exploded' WHERE verification_id = ${verificationId}`,
    ).rejects.toThrow(/verification_auto_cancellations_status_check/);
  });

  it('cancels once when two workers run the same due row at the same time', async () => {
    const verificationId = await seedNoReply();
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { service: worker, registry } = service({
      inspect: async () => {
        await held;
        return { state: 'cancellable' };
      },
    });
    await worker.scheduleAfterNoReply(verificationId);
    const row = await repo.findByVerification(verificationId, orgId);
    expect(row?.status).toBe('scheduled');

    const first = worker.execute(row!.id);
    const second = worker.execute(row!.id);
    await new Promise((done) => setTimeout(done, 200));
    release();
    await Promise.all([first, second]);

    expect(
      registry.dispatch.mock.calls.filter(
        ([command]) => command.action === 'automatic_no_reply_cancellation',
      ),
    ).toHaveLength(1);
    const [verification] = await client`
      SELECT status, cancellation_source FROM verifications WHERE id = ${verificationId}`;
    expect(verification).toEqual({
      status: 'canceled',
      cancellation_source: 'automatic_no_reply',
    });
    const events = await client`
      SELECT event FROM verification_auto_cancellation_events
      WHERE verification_id = ${verificationId} ORDER BY created_at, event`;
    expect(events.map(({ event }) => event as string)).toEqual(
      expect.arrayContaining(['scheduled', 'dispatch_started', 'succeeded']),
    );
  });

  it('leaves an order the customer confirmed first as confirmed', async () => {
    const verificationId = await seedNoReply();
    const result = await db.transaction((tx) =>
      repo.markVerificationCanceled(tx as never, verificationId, {
        status: 'applied',
      }),
    );
    expect(result).toBe(true);

    const confirmedId = await seedNoReply({
      verification: { status: 'confirmed', confirmedAt: ago(HOUR) },
    });
    const lost = await db.transaction((tx) =>
      repo.markVerificationCanceled(tx as never, confirmedId, {
        status: 'applied',
      }),
    );
    expect(lost).toBe(false);
    const [row] =
      await client`SELECT status FROM verifications WHERE id = ${confirmedId}`;
    expect(row.status).toBe('confirmed');
  });

  it('stops a scheduled cancellation on an answer, and flags a confirm on one already sent', async () => {
    const scheduledId = await seedNoReply();
    const committedId = await seedNoReply();
    const { service: worker } = service({
      dispatch: () =>
        Promise.resolve({
          status: 'pending_provider_operation',
          providerOperationId: 'job-1',
        }),
    });
    await worker.scheduleAfterNoReply(scheduledId);
    await worker.scheduleAfterNoReply(committedId);
    const committedRow = await repo.findByVerification(committedId, orgId);
    await worker.execute(committedRow!.id);
    expect((await repo.findById(committedRow!.id))?.status).toBe(
      'awaiting_platform',
    );

    expect(
      await repo.recordCustomerAnswer({
        verificationId: scheduledId,
        intent: 'confirmed',
        receivedAt: new Date().toISOString(),
      }),
    ).toEqual({ committed: false });
    expect(await repo.findByVerification(scheduledId, orgId)).toMatchObject({
      status: 'stopped',
      reason: 'customer_reply',
    });

    expect(
      await repo.recordCustomerAnswer({
        verificationId: committedId,
        intent: 'confirmed',
        receivedAt: new Date().toISOString(),
      }),
    ).toEqual({ committed: true });
    expect(
      (await repo.findByVerification(committedId, orgId))?.lateReplyAt,
    ).not.toBeNull();
  });

  it('stops a scheduled cancellation on a cancel answer without flagging it', async () => {
    const verificationId = await seedNoReply();
    const { service: worker } = service({});
    await worker.scheduleAfterNoReply(verificationId);

    expect(
      await repo.recordCustomerAnswer({
        verificationId,
        intent: 'canceled',
        receivedAt: new Date().toISOString(),
      }),
    ).toEqual({ committed: false });
    expect(await repo.findByVerification(verificationId, orgId)).toMatchObject({
      status: 'stopped',
      reason: 'customer_reply',
      lateReplyAt: null,
    });
  });

  it('takes an order the customer confirmed in time out of Needs action', async () => {
    const verificationId = await seedNoReply();
    const { service: worker } = service({});
    await worker.scheduleAfterNoReply(verificationId);
    expect(
      await verificationsRepo.findNeedsActionReason(verificationId, orgId),
    ).toBe('no_reply_after_follow_up');

    await repo.recordCustomerAnswer({
      verificationId,
      intent: 'confirmed',
      receivedAt: new Date().toISOString(),
    });
    await verificationsRepo.updateStatus(verificationId, 'confirmed');

    expect(
      await verificationsRepo.findNeedsActionReason(verificationId, orgId),
    ).toBeNull();
  });

  it('leaves a cancel on an order already being canceled unflagged', async () => {
    const verificationId = await seedNoReply();
    const { service: worker } = service({
      dispatch: () =>
        Promise.resolve({
          status: 'pending_provider_operation',
          providerOperationId: 'job-1',
        }),
    });
    await worker.scheduleAfterNoReply(verificationId);
    await worker.execute(
      (await repo.findByVerification(verificationId, orgId))!.id,
    );

    expect(
      await repo.recordCustomerAnswer({
        verificationId,
        intent: 'canceled',
        receivedAt: new Date().toISOString(),
      }),
    ).toEqual({ committed: true });
    expect(
      (await repo.findByVerification(verificationId, orgId))?.lateReplyAt,
    ).toBeNull();
  });

  it('names a failed cancellation and a late reply for the merchant', async () => {
    const failedId = await seedNoReply();
    const { service: failing } = service({
      dispatch: () =>
        Promise.resolve({
          status: 'permanent_failure',
          errorCode: 'remote_state_conflict',
        }),
    });
    await failing.scheduleAfterNoReply(failedId);
    await failing.execute((await repo.findByVerification(failedId, orgId))!.id);
    expect(await verificationsRepo.findNeedsActionReason(failedId, orgId)).toBe(
      'auto_cancel_failed',
    );

    const canceledId = await seedNoReply();
    const { service: worker } = service({});
    await worker.scheduleAfterNoReply(canceledId);
    await worker.execute(
      (await repo.findByVerification(canceledId, orgId))!.id,
    );
    await repo.recordCustomerAnswer({
      verificationId: canceledId,
      intent: 'confirmed',
      receivedAt: new Date().toISOString(),
    });
    expect(
      await verificationsRepo.findNeedsActionReason(canceledId, orgId),
    ).toBe('late_reply_after_auto_cancel');
  });

  it('stops every pending cancellation of a store that switched it off', async () => {
    const verificationId = await seedNoReply();
    const { service: worker } = service({});
    await worker.scheduleAfterNoReply(verificationId);
    await repo.stopPendingForIntegration(
      orgId,
      integrationId,
      'feature_disabled',
      null,
    );
    expect(await repo.findByVerification(verificationId, orgId)).toMatchObject({
      status: 'stopped',
      reason: 'feature_disabled',
    });
  });
});
