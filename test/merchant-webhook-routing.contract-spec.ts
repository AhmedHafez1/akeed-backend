import { CustomerInquiriesRepository } from '../src/infrastructure/database/repositories/customer-inquiries.repository';
import { CustomerMessagesController } from '../src/modules/verifications/customer-messages.controller';
import { CustomerMessagesService } from '../src/modules/verifications/customer-messages.service';
import { PhoneService } from '../src/shared/services/phone.service';
import { customerRecipientHash } from '../src/shared/messaging/change-request-messaging';
import {
  integrations,
  orders,
  verificationMessageDispatches,
} from '../src/infrastructure/database/schema';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { eq, sql } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import {
  CustomerMessagesRepository,
  type ReceivingNumber,
} from '../src/infrastructure/database/repositories/customer-messages.repository';
import {
  WhatsappConnectionsRepository,
  WhatsappAccountInUseError,
} from '../src/infrastructure/database/repositories/whatsapp-connections.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { VerificationsRepository } from '../src/infrastructure/database/repositories/verifications.repository';
import {
  customerMessages,
  verifications,
  whatsappConnections,
  verificationSenderAttempts,
  metaWebhookEvents,
} from '../src/infrastructure/database/schema';
import { ConnectionLifecycleService } from '../src/modules/whatsapp-sender/connection-lifecycle.service';
import { MetaWebhookRoutingService } from '../src/infrastructure/spokes/meta/meta-webhook-routing.service';
import { WhatsAppWebhookService } from '../src/infrastructure/spokes/meta/whatsapp.webhook.service';
import {
  WHATSAPP_TEMPLATE_CONFIG,
  parseWhatsappTemplateConfig,
} from '../src/shared/config/whatsapp-template.config';

const h = creditUsageHarness();
const customers = new CustomerMessagesRepository(h.db);
const connections = new WhatsappConnectionsRepository(h.db as never);
let nextNumber = 700000000000000;
const phone = '+201000000000';

async function fixture() {
  const source = await h.merchant(3, 'shopify');
  const input = await h.verification(source);
  const connection = await connections.saveForOrg(source.orgId, {
    wabaId: String(nextNumber++),
    phoneNumberId: String(nextNumber++),
    displayPhoneNumber: phone,
    state: 'active',
    signupPath: 'coexistence',
    businessTokenEncrypted: 'v1:synthetic:only:ciphertext',
  });
  const quotedId = `wamid.${randomUUID()}`;
  await h.db
    .update(verifications)
    .set({ waMessageId: quotedId, status: 'sent' })
    .where(eq(verifications.id, input.verificationId));
  const route: ReceivingNumber = {
    orgId: source.orgId,
    connectionId: connection.id,
    wabaId: connection.wabaId,
    phoneNumberId: connection.phoneNumberId,
  };
  return { source, input, connection, route, quotedId };
}
const incoming = (body = 'hello-private') => ({
  id: `incoming.${randomUUID()}`,
  type: 'text',
  from: phone,
  text: { body },
});
const event = (
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  offset = 1000,
) => ({
  orgId: f.source.orgId,
  connectionId: f.connection.id,
  generation: f.connection.signupGeneration,
  occurredAt: new Date(Date.now() + offset).toISOString(),
  eventKey: randomUUID(),
  event: name,
  reason: name,
});

describe('merchant webhook routing PostgreSQL contract', () => {
  beforeAll(() => h.setup());
  afterAll(() => h.teardown());

  const inquiries = new CustomerInquiriesRepository(h.db);
  const controller = new CustomerMessagesController(
    inquiries,
    new PhoneService(),
    new CustomerMessagesService(inquiries),
    { availability: () => Promise.resolve(null) } as never,
  );
  async function inquiryFixture(
    own = false,
    kind: 'initial' | 'acknowledgment' | 'follow_up' = 'initial',
  ) {
    const f = await fixture();
    const { orgId } = f.source;
    const { verificationId } = f.input;
    const user = {
      orgId,
      userId: randomUUID(),
      role: 'viewer' as const,
      source: 'supabase' as const,
    };
    const route: ReceivingNumber = own
      ? { ...f.route, signupGeneration: f.connection.signupGeneration }
      : {
          orgId: null,
          connectionId: null,
          phoneNumberId: '80000',
          wabaId: '90000',
        };
    if (kind === 'acknowledgment')
      await h.db
        .update(integrations)
        .set({
          acknowledgmentEnabled: true,
          acknowledgmentEnabledAt: new Date(Date.now() - 1000).toISOString(),
        })
        .where(eq(integrations.id, f.source.integrationId));
    const dispatch = await h.dispatches.claim({
      ...f.input,
      ...(kind === 'acknowledgment'
        ? { repliedAt: new Date().toISOString() }
        : {}),
      kind,
      recipientHash: customerRecipientHash(phone),
      ...(own
        ? {
            sender: {
              kind: 'merchant_own' as const,
              connectionId: f.connection.id,
              reason: 'own_number' as const,
              units: 1 as const,
            },
          }
        : {}),
    });
    if (dispatch.outcome !== 'claimed') throw new Error(dispatch.outcome);
    await h.db
      .update(verificationMessageDispatches)
      .set({
        providerMessageId: f.quotedId,
        senderPhoneNumberId: route.phoneNumberId,
        state: 'accepted',
        resolvedLanguage: 'ar',
      })
      .where(eq(verificationMessageDispatches.id, dispatch.dispatch.id));
    const quote = (body = 'When will it arrive?') => ({
      ...incoming(body),
      timestamp: String(Math.floor(Date.now() / 1000)),
      context: { id: f.quotedId },
    });
    return {
      ...f,
      route,
      quote,
      user,
      orgId,
      verificationId,
      dispatchId: dispatch.dispatch.id,
    };
  }

  it.each([true, false])(
    'deduplicates verified text and acknowledges only displayed IDs (owned %s)',
    async (own) => {
      const f = await inquiryFixture(own);
      const other = await inquiryFixture();
      const first = f.quote();
      await Promise.all([
        customers.admit(f.route, first),
        customers.admit(f.route, first),
      ]);
      await customers.admit(other.route, other.quote());
      expect(await inquiries.summary(f.orgId)).toMatchObject({
        unread_count: 1,
        unread_order_count: 1,
      });
      const page = await controller.history(f.user, f.verificationId, {});
      expect(page.reply).toMatchObject({ phone, language: 'ar', shared: !own });
      expect(page.data).toHaveLength(1);
      const ids = page.data.map((item) => item.id);
      await customers.admit(f.route, f.quote('Another question'));
      await expect(
        controller.history(other.user, f.verificationId, {}),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        controller.markRead(other.user, f.verificationId, { message_ids: ids }),
      ).rejects.toMatchObject({ status: 404 });
      await controller.markRead(other.user, other.verificationId, {
        message_ids: ids,
      });
      expect((await inquiries.summary(f.orgId)).unread_count).toBe(2);
      await Promise.all(
        [1, 2].map(() =>
          controller.markRead(f.user, f.verificationId, { message_ids: ids }),
        ),
      );
      await customers.admit(f.route, first);
      expect((await inquiries.summary(f.orgId)).unread_count).toBe(1);
      expect((await inquiries.summary(other.orgId)).unread_count).toBe(1);
      expect(
        (await inquiries.forList(f.orgId, [f.verificationId])).get(
          f.verificationId,
        ),
      ).toMatchObject({ count: 2, unread_count: 1 });
      const latest = await controller.history(f.user, f.verificationId, {
        limit: 1,
      });
      const earlier = await controller.history(f.user, f.verificationId, {
        limit: 1,
        cursor: latest.next_cursor!,
      });
      expect(earlier.data[0].id).not.toBe(latest.data[0].id);
      expect(
        (await inquiries.page(f.orgId, 'unread', 30, undefined, '20100')).total,
      ).toBe(1);
      const unread = await inquiries.page(f.orgId, 'unread', 30);
      const after = await inquiries.page(
        f.orgId,
        'unread',
        30,
        unread.items[0],
        undefined,
        false,
      );
      expect(after.items).toEqual([]);
      await controller.markRead(f.user, f.verificationId, {
        message_ids: [latest.data[0].id, earlier.data[0].id],
      });
      expect((await inquiries.page(f.orgId, 'unread', 30)).total).toBe(0);
      expect((await inquiries.page(f.orgId, 'any', 30)).total).toBe(1);
    },
  );

  it('only admits quotes of confirmations and reminders, keeping exports scoped to matched senders', async () => {
    const other = await inquiryFixture(false, 'acknowledgment');
    await customers.admit(other.route, other.quote('Ignored'));
    expect((await inquiries.summary(other.orgId)).unread_count).toBe(0);
    const f = await inquiryFixture(true, 'follow_up');
    const request = f.quote('Delivery tomorrow?');
    const router = new MetaWebhookRoutingService(
      new ConfigService({
        [WHATSAPP_TEMPLATE_CONFIG]: parseWhatsappTemplateConfig({}),
      }),
      connections,
      customers,
      {} as never,
      {} as never,
      {} as never,
    );
    await router.prepare(
      Buffer.from(
        JSON.stringify({
          entry: [
            {
              id: f.route.wabaId,
              changes: [
                {
                  field: 'messages',
                  value: {
                    metadata: { phone_number_id: f.route.phoneNumberId },
                    messages: [request],
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(
      (await controller.history(f.user, f.verificationId, {})).data,
    ).toMatchObject([{ body: 'Delivery tomorrow?' }]);
    const matches = await new OrdersRepository(
      h.db as never,
    ).findShopifyCustomerOrders(f.orgId, f.source.integrationId, {
      phones: [phone],
      externalOrderIds: [],
    });
    expect(matches.flatMap((order) => order.customerInquiries)).toMatchObject([
      { body: 'Delivery tomorrow?' },
    ]);
  });

  it('refuses messages without identity, accepted sources, correct generation and exact context', async () => {
    const f = await inquiryFixture(true);
    for (const message of [
      f.quote('yes'),
      f.quote('لا'),
      { ...f.quote(), from: '+201234567890' },
      { ...f.quote(), from: undefined },
      { ...f.quote(), type: 'audio' },
      { ...f.quote(), timestamp: 'invalid' },
    ])
      await customers.admit(f.route, message);
    const stale = f.quote();
    await customers.admit({ ...f.route, signupGeneration: 99 }, stale);
    await customers.admit(f.route, stale);
    await customers.admit({ ...f.route, wabaId: 'other' }, f.quote());
    await customers.admit({ ...f.route, phoneNumberId: 'other' }, f.quote());
    await customers.admit(
      { ...f.route, orgId: null, connectionId: null },
      f.quote(),
    );
    await h.db
      .update(verificationMessageDispatches)
      .set({ state: 'sending' })
      .where(eq(verificationMessageDispatches.id, f.dispatchId));
    await customers.admit(f.route, f.quote());
    expect((await inquiries.summary(f.orgId)).unread_count).toBe(0);
    // Without a quote, only a successful send can name the order.
    await customers.admit(f.route, { ...f.quote(), context: undefined });
    expect((await inquiries.summary(f.orgId)).unread_count).toBe(0);
    await h.db
      .update(verificationMessageDispatches)
      .set({ state: 'accepted', acceptedAt: new Date().toISOString() })
      .where(eq(verificationMessageDispatches.id, f.dispatchId));
    await customers.admit(f.route, { ...f.quote(), context: undefined });
    expect((await inquiries.summary(f.orgId)).unread_count).toBe(1);
  });

  it('keeps completed orders discoverable, withholds a changed contact and enforces expiry and erasure before purge', async () => {
    const f = await inquiryFixture();
    const [v] = await h.db
      .update(verifications)
      .set({ status: 'confirmed', createdAt: '2020-01-01T00:00:00Z' })
      .where(eq(verifications.id, f.verificationId))
      .returning();
    const msg = f.quote();
    await customers.admit(f.route, msg);
    expect((await inquiries.page(f.orgId, 'unread', 20)).items[0].id).toBe(
      v.id,
    );
    await h.db
      .update(orders)
      .set({ customerPhone: '+201111111111' })
      .where(eq(orders.id, v.orderId));
    expect((await controller.history(f.user, v.id, {})).reply).toBeNull();
    await h.db
      .update(customerMessages)
      .set({ expiresAt: '2020-01-01T00:00:00Z' })
      .where(eq(customerMessages.providerMessageId, msg.id));
    expect((await inquiries.summary(f.orgId)).unread_count).toBe(0);
    await customers.purge();
    const fresh = f.quote();
    await customers.admit(f.route, fresh);
    await new OrdersRepository(h.db as never).redactShopifyCustomer(
      f.orgId,
      f.source.integrationId,
      { phones: ['+201111111111'], externalOrderIds: [] },
    );
    expect((await customers.admit(f.route, fresh)).allowed).toBe(false);
    expect((await controller.history(f.user, v.id, {})).data).toEqual([]);
  });

  it('admits a quote and a username without a phone, retaining its scoped identity', async () => {
    const f = await fixture();
    const message = {
      ...incoming(),
      from: undefined,
      from_user_id: 'synthetic-bsuid',
      context: { id: f.quotedId },
    };
    expect(await customers.admit(f.route, message)).toMatchObject({
      allowed: true,
      retainText: true,
      verificationId: f.input.verificationId,
    });
    expect(
      await h.db
        .select()
        .from(customerMessages)
        .where(eq(customerMessages.providerMessageId, message.id)),
    ).toEqual([
      expect.objectContaining({
        orgId: f.source.orgId,
        customerPhone: null,
        customerUserId: 'synthetic-bsuid',
        body: 'hello-private',
      }),
    ]);
    expect(
      await customers.admit(f.route, {
        ...incoming(),
        from: undefined,
        from_user_id: 'username-no-quote',
      }),
    ).toMatchObject({ retainText: false, verificationId: null });
  });

  it('rejects another merchant’s quoted or button verification even with a matching phone', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(
      await customers.admit(a.route, {
        ...incoming('yes'),
        context: { id: b.quotedId },
      }),
    ).toMatchObject({ allowed: false, reason: 'foreign_verification' });
    expect(
      await customers.admit(a.route, {
        ...incoming('yes'),
        button: { payload: `confirm_${b.input.verificationId}` },
      }),
    ).toMatchObject({ allowed: false });
    expect(
      await customers.admit(a.route, {
        ...incoming('yes'),
        context: { id: b.quotedId },
        button: { payload: `confirm_${a.input.verificationId}` },
      }),
    ).toMatchObject({ allowed: false });
  });

  it('binds an unquoted answer to one open verification and keeps it after the answer is saved', async () => {
    const f = await fixture();
    const message = incoming('yes');
    expect(await customers.admit(f.route, message)).toMatchObject({
      verificationId: f.input.verificationId,
    });
    await h.db
      .update(verifications)
      .set({ status: 'confirmed', confirmationSource: 'customer' })
      .where(eq(verifications.id, f.input.verificationId));
    expect(await customers.admit(f.route, message)).toMatchObject({
      verificationId: f.input.verificationId,
    });
    expect(
      (
        await h.db
          .select()
          .from(customerMessages)
          .where(eq(customerMessages.providerMessageId, message.id))
      ).length,
    ).toBe(1);
  });

  it('never changes an ambiguous phone answer into a different order on replay', async () => {
    const f = await fixture();
    const other = await h.verification(f.source);
    const message = incoming('no');
    await h.db
      .update(verifications)
      .set({ status: 'sent' })
      .where(eq(verifications.id, other.verificationId));
    expect(await customers.admit(f.route, message)).toMatchObject({
      verificationId: null,
      retainText: true,
    });
    await h.db
      .update(verifications)
      .set({ status: 'confirmed' })
      .where(eq(verifications.id, other.verificationId));
    expect(await customers.admit(f.route, message)).toMatchObject({
      verificationId: null,
    });
  });

  it('never uses phone matching on the shared number', async () => {
    const f = await fixture();
    expect(
      await customers.admit(
        { ...f.route, orgId: null, connectionId: null },
        incoming('yes'),
      ),
    ).toMatchObject({ retainText: false, verificationId: null });
    expect(
      await customers.admit(
        { ...f.route, orgId: null, connectionId: null },
        { ...incoming(), context: { id: f.quotedId } },
      ),
    ).toMatchObject({
      retainText: true,
      verificationId: f.input.verificationId,
    });
  });

  it('drops unrelated and expired content, with a 30-day cutoff and 90-day expiry', async () => {
    const f = await fixture();
    const message = incoming();
    await h.client`UPDATE orders SET created_at = now() - interval '31 days' WHERE org_id = ${f.source.orgId}`;
    expect(await customers.admit(f.route, message)).toMatchObject({
      retainText: false,
      verificationId: null,
    });
    expect(
      await customers.admit(f.route, {
        ...message,
        context: { id: f.quotedId },
        timestamp: String(Math.floor(Date.now() / 1000) - 91 * 86400),
      }),
    ).toMatchObject({ allowed: false, reason: 'expired_message' });
    const quoted = { ...incoming(), context: { id: f.quotedId } };
    await customers.admit(f.route, quoted);
    const [row] = await h.db
      .select()
      .from(customerMessages)
      .where(eq(customerMessages.providerMessageId, quoted.id));
    expect(
      new Date(row.expiresAt).getTime() - new Date(row.receivedAt).getTime(),
    ).toBe(90 * 86400_000);
    await h.db
      .update(customerMessages)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(customerMessages.id, row.id));
    expect(await customers.purge()).toBe(1);
  });

  it('resolves quoted older physical attempts and validates their historical receiving number after replacement', async () => {
    const f = await fixture();
    const claim = await h.dispatches.claim({
      ...f.input,
      sender: {
        kind: 'merchant_own',
        connectionId: f.connection.id,
        reason: 'own_number',
        units: 1,
      },
    });
    if (claim.outcome !== 'claimed') throw new Error(claim.outcome);
    const attemptId = randomUUID();
    const oldWamid = `wamid.old.${randomUUID()}`;
    await h.db.insert(verificationSenderAttempts).values({
      id: attemptId,
      orgId: f.source.orgId,
      dispatchId: claim.dispatch.id,
      attemptNumber: 0,
      claimToken: randomUUID(),
      state: 'accepted',
      connectionId: f.connection.id,
      signupGeneration: 1,
      phoneNumberId: f.connection.phoneNumberId,
      wabaId: f.connection.wabaId,
      providerMessageId: oldWamid,
      leaseUntil: new Date(Date.now() + 60000).toISOString(),
    });
    await connections.markDisconnected(f.source.orgId, 'removed');
    expect(await customers.findQuoted(oldWamid)).toMatchObject({
      id: f.input.verificationId,
      orgId: f.source.orgId,
    });
    expect(
      await customers.receiptReceiverMatches(
        { id: oldWamid },
        f.connection.phoneNumberId,
        f.connection.wabaId,
        null,
      ),
    ).toBe(true);
    expect(
      await customers.receiptReceiverMatches(
        { id: oldWamid },
        'wrong-phone',
        f.connection.wabaId,
        f.route,
      ),
    ).toBe(false);
    expect(
      await customers.receiptReceiverMatches(
        { id: oldWamid },
        f.connection.phoneNumberId,
        'wrong-waba',
        f.route,
      ),
    ).toBe(false);
  });

  it.each(['PARTNER_REMOVED', 'PARTNER_APP_UNINSTALLED', 'ACCOUNT_DELETED'])(
    '%s disconnects atomically and never permits an account event to resurrect credentials',
    async (name) => {
      const f = await fixture();
      const applied = await connections.applyLifecycle(event(f, name));
      expect(applied).toMatchObject({
        state: 'disconnected',
        businessTokenEncrypted: null,
        registrationPinEncrypted: null,
      });
      expect(
        await connections.applyLifecycle(event(f, 'ACCOUNT_RECONNECTED', 2000)),
      ).toBeNull();
      expect((await connections.findByOrg(f.source.orgId))?.state).toBe(
        'disconnected',
      );
    },
  );

  it.each(['ACCOUNT_RESTRICTION', 'ACCOUNT_VIOLATION', 'DISABLED_UPDATE'])(
    '%s degrades and fences an in-progress health check',
    async (name) => {
      const f = await fixture();
      const claim = await connections.claimHealth(
        f.source.orgId,
        f.connection.id,
        1,
      );
      expect(claim).not.toBeNull();
      expect(await connections.applyLifecycle(event(f, name))).toMatchObject({
        state: 'active',
        degradedClass: 'restricted',
      });
      expect(
        await connections.completeHealth(claim, { status: 'AVAILABLE' }),
      ).toBeNull();
    },
  );

  it('offboards, reconnects through verifying and resumes once health says it can send', async () => {
    const f = await fixture();
    expect(
      await connections.applyLifecycle(event(f, 'ACCOUNT_OFFBOARDED')),
    ).toMatchObject({
      state: 'offboarded',
      businessTokenEncrypted: f.connection.businessTokenEncrypted,
    });
    expect(
      await connections.applyLifecycle(event(f, 'ACCOUNT_RECONNECTED', 2000)),
    ).toMatchObject({ state: 'verifying' });
    let claim = await connections.claimHealth(
      f.source.orgId,
      f.connection.id,
      1,
    );
    expect(
      await connections.completeHealth(claim, { status: 'BLOCKED' }),
    ).toMatchObject({ state: 'verifying' });
    await connections.requestHealth(f.source.orgId, f.connection.id, 1);
    claim = await connections.claimHealth(f.source.orgId, f.connection.id, 1);
    // LIMITED can send: it clears the restriction BLOCKED left behind.
    expect(
      await connections.completeHealth(claim, { status: 'LIMITED' }),
    ).toMatchObject({ state: 'active', degradedClass: null });
  });

  it('rejects duplicate, older and superseded-generation lifecycle work', async () => {
    const f = await fixture();
    const first = event(f, 'ACCOUNT_OFFBOARDED', 5000);
    expect(await connections.applyLifecycle(first)).not.toBeNull();
    expect(await connections.applyLifecycle(first)).toBeNull();
    expect(
      await connections.applyLifecycle(event(f, 'ACCOUNT_RECONNECTED', 1000)),
    ).toBeNull();
    expect(
      await connections.applyLifecycle({
        ...event(f, 'ACCOUNT_RECONNECTED', 6000),
        generation: 0,
      }),
    ).toBeNull();
  });

  it('makes one account owner win concurrent signup for different numbers', async () => {
    const a = await h.merchant();
    const b = await h.merchant();
    const wabaId = String(nextNumber++);
    const input = {
      wabaId,
      phoneNumberId: String(nextNumber++),
      displayPhoneNumber: phone,
      signupPath: 'coexistence' as const,
      businessTokenEncrypted: 'v1:synthetic:only:ciphertext',
    };
    const results = await Promise.allSettled([
      connections.saveSignupForOrg(a.orgId, input),
      connections.saveSignupForOrg(b.orgId, {
        ...input,
        phoneNumberId: String(nextNumber++),
      }),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 'rejected')?.reason,
    ).toBeInstanceOf(WhatsappAccountInUseError);
  });

  it('blocks reconnect and account takeover during cleanup, then recovers an expired lease', async () => {
    const f = await fixture();
    const old = await connections.beginDisconnect(f.source.orgId);
    expect(old?.businessTokenEncrypted).toBeTruthy();
    expect(await connections.findByOrg(f.source.orgId)).toMatchObject({
      state: 'disconnected',
      businessTokenEncrypted: null,
    });
    const signup = {
      wabaId: f.connection.wabaId,
      phoneNumberId: f.connection.phoneNumberId,
      signupPath: 'coexistence' as const,
      displayPhoneNumber: phone,
      businessTokenEncrypted: 'v1:synthetic:only:ciphertext',
    };
    expect(await connections.saveSignupForOrg(f.source.orgId, signup)).toEqual({
      saved: false,
      reason: 'connection_exists',
    });
    const other = await h.merchant();
    await expect(
      connections.saveSignupForOrg(other.orgId, {
        ...signup,
        phoneNumberId: String(nextNumber++),
      }),
    ).rejects.toBeInstanceOf(WhatsappAccountInUseError);
    await h.db
      .update(whatsappConnections)
      .set({ disconnectCleanupUntil: sql`now() - interval '1 second'` })
      .where(eq(whatsappConnections.id, f.connection.id));
    const saved = await connections.saveSignupForOrg(f.source.orgId, signup);
    expect(saved.saved).toBe(true);
    await connections.finishDisconnect(
      f.source.orgId,
      f.connection.id,
      1,
      'succeeded',
    );
    expect((await connections.findByOrg(f.source.orgId))?.state).toBe(
      'connecting',
    );
  });

  it('redacts text and retained webhook content without affecting another tenant, and refuses replay', async () => {
    const f = await fixture();
    const other = await fixture();
    const message = { ...incoming(), context: { id: f.quotedId } };
    const otherMessage = { ...incoming(), context: { id: other.quotedId } };
    await customers.admit(f.route, message);
    await customers.admit(other.route, otherMessage);
    const payload = JSON.stringify({
      entry: [
        {
          id: f.connection.wabaId,
          changes: [{ field: 'messages', value: { messages: [message] } }],
        },
      ],
    });
    await h.db
      .insert(metaWebhookEvents)
      .values({ dedupeHash: randomUUID(), field: 'messages', payload });
    await new OrdersRepository(h.db as never).redactShopifyCustomer(
      f.source.orgId,
      f.source.integrationId,
      { phones: [phone], externalOrderIds: [] },
    );
    expect(
      (
        await h.db
          .select()
          .from(customerMessages)
          .where(eq(customerMessages.providerMessageId, message.id))
      )[0],
    ).toMatchObject({
      body: null,
      customerPhone: null,
      customerUserId: null,
    });
    expect(
      (
        await h.db
          .select()
          .from(metaWebhookEvents)
          .where(eq(metaWebhookEvents.payload, payload))
      ).length,
    ).toBe(0);
    expect(await customers.admit(f.route, message)).toMatchObject({
      allowed: false,
    });
    expect(
      (
        await h.db
          .select()
          .from(customerMessages)
          .where(eq(customerMessages.providerMessageId, otherMessage.id))
      )[0].body,
    ).toBe('hello-private');
  });

  it('runs the real router and reply handler with tenant isolation and retry completion', async () => {
    const f = await fixture();
    const foreign = await fixture();
    const hub = {
      finalizeVerification: jest.fn().mockResolvedValue(undefined),
    };
    const handler = new WhatsAppWebhookService(
      new VerificationsRepository(h.db as never),
      hub as never,
      h.dispatches,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      customers,
    );
    const lifecycle = new ConnectionLifecycleService(
      connections,
      { requestHealth: jest.fn() } as never,
      { emit: jest.fn() },
    );
    const router = new MetaWebhookRoutingService(
      new ConfigService({
        [WHATSAPP_TEMPLATE_CONFIG]: parseWhatsappTemplateConfig({}),
      }),
      connections,
      customers,
      handler,
      { handleOrThrow: jest.fn() } as never,
      lifecycle,
    );
    const body = (id: string) =>
      Buffer.from(
        JSON.stringify({
          entry: [
            {
              id: f.connection.wabaId,
              changes: [
                {
                  field: 'messages',
                  value: {
                    metadata: { phone_number_id: f.connection.phoneNumberId },
                    messages: [
                      {
                        ...incoming('yes'),
                        button: { payload: `confirm_${id}` },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      );
    await router.process(
      await router.prepare(body(foreign.input.verificationId)),
    );
    expect(hub.finalizeVerification).not.toHaveBeenCalled();
    const raw = body(f.input.verificationId);
    await router.process(await router.prepare(raw));
    expect(hub.finalizeVerification).toHaveBeenCalledWith(
      f.input.verificationId,
      'confirmed',
    );
    await router.process(await router.prepare(raw), { isRetry: true });
    expect(hub.finalizeVerification).toHaveBeenLastCalledWith(
      f.input.verificationId,
      'confirmed',
      { skipIfSynced: true },
    );
  });

  it('keeps admitted text API-only and enforces tenant foreign keys', async () => {
    const f = await fixture();
    const other = await fixture();
    await expect(
      h.db.insert(customerMessages).values({
        orgId: f.source.orgId,
        connectionId: other.connection.id,
        providerMessageId: randomUUID(),
        messageType: 'text',
        receivedAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
      }),
    ).rejects.toThrow();
    const [row] = await h.client<
      { relrowsecurity: boolean; readable: boolean }[]
    >`SELECT c.relrowsecurity, has_table_privilege('authenticated', c.oid, 'SELECT') AS readable FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = 'customer_messages' AND n.nspname = ${h.namespace}`;
    expect(row).toEqual({ relrowsecurity: true, readable: false });
  });

  it('aborts a migration with duplicate live account owners instead of choosing one', async () => {
    await h.client`DROP INDEX whatsapp_connections_live_waba_key`;
    const a = await fixture();
    const b = await fixture();
    await h.client`UPDATE whatsapp_connections SET waba_id = ${a.connection.wabaId} WHERE id = ${b.connection.id}`;
    const migration = readFileSync(
      resolve(__dirname, '../drizzle/0090_merchant_webhook_routing.sql'),
      'utf8',
    );
    await expect(
      h.client.unsafe(migration.split('--> statement-breakpoint')[0]),
    ).rejects.toThrow('WHATSAPP_LIVE_WABA_OWNERSHIP_CONFLICT');
    await h.client`UPDATE whatsapp_connections SET waba_id = ${b.connection.wabaId} WHERE id = ${b.connection.id}`;
    for (const statement of migration.split('--> statement-breakpoint'))
      if (statement.trim()) await h.client.unsafe(statement);
  });
});
