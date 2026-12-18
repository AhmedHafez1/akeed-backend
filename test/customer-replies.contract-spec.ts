import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import {
  customerMessageReplies,
  customerMessages,
  integrationMonthlyUsage,
  integrations,
  verificationMessageDispatches,
  whatsappConnections,
} from '../src/infrastructure/database/schema';
import { CustomerInquiriesRepository } from '../src/infrastructure/database/repositories/customer-inquiries.repository';
import { CustomerMessageRepliesRepository } from '../src/infrastructure/database/repositories/customer-message-replies.repository';
import { CustomerMessagesRepository } from '../src/infrastructure/database/repositories/customer-messages.repository';
import { WhatsappConnectionsRepository } from '../src/infrastructure/database/repositories/whatsapp-connections.repository';
import { CustomerRepliesService } from '../src/modules/verifications/customer-replies.service';
import { PhoneService } from '../src/shared/services/phone.service';
import type {
  FreeFormTextOutcome,
  MessagingPort,
} from '../src/shared/ports/messaging.port';

const harness = creditUsageHarness();
const { db, dispatches, merchant, verification, acceptance, balance, router } =
  harness;
const inquiries = new CustomerInquiriesRepository(db);
const replies = new CustomerMessageRepliesRepository(db);
const customers = new CustomerMessagesRepository(db);
const config = new ConfigService({
  whatsappOwnNumber: { sendingEnabled: true },
  WA_PHONE_NUMBER_ID: 'shared-phone',
});

let outcome: FreeFormTextOutcome = {
  outcome: 'accepted',
  providerMessageId: 'unused',
};
const sent: { to: string; body: string; sender?: unknown }[] = [];
const messaging: MessagingPort = {
  sendFreeFormText: (params) => {
    sent.push({ to: params.to, body: params.body, sender: params.sender });
    return Promise.resolve(
      outcome.outcome === 'accepted'
        ? { outcome: 'accepted', providerMessageId: `wamid.${randomUUID()}` }
        : outcome,
    );
  },
} as MessagingPort;

const service = new CustomerRepliesService(
  inquiries,
  replies,
  dispatches,
  router,
  new WhatsappConnectionsRepository(db as never),
  new PhoneService(),
  config,
  messaging,
);

async function conversation(
  platform = 'standalone',
  quantity = 3,
  options: { receivedHoursAgo?: number; ownNumber?: boolean } = {},
) {
  const source = await merchant(quantity, platform);
  await db
    .update(integrations)
    .set({ storeName: 'Elegance Store' })
    .where(eq(integrations.id, source.integrationId));
  const order = await verification(source);
  let connectionId: string | null = null;
  if (options.ownNumber) {
    const [connection] = await db
      .insert(whatsappConnections)
      .values({
        orgId: source.orgId,
        wabaId: randomUUID(),
        phoneNumberId: randomUUID(),
        signupPath: 'coexistence',
        state: 'active',
      })
      .returning();
    connectionId = connection.id;
  }
  const initial = await dispatches.claim({
    ...order,
    ...(connectionId
      ? {
          sender: {
            kind: 'merchant_own' as const,
            connectionId,
            reason: 'synthetic',
            units: 1 as const,
          },
        }
      : {}),
  });
  if (initial.outcome !== 'claimed') throw new Error(initial.outcome);
  await acceptance(initial.dispatch);
  const [message] = await db
    .insert(customerMessages)
    .values({
      orgId: source.orgId,
      verificationId: order.verificationId,
      inquiryDispatchId: initial.dispatch.id,
      connectionId,
      providerMessageId: `wamid.${randomUUID()}`,
      customerPhone: '201000000000',
      messageType: 'text',
      body: 'Can you send it to my work address?',
      receivedAt: new Date(
        Date.now() - (options.receivedHoursAgo ?? 1) * 3_600_000,
      ).toISOString(),
      expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    })
    .returning();
  return {
    ...source,
    verificationId: order.verificationId,
    messageId: message.id,
    user: { userId: randomUUID(), orgId: source.orgId, role: 'owner' as const },
  };
}

async function rows(verificationId: string) {
  return {
    replies: await db
      .select()
      .from(customerMessageReplies)
      .where(eq(customerMessageReplies.verificationId, verificationId)),
    dispatches: await db
      .select()
      .from(verificationMessageDispatches)
      .where(
        and(
          eq(verificationMessageDispatches.verificationId, verificationId),
          eq(verificationMessageDispatches.kind, 'merchant_reply'),
        ),
      ),
  };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException)
      return (error.getResponse() as { code: string }).code;
    throw error;
  }
  throw new Error('Expected a refusal');
}

describe('customer replies against PostgreSQL', () => {
  beforeAll(harness.setup);
  afterAll(harness.teardown);
  beforeEach(() => {
    outcome = { outcome: 'accepted', providerMessageId: 'unused' };
    sent.length = 0;
  });

  it('sends from Akeed number with the store name, charges 2 credits once and marks messages read', async () => {
    const chat = await conversation('standalone', 3);
    const key = randomUUID();
    const reply = await service.send(chat.user, chat.verificationId, {
      body: '  Sure, we updated the address.  ',
      idempotencyKey: key,
    });
    expect(reply).toMatchObject({
      direction: 'out',
      body: 'Sure, we updated the address.',
      status: 'sent',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('+201000000000');
    expect(sent[0].body).toBe('Elegance Store: Sure, we updated the address.');
    await balance(chat.orgId, 1, 0);

    // The same request again is the same reply: no second send or charge.
    await expect(
      service.send(chat.user, chat.verificationId, {
        body: 'Sure, we updated the address.',
        idempotencyKey: key,
      }),
    ).resolves.toMatchObject({ id: reply.id, status: 'sent' });
    expect(sent).toHaveLength(1);
    await balance(chat.orgId, 1, 0);

    const stored = await rows(chat.verificationId);
    expect(stored.replies).toEqual([
      expect.objectContaining({ id: reply.id, state: 'sent' }),
    ]);
    expect(stored.dispatches).toEqual([
      expect.objectContaining({
        merchantReplyId: reply.id,
        state: 'accepted',
        senderKind: 'akeed_system',
        billingPool: 'credits',
      }),
    ]);
    const [message] = await db
      .select()
      .from(customerMessages)
      .where(eq(customerMessages.id, chat.messageId));
    expect(message.merchantReadAt).not.toBeNull();
  });

  it('keeps several accepted replies on one order, newest first in the conversation', async () => {
    const chat = await conversation('standalone', 5);
    const first = await service.send(chat.user, chat.verificationId, {
      body: 'First answer',
      idempotencyKey: randomUUID(),
    });
    const second = await service.send(chat.user, chat.verificationId, {
      body: 'Second answer',
      idempotencyKey: randomUUID(),
    });
    expect([first.status, second.status]).toEqual(['sent', 'sent']);
    const stored = await rows(chat.verificationId);
    expect(stored.dispatches.map((row) => row.generation).sort()).toEqual([
      1, 2,
    ]);
    await balance(chat.orgId, 2, 0);

    await dispatches.recordProviderStatus(
      stored.dispatches.find((row) => row.merchantReplyId === first.id)!.id,
      'read',
      new Date().toISOString(),
    );
    const { items, latest } = await inquiries.history(
      chat.orgId,
      chat.verificationId,
      20,
    );
    expect(items.map((item) => [item.direction, item.body])).toEqual([
      ['out', 'Second answer'],
      ['out', 'First answer'],
      ['in', 'Can you send it to my work address?'],
    ]);
    expect(items[1].dispatch.readAt).not.toBeNull();
    expect(latest.unread_count).toBe(0);
  });

  it('charges one plan message on Shopify', async () => {
    const chat = await conversation('shopify', 0);
    const reply = await service.send(chat.user, chat.verificationId, {
      body: 'We ship tomorrow.',
      idempotencyKey: randomUUID(),
    });
    expect(reply.status).toBe('sent');
    const [dispatch] = (await rows(chat.verificationId)).dispatches;
    expect(dispatch).toMatchObject({
      accountingMode: 'periodic_plan',
      billingPool: 'akeed',
      usageReserved: true,
    });
    const usage = await db
      .select()
      .from(integrationMonthlyUsage)
      .where(eq(integrationMonthlyUsage.integrationId, chat.integrationId));
    expect(usage.reduce((sum, row) => sum + row.consumedCount, 0)).toBe(2);
  });

  it('sends from the store own number as typed, charging 1 credit', async () => {
    const chat = await conversation('standalone', 3, { ownNumber: true });
    await balance(chat.orgId, 2, 0);
    const reply = await service.send(chat.user, chat.verificationId, {
      body: 'Of course.',
      idempotencyKey: randomUUID(),
    });
    expect(reply.status).toBe('sent');
    expect(sent[0]).toMatchObject({
      body: 'Of course.',
      sender: expect.objectContaining({ kind: 'merchant_own' }) as unknown,
    });
    expect((await rows(chat.verificationId)).dispatches[0]).toMatchObject({
      senderKind: 'merchant_own',
      billingCost: 1,
    });
  });

  it('refuses after 24 hours without sending, storing or charging', async () => {
    const chat = await conversation('standalone', 3, { receivedHoursAgo: 25 });
    await expect(
      refusal(
        service.send(chat.user, chat.verificationId, {
          body: 'Late answer',
          idempotencyKey: randomUUID(),
        }),
      ),
    ).resolves.toBe('CUSTOMER_REPLY_WINDOW_CLOSED');
    expect(sent).toHaveLength(0);
    expect(await rows(chat.verificationId)).toEqual({
      replies: [],
      dispatches: [],
    });
    await balance(chat.orgId, 2, 0);
  });

  it('refuses without balance and leaves no reply or dispatch behind', async () => {
    const chat = await conversation('standalone', 1);
    await balance(chat.orgId, 0, 0);
    await expect(
      refusal(
        service.send(chat.user, chat.verificationId, {
          body: 'No credits left',
          idempotencyKey: randomUUID(),
        }),
      ),
    ).resolves.toBe('CUSTOMER_REPLY_BILLING_UNAVAILABLE');
    expect(sent).toHaveLength(0);
    expect(await rows(chat.verificationId)).toEqual({
      replies: [],
      dispatches: [],
    });
  });

  it('returns the credits when WhatsApp says the window closed', async () => {
    const chat = await conversation('standalone', 3);
    outcome = { outcome: 'window_closed' };
    const key = randomUUID();
    await expect(
      refusal(
        service.send(chat.user, chat.verificationId, {
          body: 'Too late for WhatsApp',
          idempotencyKey: key,
        }),
      ),
    ).resolves.toBe('CUSTOMER_REPLY_WINDOW_CLOSED');
    await balance(chat.orgId, 2, 0);
    const stored = await rows(chat.verificationId);
    expect(stored.replies).toEqual([]);
    expect(stored.dispatches).toEqual([
      expect.objectContaining({ state: 'rejected' }),
    ]);

    // The same key can try again once the reply was not sent.
    outcome = { outcome: 'accepted', providerMessageId: 'unused' };
    await expect(
      service.send(chat.user, chat.verificationId, {
        body: 'Too late for WhatsApp',
        idempotencyKey: key,
      }),
    ).resolves.toMatchObject({ status: 'sent' });
    await balance(chat.orgId, 1, 0);
  });

  it('leaves an unclear send unconfirmed, still charged', async () => {
    const chat = await conversation('standalone', 3);
    outcome = { outcome: 'failed', code: 'provider_error' };
    await expect(
      service.send(chat.user, chat.verificationId, {
        body: 'Maybe sent',
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject({ status: 'unknown' });
    expect((await rows(chat.verificationId)).replies).toHaveLength(1);
  });

  it('keeps one store from replying on another store order', async () => {
    const chat = await conversation('standalone', 3);
    const other = await merchant(3, 'standalone');
    await expect(
      refusal(
        service.send(
          { userId: randomUUID(), orgId: other.orgId, role: 'owner' },
          chat.verificationId,
          { body: 'Not mine', idempotencyKey: randomUUID() },
        ),
      ),
    ).resolves.toBe('CUSTOMER_REPLY_UNAVAILABLE');
    expect(sent).toHaveLength(0);
  });

  it('purges expired replies with the customer messages', async () => {
    const chat = await conversation('standalone', 3);
    const reply = await service.send(chat.user, chat.verificationId, {
      body: 'Kept 90 days',
      idempotencyKey: randomUUID(),
    });
    await db
      .update(customerMessageReplies)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(customerMessageReplies.id, reply.id));
    await customers.purge();
    expect((await rows(chat.verificationId)).replies).toEqual([]);
  });
});
