import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import { CustomerInquiriesRepository } from '../src/infrastructure/database/repositories/customer-inquiries.repository';
import {
  CustomerMessagesRepository,
  type ReceivingNumber,
} from '../src/infrastructure/database/repositories/customer-messages.repository';
import { MetaWebhookEventsRepository } from '../src/infrastructure/database/repositories/meta-webhook-events.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import { WhatsappConnectionsRepository } from '../src/infrastructure/database/repositories/whatsapp-connections.repository';
import {
  commerceOutcomeSyncs,
  customerMessages,
  integrations,
  orders,
  verificationMessageDispatches,
  verifications,
} from '../src/infrastructure/database/schema';
import { MetaWebhookEventsService } from '../src/infrastructure/spokes/meta/meta-webhook-events.service';
import { MetaWebhookRoutingService } from '../src/infrastructure/spokes/meta/meta-webhook-routing.service';
import { WhatsAppWebhookService } from '../src/infrastructure/spokes/meta/whatsapp.webhook.service';
import { CustomerMessagesController } from '../src/modules/verifications/customer-messages.controller';
import { CustomerMessagesService } from '../src/modules/verifications/customer-messages.service';
import { CommerceOutcomeSyncsRepository } from '../src/infrastructure/database/repositories/commerce-outcome-syncs.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import {
  CUSTOMER_MESSAGE_TAG,
  ShopifyOutcomeAdapter,
} from '../src/infrastructure/spokes/shopify/services/shopify-outcome.adapter';
import { CommerceOutcomeRegistryService } from '../src/modules/commerce-outcomes/commerce-outcome-registry.service';
import { CommerceOutcomeSyncTracker } from '../src/modules/commerce-outcomes/commerce-outcome-sync-tracker.service';
import { CommerceOutcomeSyncProcessor } from '../src/modules/commerce-outcomes/commerce-outcome-sync.processor';
import { COMMERCE_OUTCOME_SYNC_JOB } from '../src/modules/commerce-outcomes/commerce-outcome-sync.constants';
import type { OutcomeSyncRetry } from '../src/modules/commerce-outcomes/commerce-outcome-sync.producer';
import { CustomerMessageMarkerService } from '../src/modules/commerce-outcomes/customer-message-marker.service';
import { ConnectionLifecycleService } from '../src/modules/whatsapp-sender/connection-lifecycle.service';
import { CUSTOMER_INQUIRY_CONFIG } from '../src/shared/config/customer-inquiry.config';
import {
  MESSAGE_IMPROVEMENT_SWITCHES_OFF,
  WHATSAPP_TEMPLATE_CONFIG,
  parseWhatsappTemplateConfig,
} from '../src/shared/config/whatsapp-template.config';
import { customerRecipientHash } from '../src/shared/messaging/change-request-messaging';
import { PhoneService } from '../src/shared/services/phone.service';

const h = creditUsageHarness();
const SHARED_PHONE = '700000000000001';
const SHARED_WABA = '700000000000002';
/** Meta sends the sender without a plus; orders store it with one. Fresh per test. */
let CUSTOMER = '';
let nextCustomer = 201100000000;
const freshCustomer = () => (CUSTOMER = String(nextCustomer++));
const OTHER_CUSTOMER = '+201222222222';
const HOUR = 3_600_000;
let nextNumber = 710000000000000;

const customers = new CustomerMessagesRepository(h.db);
const connections = new WhatsappConnectionsRepository(h.db as never);
const inquiries = new CustomerInquiriesRepository(h.db);
/** The store's tags per external order: Shopify's tagsAdd/tagsRemove semantics. */
const storeTags = new Map<string, Set<string>>();
const tagsOf = (externalOrderId: string) => {
  if (!storeTags.has(externalOrderId))
    storeTags.set(externalOrderId, new Set());
  return storeTags.get(externalOrderId)!;
};
/** Lets a test hold a tag write open, as a slow Shopify call would. */
let tagWriteGate: Promise<void> | null = null;
const shopify = {
  addOrderTag: jest.fn(async (_c: unknown, id: string, tag: string) => {
    if (tagWriteGate) await tagWriteGate;
    tagsOf(id).add(tag);
  }),
  removeOrderTags: jest.fn(async (_c: unknown, id: string, tags: string[]) => {
    if (tagWriteGate) await tagWriteGate;
    for (const tag of tags) tagsOf(id).delete(tag);
  }),
};
const queuedTries: OutcomeSyncRetry[] = [];
const syncs = new CommerceOutcomeSyncsRepository(h.db as never);
const tracker = new CommerceOutcomeSyncTracker(syncs, {
  scheduleRetry: (retry: OutcomeSyncRetry) => {
    queuedTries.push(retry);
    return Promise.resolve();
  },
} as never);
const registry = new CommerceOutcomeRegistryService(
  new OrdersRepository(h.db as never),
  [new ShopifyOutcomeAdapter(shopify as never)],
  tracker,
  undefined,
  inquiries,
);
const markers = new CustomerMessageMarkerService(inquiries, registry, tracker);
const outcomeWorker = new CommerceOutcomeSyncProcessor(
  syncs,
  registry,
  markers,
);
/** Runs every queued try, as the outcome-sync worker would. */
async function drainTries() {
  for (let run = 0; queuedTries.length && run < 50; run++) {
    const retry = queuedTries.shift()!;
    await outcomeWorker.process({
      id: `try-${run}`,
      name: COMMERCE_OUTCOME_SYNC_JOB,
      data: { syncId: retry.syncId, orgId: retry.orgId },
    } as never);
  }
  expect(queuedTries).toEqual([]);
}
const controller = new CustomerMessagesController(
  inquiries,
  new PhoneService(),
  new CustomerMessagesService(inquiries, markers),
  { availability: () => Promise.resolve(null) } as never,
);
const hub = { finalizeVerification: jest.fn().mockResolvedValue(undefined) };
const nudges = {
  enqueueUnresolvedReplyNudge: jest.fn().mockResolvedValue(undefined),
};
const serviceMessages = {
  recordUnresolvedReply: jest.fn().mockResolvedValue(undefined),
};
const handler = new WhatsAppWebhookService(
  new VerificationsRepository(h.db as never),
  hub as never,
  h.dispatches,
  undefined,
  {
    current: () => ({
      ...MESSAGE_IMPROVEMENT_SWITCHES_OFF,
      unresolvedReplyNudge: true,
    }),
  } as never,
  serviceMessages as never,
  nudges as never,
  undefined,
  undefined,
  customers,
);
const templates = { handleOrThrow: jest.fn().mockResolvedValue(undefined) };
const router = new MetaWebhookRoutingService(
  new ConfigService({
    WA_PHONE_NUMBER_ID: SHARED_PHONE,
    [WHATSAPP_TEMPLATE_CONFIG]: parseWhatsappTemplateConfig({
      WA_BUSINESS_ACCOUNT_ID: SHARED_WABA,
    }),
    [CUSTOMER_INQUIRY_CONFIG]: { windowDays: 7 },
  }),
  connections,
  customers,
  handler,
  templates as never,
  new ConnectionLifecycleService(
    connections,
    { requestHealth: jest.fn() } as never,
    { emit: jest.fn() },
  ),
  undefined,
  undefined,
  markers,
);
const jobs: { data: { eventId: string } }[] = [];
const durable = new MetaWebhookEventsService(
  {
    addBulk: (batch: typeof jobs) => {
      jobs.push(...batch);
      return Promise.resolve();
    },
  } as never,
  new MetaWebhookEventsRepository(h.db),
  handler,
  templates as never,
  router,
  customers,
);

type Store = Awaited<ReturnType<typeof store>>;
type Message = Record<string, unknown> & { id: string };

async function store(own: boolean) {
  const source = await h.merchant(3, 'shopify');
  if (!own)
    return {
      own,
      source,
      orgId: source.orgId,
      route: {
        orgId: null,
        connectionId: null,
        phoneNumberId: SHARED_PHONE,
        wabaId: SHARED_WABA,
      } as ReceivingNumber,
    };
  const connection = await connections.saveForOrg(source.orgId, {
    wabaId: String(nextNumber++),
    phoneNumberId: String(nextNumber++),
    displayPhoneNumber: '+201100000000',
    state: 'active',
    signupPath: 'coexistence',
    businessTokenEncrypted: 'v1:synthetic:only:ciphertext',
  });
  return {
    own,
    source,
    orgId: source.orgId,
    connection,
    route: {
      orgId: source.orgId,
      connectionId: connection.id,
      signupGeneration: connection.signupGeneration,
      phoneNumberId: connection.phoneNumberId,
      wabaId: connection.wabaId,
    } as ReceivingNumber,
  };
}

/** One order with an accepted confirmation (or other Akeed message) to the customer. */
async function order(
  s: Store,
  options: {
    acceptedAgo?: number;
    status?: 'sent' | 'confirmed';
    kind?: 'initial' | 'follow_up' | 'acknowledgment';
    recipient?: string;
    failed?: boolean;
    verification?: Awaited<ReturnType<typeof h.verification>>;
  } = {},
) {
  const input = options.verification ?? (await h.verification(s.source));
  if (!options.verification) {
    const [row] = await h.db
      .select({ orderId: verifications.orderId })
      .from(verifications)
      .where(eq(verifications.id, input.verificationId));
    await h.db
      .update(orders)
      .set({ customerPhone: `+${CUSTOMER}` })
      .where(eq(orders.id, row.orderId));
  }
  const kind = options.kind ?? 'initial';
  if (kind === 'acknowledgment')
    await h.db
      .update(integrations)
      .set({
        acknowledgmentEnabled: true,
        acknowledgmentEnabledAt: new Date(Date.now() - 10 * HOUR).toISOString(),
      })
      .where(eq(integrations.id, s.source.integrationId));
  const claim = await h.dispatches.claim({
    ...input,
    kind,
    ...(kind === 'acknowledgment'
      ? { repliedAt: new Date(Date.now() - HOUR).toISOString() }
      : {}),
    recipientHash: customerRecipientHash(options.recipient ?? CUSTOMER),
    ...(s.own
      ? {
          sender: {
            kind: 'merchant_own' as const,
            connectionId: s.route.connectionId!,
            reason: 'own_number' as const,
            units: 1 as const,
          },
        }
      : {}),
  });
  if (claim.outcome !== 'claimed') throw new Error(claim.outcome);
  const wamid = `wamid.out.${randomUUID()}`;
  const acceptedAt = new Date(
    Date.now() - (options.acceptedAgo ?? 10 * 60_000),
  ).toISOString();
  await h.db
    .update(verificationMessageDispatches)
    .set({
      providerMessageId: wamid,
      senderPhoneNumberId: s.route.phoneNumberId,
      state: 'accepted',
      acceptedAt,
      failedAt: options.failed ? acceptedAt : null,
      resolvedLanguage: 'ar',
    })
    .where(eq(verificationMessageDispatches.id, claim.dispatch.id));
  if (kind !== 'acknowledgment')
    await h.db
      .update(verifications)
      .set({ waMessageId: wamid, status: options.status ?? 'sent' })
      .where(eq(verifications.id, input.verificationId));
  return { ...input, wamid, dispatchId: claim.dispatch.id };
}

const text = (body: string, context?: string): Message => ({
  id: `wamid.in.${randomUUID()}`,
  type: 'text',
  from: CUSTOMER,
  timestamp: String(Math.floor(Date.now() / 1000)),
  text: { body },
  ...(context ? { context: { id: context } } : {}),
});

const envelope = (route: ReceivingNumber, message: Message) =>
  Buffer.from(
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: route.wabaId,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: route.phoneNumberId },
                messages: [message],
              },
            },
          ],
        },
      ],
    }),
  );

/** Signed intake, durable storage and the queued run, as in production. */
async function deliver(route: ReceivingNumber, message: Message) {
  await durable.accept(envelope(route, message));
  await new Promise((resolve) => setImmediate(resolve));
  for (const job of jobs.splice(0)) await durable.process(job.data.eventId);
  return message;
}

const viewer = (orgId: string) => ({
  orgId,
  userId: randomUUID(),
  role: 'viewer' as const,
  source: 'supabase' as const,
});
const shown = async (orgId: string, verificationId: string) =>
  (await controller.history(viewer(orgId), verificationId, {})).data.map(
    (item) => item.body,
  );
const unread = async (orgId: string) =>
  (await inquiries.summary(orgId)).unread_count;
const rows = (id: string) =>
  h.db
    .select()
    .from(customerMessages)
    .where(eq(customerMessages.providerMessageId, id));

describe('customer inquiry attribution through the Meta webhook pipeline', () => {
  beforeAll(async () => {
    await h.setup();
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation();
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => {
    jest.clearAllMocks();
    freshCustomer();
  });

  it.each([false, true])(
    'sends ordinary text to the latest send and a direct quote to its own order (own number %s)',
    async (own) => {
      const s = await store(own);
      const older = await order(s, {
        acceptedAgo: 2 * HOUR,
        status: 'confirmed',
      });
      const newer = await order(s);
      // Recency is the send, not the order: the newer send belongs to an older order.
      await h.db
        .update(orders)
        .set({ createdAt: new Date(Date.now() - 3 * 86400_000).toISOString() })
        .where(
          eq(
            orders.id,
            (
              await h.db
                .select({ orderId: verifications.orderId })
                .from(verifications)
                .where(eq(verifications.id, newer.verificationId))
            )[0].orderId,
          ),
        );
      await deliver(s.route, text('Where is my order?'));
      expect(await shown(s.orgId, newer.verificationId)).toEqual([
        'Where is my order?',
      ]);
      expect(await shown(s.orgId, older.verificationId)).toEqual([]);
      await deliver(s.route, text('About the first one', older.wamid));
      expect(await shown(s.orgId, older.verificationId)).toEqual([
        'About the first one',
      ]);
      expect(await inquiries.summary(s.orgId)).toMatchObject({
        unread_count: 2,
        unread_order_count: 2,
      });
      const counts = await inquiries.forList(s.orgId, [
        older.verificationId,
        newer.verificationId,
      ]);
      expect(counts.get(older.verificationId)).toMatchObject({
        count: 1,
        unread_count: 1,
      });
      const page = await controller.history(
        viewer(s.orgId),
        older.verificationId,
        {},
      );
      expect(page.reply).toMatchObject({ shared: !own });
      await controller.markRead(viewer(s.orgId), older.verificationId, {
        message_ids: page.data.map((item) => item.id),
      });
      expect(await unread(s.orgId)).toBe(1);
    },
  );

  it.each([false, true])(
    'keeps quotes of the customer’s own answer and earlier inquiries on their order (own number %s)',
    async (own) => {
      const s = await store(own);
      const older = await order(s, { acceptedAgo: 3 * HOUR });
      const tap = await deliver(s.route, {
        id: `wamid.in.${randomUUID()}`,
        type: 'button',
        from: CUSTOMER,
        timestamp: String(Math.floor(Date.now() / 1000)),
        context: { id: older.wamid },
        button: { payload: `confirm_${older.verificationId}`, text: 'Confirm' },
      });
      expect(hub.finalizeVerification).toHaveBeenCalledWith(
        older.verificationId,
        'confirmed',
      );
      const newer = await order(s);
      await deliver(s.route, text('Can I change the address?', tap.id));
      expect(await shown(s.orgId, older.verificationId)).toEqual([
        'Can I change the address?',
      ]);
      const first = await deliver(s.route, text('Is it shipped?'));
      await deliver(s.route, text('And the colour?', first.id));
      await deliver(
        s.route,
        text('Unknown quote', `wamid.unknown.${randomUUID()}`),
      );
      // Same-second messages have no defined display order; only the order they belong to matters.
      expect((await shown(s.orgId, newer.verificationId)).sort()).toEqual([
        'And the colour?',
        'Is it shipped?',
        'Unknown quote',
      ]);
      expect(await unread(s.orgId)).toBe(4);
    },
  );

  it('withholds shared-number text when two stores messaged the customer, unless it quotes one', async () => {
    const a = await store(false);
    const b = await store(false);
    const fromA = await order(a, { acceptedAgo: 5 * 86400_000 });
    const fromB = await order(b);
    const message = text('private-cross-store-question');
    const prepared = await router.prepare(envelope(a.route, message));
    expect(prepared.toString()).not.toContain('private-cross-store-question');
    expect(prepared.toString()).not.toContain(CUSTOMER);
    await deliver(a.route, message);
    expect(await rows(message.id)).toEqual([]);
    expect(await unread(a.orgId)).toBe(0);
    expect(await unread(b.orgId)).toBe(0);
    await deliver(a.route, text('About store A', fromA.wamid));
    expect(await shown(a.orgId, fromA.verificationId)).toEqual([
      'About store A',
    ]);
    expect(await shown(b.orgId, fromB.verificationId)).toEqual([]);
  });

  it('keeps own-number text in its store when another store messaged the customer from the shared number', async () => {
    const own = await store(true);
    const shared = await store(false);
    const mine = await order(own, { acceptedAgo: 2 * HOUR });
    await order(shared);
    await deliver(own.route, text('Own number question'));
    expect(await shown(own.orgId, mine.verificationId)).toEqual([
      'Own number question',
    ]);
    expect(await unread(shared.orgId)).toBe(0);
  });

  it.each([false, true])(
    'names the order of a quoted acknowledgment even when a newer order exists (own number %s)',
    async (own) => {
      const s = await store(own);
      const older = await order(s, {
        acceptedAgo: 3 * HOUR,
        status: 'confirmed',
      });
      const ack = await order(s, {
        kind: 'acknowledgment',
        verification: older,
        acceptedAgo: 2 * HOUR,
      });
      const newer = await order(s);
      await deliver(s.route, text('Thanks, when does it ship?', ack.wamid));
      expect(await shown(s.orgId, older.verificationId)).toEqual([
        'Thanks, when does it ship?',
      ]);
      expect(await shown(s.orgId, newer.verificationId)).toEqual([]);
    },
  );

  it.each([false, true])(
    'withholds invalid, expired, failed and anonymous attribution without falling back (own number %s)',
    async (own) => {
      const s = await store(own);
      const valid = await order(s);
      const elsewhere = await order(s, {
        acceptedAgo: HOUR,
        recipient: OTHER_CUSTOMER,
      });
      await deliver(
        s.route,
        text('Quote of another customer', elsewhere.wamid),
      );
      await deliver(s.route, {
        ...text('No phone'),
        from: undefined,
        from_user_id: 'bsuid',
      } as Message);
      expect(await shown(s.orgId, valid.verificationId)).toEqual([]);
      expect(await unread(s.orgId)).toBe(0);

      freshCustomer();
      const expired = await store(own);
      await order(expired, { acceptedAgo: 8 * 86400_000 });
      await deliver(expired.route, text('Too late'));
      expect(await unread(expired.orgId)).toBe(0);

      freshCustomer();
      const failed = await store(own);
      await order(failed, { failed: true });
      await deliver(failed.route, text('Failed send'));
      expect(await unread(failed.orgId)).toBe(0);
    },
  );

  it('rejects another store’s confirmation quoted on an owned number', async () => {
    const own = await store(true);
    const other = await store(false);
    await order(own);
    const foreign = await order(other);
    const message = await deliver(
      own.route,
      text('Foreign quote', foreign.wamid),
    );
    expect(await rows(message.id)).toEqual([]);
    expect(await unread(own.orgId)).toBe(0);
    expect(await unread(other.orgId)).toBe(0);
  });

  it('keeps the first decision across duplicate deliveries and retries', async () => {
    const s = await store(false);
    const first = await order(s, { acceptedAgo: HOUR });
    const message = text('Asked once');
    await deliver(s.route, message);
    const newest = await order(s);
    await deliver(s.route, message);
    await router.process(await router.prepare(envelope(s.route, message)), {
      isRetry: true,
    });
    expect(await rows(message.id)).toHaveLength(1);
    expect(await shown(s.orgId, first.verificationId)).toEqual(['Asked once']);
    expect(await shown(s.orgId, newest.verificationId)).toEqual([]);
    expect(await inquiries.summary(s.orgId)).toMatchObject({
      unread_count: 1,
      unread_order_count: 1,
    });
  });

  it('keeps answers, own-number phone binding and the unresolved nudge working', async () => {
    const own = await store(true);
    const pending = await order(own);
    await deliver(own.route, text('yes'));
    expect(hub.finalizeVerification).toHaveBeenCalledWith(
      pending.verificationId,
      'confirmed',
    );
    expect(await unread(own.orgId)).toBe(0);

    const shared = await store(false);
    const open = await order(shared);
    await deliver(shared.route, text('Is cash accepted?', open.wamid));
    expect(nudges.enqueueUnresolvedReplyNudge).toHaveBeenCalledWith(
      expect.objectContaining({ verificationId: open.verificationId }),
    );
    expect(await shown(shared.orgId, open.verificationId)).toEqual([
      'Is cash accepted?',
    ]);
    expect(hub.finalizeVerification).toHaveBeenCalledTimes(1);
  });
});

/** One disposable schema serves both suites; it is set up by the first. */
afterAll(() => h.teardown());

describe('unread customer message tag on the Shopify order', () => {
  beforeAll(() => {
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation();
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => {
    jest.clearAllMocks();
    freshCustomer();
    queuedTries.splice(0);
  });

  /** A Shopify store with a confirmation sent, and a merchant tag on the order. */
  async function shopifyOrder() {
    const s = await store(true);
    await h.db
      .update(integrations)
      .set({
        platformStoreUrl: `synthetic-${s.source.integrationId}.myshopify.com`,
        accessToken: 'synthetic-token',
      })
      .where(eq(integrations.id, s.source.integrationId));
    const sent = await order(s);
    const [row] = await h.db
      .select({ id: orders.id, externalOrderId: orders.externalOrderId })
      .from(orders)
      .innerJoin(verifications, eq(verifications.orderId, orders.id))
      .where(eq(verifications.id, sent.verificationId));
    tagsOf(row.externalOrderId).add('Merchant: VIP');
    return { s, sent, orderId: row.id, tags: tagsOf(row.externalOrderId) };
  }
  const read = async (
    s: Store,
    verificationId: string,
    ...messages: Message[]
  ) => {
    const ids: string[] = [];
    for (const message of messages) ids.push((await rows(message.id))[0].id);
    await controller.markRead(viewer(s.orgId), verificationId, {
      message_ids: ids,
    });
  };
  const markerRow = async (orderId: string) =>
    (
      await h.db
        .select()
        .from(commerceOutcomeSyncs)
        .where(
          and(
            eq(commerceOutcomeSyncs.orderId, orderId),
            eq(commerceOutcomeSyncs.action, 'customer_message_reconciliation'),
          ),
        )
    )[0];

  it('follows the unread count and keeps the merchant tags', async () => {
    const { s, sent, orderId, tags } = await shopifyOrder();
    const first = await deliver(s.route, text('Where is my order?'));
    await drainTries();
    expect([...tags].sort()).toEqual([CUSTOMER_MESSAGE_TAG, 'Merchant: VIP']);

    const second = await deliver(s.route, text('Any news?'));
    await drainTries();
    await read(s, sent.verificationId, first);
    await drainTries();
    expect(tags.has(CUSTOMER_MESSAGE_TAG)).toBe(true);

    await read(s, sent.verificationId, second);
    await drainTries();
    expect([...tags]).toEqual(['Merchant: VIP']);

    await deliver(s.route, text('Hello again'));
    await drainTries();
    expect([...tags].sort()).toEqual([CUSTOMER_MESSAGE_TAG, 'Merchant: VIP']);
    expect(await markerRow(orderId)).toMatchObject({
      state: 'succeeded',
      desiredRevision: 'unread',
    });
  });

  it('writes nothing again when a repeat finds the store already current', async () => {
    const { s } = await shopifyOrder();
    await deliver(s.route, text('Where is my order?'));
    await drainTries();
    shopify.addOrderTag.mockClear();
    await deliver(s.route, text('Still waiting'));
    await drainTries();
    expect(shopify.addOrderTag).not.toHaveBeenCalled();
  });

  it('ends on the latest state when a read lands during a tag write', async () => {
    const { s, sent, tags } = await shopifyOrder();
    let release!: () => void;
    tagWriteGate = new Promise((resolve) => (release = resolve));
    const message = await deliver(s.route, text('Where is my order?'));
    const slow = drainTries();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The add is in flight; the merchant reads meanwhile.
    await h.db
      .update(customerMessages)
      .set({ merchantReadAt: new Date().toISOString() })
      .where(eq(customerMessages.providerMessageId, message.id));
    // Its own request meets the busy lease and queues a follow-up.
    await markers.request(s.orgId, [sent.verificationId], 'read');
    tagWriteGate = null;
    release();
    await slow;
    await drainTries();
    expect([...tags]).toEqual(['Merchant: VIP']);
  });

  it('backfills existing unread orders and removes the tag after expiry', async () => {
    const { s, orderId, tags } = await shopifyOrder();
    const message = await deliver(s.route, text('Where is my order?'));
    // As before this release: the message exists, the store never heard of it.
    queuedTries.splice(0);
    tags.delete(CUSTOMER_MESSAGE_TAG);
    await h.db
      .delete(commerceOutcomeSyncs)
      .where(eq(commerceOutcomeSyncs.orderId, orderId));

    await markers.sweep();
    await drainTries();
    expect(tags.has(CUSTOMER_MESSAGE_TAG)).toBe(true);

    await h.db
      .update(customerMessages)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(customerMessages.providerMessageId, message.id));
    await h.db
      .update(commerceOutcomeSyncs)
      .set({ updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() })
      .where(eq(commerceOutcomeSyncs.orderId, orderId));
    await markers.sweep();
    await drainTries();
    expect([...tags]).toEqual(['Merchant: VIP']);
    expect(await markerRow(orderId)).toMatchObject({
      state: 'succeeded',
      desiredRevision: 'read',
    });
  });

  it('leaves stores that cannot carry the tag alone', async () => {
    const { s, orderId, tags } = await shopifyOrder();
    await deliver(s.route, text('Where is my order?'));
    queuedTries.splice(0);
    tags.delete(CUSTOMER_MESSAGE_TAG);
    await h.db
      .delete(commerceOutcomeSyncs)
      .where(eq(commerceOutcomeSyncs.orderId, orderId));
    await h.db
      .update(integrations)
      .set({ platformType: 'woocommerce' })
      .where(eq(integrations.id, s.source.integrationId));
    await markers.sweep();
    await drainTries();
    expect(tags.has(CUSTOMER_MESSAGE_TAG)).toBe(false);
    expect(await markerRow(orderId)).toBeUndefined();
  });
});
