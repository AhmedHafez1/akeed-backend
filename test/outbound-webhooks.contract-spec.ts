import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validateOrReject } from 'class-validator';
import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { IntegrationApiKeysRepository } from '../src/infrastructure/database/repositories/integration-api-keys.repository';
import { insertOrderOutcomeWebhookEvent } from '../src/infrastructure/database/repositories/outbound-webhook-outbox';
import { OutboundWebhooksRepository } from '../src/infrastructure/database/repositories/outbound-webhooks.repository';
import { VerificationChangeRequestsRepository } from '../src/infrastructure/database/repositories/verification-change-requests.repository';
import {
  orders,
  outboundWebhookEvents,
  verificationMessageDispatches,
  verifications,
} from '../src/infrastructure/database/schema';
import { IntegrationKeysService } from '../src/modules/integration-keys/integration-keys.service';
import { CreateManualOrderDto } from '../src/modules/orders/dto/create-manual-order.dto';
import { OutboundWebhookDeliveryService } from '../src/modules/outbound-webhooks/outbound-webhook-delivery.service';
import { OutboundWebhooksService } from '../src/modules/outbound-webhooks/outbound-webhooks.service';
import {
  createRestrictedHttp,
  type PinnedTarget,
  type RestrictedLookup,
} from '../src/shared/http/restricted-http';
import { customerRecipientHash } from '../src/shared/messaging/change-request-messaging';
import {
  createOrderApiApp,
  migrateIntegrationApiKeys,
  postOrder,
} from './contracts/order-api-app';
import {
  releaseGateHarness,
  type ReleaseGateHarness,
} from './contracts/release-gate-harness';
import { verifyAkeedWebhook } from './fixtures/outbound-webhooks/receiver-example';

/**
 * Outbound webhooks against a real PostgreSQL: the outbox written with the
 * customer's answer, delivery claims, retries, retention, tenant isolation,
 * and the whole path from an order API request to a signed POST.
 *
 * The merchant endpoint is the restricted HTTP client over a fake DNS and a
 * fake transport: every request is recorded and answered by the test.
 */
const gate = releaseGateHarness();
type Merchant = Awaited<ReturnType<ReleaseGateHarness['merchant']>>;

const KEY = 'c'.repeat(64);
const config = { getOrThrow: () => KEY } as unknown as ConfigService;
const PHONE = '+201001234567';

const lookup: RestrictedLookup = (hostname) =>
  hostname.endsWith('.example.com')
    ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
    : Promise.reject(new Error('ENOTFOUND'));

/** What the merchant endpoint received, and what it answers next. */
const received: PinnedTarget[] = [];
let answers: Array<{ status: number; headers?: Record<string, string> }> = [];
const http = createRestrictedHttp({
  lookup,
  transport: (target) => {
    received.push(target);
    const answer = answers.shift() ?? { status: 200 };
    return Promise.resolve({
      status: answer.status,
      headers: answer.headers ?? {},
      body: Buffer.from('ok'),
    });
  },
});

const repo = new OutboundWebhooksRepository(gate.db);
const delivery = new OutboundWebhookDeliveryService(repo, http, config);
const webhooks = new OutboundWebhooksService(repo, delivery, config, lookup);
const keys = new IntegrationApiKeysRepository(gate.db);
const keyService = new IntegrationKeysService(keys, gate.services.ingestion);
const changeRequests = new VerificationChangeRequestsRepository(gate.db);

async function subscribe(
  merchant: Merchant,
  overrides: { enabled?: boolean; events?: string[]; host?: string } = {},
): Promise<string> {
  const saved = await webhooks.save(merchant.user, {
    url: `https://${overrides.host ?? 'hooks.example.com'}/akeed/${merchant.orgId}`,
    enabled: overrides.enabled ?? true,
    events: overrides.events ?? ['order.confirmed', 'order.canceled'],
  });
  return saved.signingSecret!;
}

/** A manual order sent to the customer; returns its verification. */
async function sentOrder(
  merchant: Merchant,
  reference = `M-${randomUUID().slice(0, 6)}`,
) {
  const body = plainToInstance(CreateManualOrderDto, {
    customerPhone: PHONE,
    customerName: 'Mona Ali',
    orderNumber: reference,
    totalPrice: '450.00',
    currency: 'EGP',
    paymentMethod: 'cash_on_delivery',
  });
  await validateOrReject(body);
  await gate.services.orders.createManualOrder(
    merchant.user,
    `manual-${randomUUID()}`,
    body,
  );
  await gate.drain();
  const [row] = await gate.db
    .select({ verification: verifications, order: orders })
    .from(verifications)
    .innerJoin(orders, eq(orders.id, verifications.orderId))
    .where(
      and(eq(orders.orgId, merchant.orgId), eq(orders.orderNumber, reference)),
    );
  return row;
}

function eventsOf(orgId: string) {
  return gate.db
    .select()
    .from(outboundWebhookEvents)
    .where(eq(outboundWebhookEvents.orgId, orgId));
}

/** Makes every waiting event due now, as if its backoff had passed. */
async function makeDue(orgId: string) {
  await gate.db.execute(
    sql`UPDATE outbound_webhook_events SET next_attempt_at = now() - interval '1 second' WHERE org_id = ${orgId} AND state = 'pending'`,
  );
}

function headersOf(target: PinnedTarget) {
  return Object.fromEntries(
    Object.entries(target.headers).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
}

describe('outbound webhooks (contract)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await gate.setup();
    await migrateIntegrationApiKeys(gate);
    app = await createOrderApiApp({ keys, ingestion: gate.services.ingestion });
  });
  afterAll(async () => {
    await app?.close();
    await gate.teardown();
  });
  beforeEach(() => {
    received.length = 0;
    answers = [];
  });

  it('end to end: API order, WhatsApp confirm, signed POST with the integrator reference', async () => {
    const merchant = await gate.merchant();
    const issued = await keyService.create(merchant.user, { name: 'Webhooks' });
    const secret = await subscribe(merchant);
    expect(secret).toMatch(/^whsec_/);

    const response = await postOrder(app, issued.secret, `k-${randomUUID()}`, {
      externalOrderId: '#Shop-7781',
      customerName: 'Mona Ali',
      customerPhone: PHONE,
      totalPrice: '450.00',
      currency: 'EGP',
      paymentMethod: 'cash_on_delivery',
    });
    expect(response.status).toBe(202);
    const { orderId } = response.body as { orderId: string };
    await gate.drain();
    const [{ id: verificationId }] = await gate.db
      .select({ id: verifications.id })
      .from(verifications)
      .where(eq(verifications.orderId, orderId));
    const [stored] = await gate.db
      .select()
      .from(orders)
      .where(eq(orders.id, orderId));
    expect(stored).toMatchObject({
      externalOrderId: 'ref:shop-7781',
      sourceReference: '#Shop-7781',
    });

    await gate.reply(verificationId, PHONE, 'confirm');

    const [event] = await eventsOf(merchant.orgId);
    expect(event).toMatchObject({
      type: 'order.confirmed',
      state: 'pending',
      verificationId,
      orderId,
      attempts: 0,
    });
    expect(await delivery.deliverDue()).toBeGreaterThanOrEqual(1);

    const sent = received.filter((target) =>
      target.path.endsWith(merchant.orgId),
    );
    expect(sent).toHaveLength(1);
    const [target] = sent;
    expect(target.method).toBe('POST');
    expect(target.hostname).toBe('hooks.example.com');
    expect(target.address).toBe('93.184.216.34');
    const headers = headersOf(target);
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-akeed-event-id']).toBe(event.id);
    expect(headers['x-akeed-event-type']).toBe('order.confirmed');

    // The documented receiver accepts it with the secret shown at creation.
    const verified = verifyAkeedWebhook({
      rawBody: target.body!,
      timestampHeader: headers['x-akeed-timestamp'],
      signatureHeader: headers['x-akeed-signature'],
      secret,
    });
    expect(verified).toEqual({ ok: true });
    const body: unknown = JSON.parse(target.body!);
    expect(body).toEqual({
      id: event.id,
      type: 'order.confirmed',
      apiVersion: '1',
      createdAt: expect.stringMatching(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      ) as string,
      data: {
        orderId,
        verificationId,
        externalOrderId: '#Shop-7781',
        orderNumber: '#Shop-7781',
        status: 'confirmed',
        source: 'customer',
        respondedAt: expect.stringMatching(/Z$/) as string,
      },
    });
    // No personal data travels.
    expect(target.body).not.toContain('Mona');
    expect(target.body).not.toContain('1001234567');

    const [after] = await eventsOf(merchant.orgId);
    expect(after).toMatchObject({
      state: 'delivered',
      attempts: 1,
      lastStatusCode: 200,
      leaseUntil: null,
    });
    expect(after.deliveredAt).not.toBeNull();
  });

  it('a cancellation produces order.canceled', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification, order } = await sentOrder(merchant, 'C-100');
    await gate.reply(verification.id, PHONE, 'cancel');
    const events = await eventsOf(merchant.orgId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'order.canceled',
      orderId: order.id,
    });
    expect(events[0].payload).toMatchObject({
      type: 'order.canceled',
      data: {
        status: 'canceled',
        externalOrderId: 'C-100',
        source: 'customer',
      },
    });
  });

  it('an organization without an endpoint gets no event and confirms as before', async () => {
    const merchant = await gate.merchant();
    const { verification } = await sentOrder(merchant);
    await gate.reply(verification.id, PHONE, 'confirm');
    const [after] = await gate.db
      .select()
      .from(verifications)
      .where(eq(verifications.id, verification.id));
    expect(after).toMatchObject({
      status: 'confirmed',
      confirmationSource: 'customer',
    });
    expect(await eventsOf(merchant.orgId)).toHaveLength(0);
  });

  it('a disabled endpoint, or an unsubscribed event type, gets no event', async () => {
    const disabled = await gate.merchant();
    await subscribe(disabled, { enabled: false });
    const a = await sentOrder(disabled);
    await gate.reply(a.verification.id, PHONE, 'confirm');
    expect(await eventsOf(disabled.orgId)).toHaveLength(0);

    const confirmedOnly = await gate.merchant();
    await subscribe(confirmedOnly, { events: ['order.confirmed'] });
    const b = await sentOrder(confirmedOnly);
    await gate.reply(b.verification.id, PHONE, 'cancel');
    expect(await eventsOf(confirmedOnly.orgId)).toHaveLength(0);
  });

  it('a repeated or later WhatsApp answer adds no second event', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await gate.reply(verification.id, PHONE, 'confirm');
    await gate.reply(verification.id, PHONE, 'confirm');
    await gate.reply(verification.id, PHONE, 'cancel');
    const events = await eventsOf(merchant.orgId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('order.confirmed');

    // Writing the same answer's event again, as a retried run would, is a no-op.
    const again = await gate.db.transaction((tx) =>
      insertOrderOutcomeWebhookEvent(tx, {
        verificationId: verification.id,
        intent: 'confirmed',
      }),
    );
    expect(again).toBeNull();
    expect(await eventsOf(merchant.orgId)).toHaveLength(1);
  });

  it('an answer that rolls back leaves no event', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await expect(
      gate.db.transaction(async (tx) => {
        await tx
          .update(verifications)
          .set({ status: 'confirmed', confirmationSource: 'customer' })
          .where(eq(verifications.id, verification.id));
        const id = await insertOrderOutcomeWebhookEvent(tx, {
          verificationId: verification.id,
          intent: 'confirmed',
        });
        expect(id).toMatch(/^evt_[0-9a-f]{32}$/);
        throw new Error('rolled back after the write');
      }),
    ).rejects.toThrow('rolled back after the write');
    expect(await eventsOf(merchant.orgId)).toHaveLength(0);
  });

  it('a merchant or automatic outcome is not a customer answer: no event', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await gate.repositories.verifications.updateStatus(
      verification.id,
      'canceled',
      undefined,
      undefined,
      { cancellationSource: 'merchant' },
    );
    const [after] = await gate.db
      .select()
      .from(verifications)
      .where(eq(verifications.id, verification.id));
    expect(after.status).toBe('canceled');
    expect(await eventsOf(merchant.orgId)).toHaveLength(0);
  });

  it('the cycle-button answer path writes the event in its transaction', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant, 'CY-1');
    const [dispatch] = await gate.db
      .select()
      .from(verificationMessageDispatches)
      .where(eq(verificationMessageDispatches.verificationId, verification.id));
    expect(dispatch?.providerMessageId).toBeTruthy();
    const result = await changeRequests.applyCustomerAnswer({
      verificationId: verification.id,
      expectedOrgId: merchant.orgId,
      sourceProviderMessageId: dispatch.providerMessageId!,
      cycle: dispatch.confirmationCycle,
      eventId: `wamid-cycle-${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      recipientHash: dispatch.recipientHash ?? customerRecipientHash(PHONE),
      sender: {
        kind: dispatch.senderKind as 'akeed_system',
        phoneNumberId: dispatch.senderPhoneNumberId ?? undefined,
      },
      intent: 'confirmed',
    });
    expect(result.outcome).toBe('applied');
    const events = await eventsOf(merchant.orgId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'order.confirmed',
      dedupeKey: `order.confirmed:${verification.id}:${dispatch.confirmationCycle}`,
    });
  });

  it('keeps tenants apart: settings, history and events', async () => {
    const a = await gate.merchant();
    const b = await gate.merchant();
    await subscribe(a);
    const { verification } = await sentOrder(a, 'TEN-1');
    await gate.reply(verification.id, PHONE, 'confirm');

    expect(await webhooks.get(b.user)).toBeNull();
    expect(await webhooks.listDeliveries(b.user)).toEqual([]);
    const listed = await webhooks.listDeliveries(a.user);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      type: 'order.confirmed',
      orderReference: 'TEN-1',
    });
    await expect(webhooks.rotateSecret(b.user)).rejects.toMatchObject({
      response: { code: 'OUTBOUND_WEBHOOK_NOT_CONFIGURED' },
    });
    // B's own endpoint never receives A's event.
    await subscribe(b, { host: 'b.example.com' });
    await delivery.deliverDue();
    expect(received.filter((t) => t.hostname === 'b.example.com')).toHaveLength(
      0,
    );
  });

  it('retries a 503 with the same event id and a fresh signature, then delivers', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await gate.reply(verification.id, PHONE, 'confirm');

    answers = [{ status: 503, headers: { 'retry-after': '120' } }];
    delivery.clock = () => Date.now();
    await delivery.deliverDue();
    let [event] = await eventsOf(merchant.orgId);
    expect(event).toMatchObject({
      state: 'pending',
      attempts: 1,
      lastStatusCode: 503,
      lastErrorCode: 'http_503',
    });
    const waitMs = Date.parse(event.nextAttemptAt!) - Date.now();
    expect(waitMs).toBeGreaterThan(100_000);
    expect(waitMs).toBeLessThanOrEqual(121_000);

    // Not due yet: nothing is sent.
    await delivery.deliverDue();
    expect(
      received.filter((t) => t.path.endsWith(merchant.orgId)),
    ).toHaveLength(1);

    await makeDue(merchant.orgId);
    delivery.clock = () => Date.now() + 5_000;
    await delivery.deliverDue();
    delivery.clock = Date.now;
    const sent = received.filter((t) => t.path.endsWith(merchant.orgId));
    expect(sent).toHaveLength(2);
    const [first, second] = sent.map(headersOf);
    expect(second['x-akeed-event-id']).toBe(first['x-akeed-event-id']);
    expect(sent[1].body).toBe(sent[0].body);
    expect(second['x-akeed-timestamp']).not.toBe(first['x-akeed-timestamp']);
    expect(second['x-akeed-signature']).not.toBe(first['x-akeed-signature']);
    [event] = await eventsOf(merchant.orgId);
    expect(event).toMatchObject({
      state: 'delivered',
      attempts: 2,
      lastStatusCode: 200,
    });
  });

  it('gives up on a permanent 4xx at once and after the last attempt', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const first = await sentOrder(merchant);
    await gate.reply(first.verification.id, PHONE, 'confirm');
    answers = [{ status: 410 }];
    await delivery.deliverDue();
    const [gone] = await eventsOf(merchant.orgId);
    expect(gone).toMatchObject({
      state: 'failed',
      attempts: 1,
      lastErrorCode: 'http_410',
      nextAttemptAt: null,
    });

    const other = await gate.merchant();
    await subscribe(other);
    const second = await sentOrder(other);
    await gate.reply(second.verification.id, PHONE, 'confirm');
    await gate.db.execute(
      sql`UPDATE outbound_webhook_events SET attempts = 7 WHERE org_id = ${other.orgId}`,
    );
    answers = [{ status: 500 }];
    await delivery.deliverDue();
    const [exhausted] = await eventsOf(other.orgId);
    expect(exhausted).toMatchObject({
      state: 'failed',
      attempts: 8,
      lastErrorCode: 'http_500',
    });
  });

  it('two workers claiming at once never take the same event', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    for (let i = 0; i < 6; i += 1) {
      const { verification } = await sentOrder(merchant);
      await gate.reply(verification.id, PHONE, 'confirm');
    }
    const [one, two, three] = await Promise.all([
      repo.claimDue(4),
      repo.claimDue(4),
      repo.claimDue(4),
    ]);
    const ids = [...one, ...two, ...three]
      .filter((event) => event.orgId === merchant.orgId)
      .map((event) => event.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    // A late settle from a worker whose claim was taken over records nothing.
    const claimed = [...one, ...two, ...three].find(
      (e) => e.orgId === merchant.orgId,
    )!;
    expect(
      await repo.settle(
        { ...claimed, attempts: claimed.attempts + 1 },
        {
          state: 'delivered',
          statusCode: 200,
        },
      ),
    ).toBe(false);
    // Clean up for the suites after: deliver what was claimed.
    await gate.db.execute(
      sql`UPDATE outbound_webhook_events SET state = 'delivered', lease_until = NULL, next_attempt_at = NULL WHERE org_id = ${merchant.orgId}`,
    );
  });

  it('a claim whose worker died is taken again once its lease expires', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await gate.reply(verification.id, PHONE, 'confirm');
    const claimed = (await repo.claimDue(50)).filter(
      (e) => e.orgId === merchant.orgId,
    );
    expect(claimed).toHaveLength(1);
    // The worker crashes: nothing settles. Before the lease ends nobody takes it.
    expect(
      (await repo.claimDue(50)).filter((e) => e.orgId === merchant.orgId),
    ).toHaveLength(0);
    await gate.db.execute(
      sql`UPDATE outbound_webhook_events SET lease_until = now() - interval '1 second' WHERE org_id = ${merchant.orgId}`,
    );
    await delivery.deliverDue();
    const [event] = await eventsOf(merchant.orgId);
    expect(event).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it('skips pending events once the endpoint is disabled', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    const { verification } = await sentOrder(merchant);
    await gate.reply(verification.id, PHONE, 'confirm');
    await webhooks.save(merchant.user, {
      url: `https://hooks.example.com/akeed/${merchant.orgId}`,
      enabled: false,
      events: ['order.confirmed'],
    });
    await delivery.deliverDue();
    const [event] = await eventsOf(merchant.orgId);
    expect(event).toMatchObject({
      state: 'skipped',
      lastErrorCode: 'endpoint_disabled',
    });
    expect(
      received.filter((t) => t.path.endsWith(merchant.orgId)),
    ).toHaveLength(0);
  });

  it('rotation: both secrets sign during the grace period', async () => {
    const merchant = await gate.merchant();
    const oldSecret = await subscribe(merchant);
    const { signingSecret: newSecret } = await webhooks.rotateSecret(
      merchant.user,
    );
    expect(newSecret).not.toBe(oldSecret);
    const result = await webhooks.sendTest(merchant.user);
    expect(result).toMatchObject({ delivered: true, statusCode: 200 });
    const [target] = received.filter((t) => t.path.endsWith(merchant.orgId));
    const headers = headersOf(target);
    for (const secret of [newSecret, oldSecret])
      expect(
        verifyAkeedWebhook({
          rawBody: target.body!,
          timestampHeader: headers['x-akeed-timestamp'],
          signatureHeader: headers['x-akeed-signature'],
          secret,
        }),
      ).toEqual({ ok: true });
    const history = await webhooks.listDeliveries(merchant.user);
    expect(history[0]).toMatchObject({
      type: 'webhook.test',
      orderReference: null,
      state: 'delivered',
      attempts: 1,
    });
    // A test event is never picked up again by the sweep.
    await gate.db.execute(
      sql`UPDATE outbound_webhook_events SET state = 'delivering', lease_until = now() - interval '1 minute' WHERE org_id = ${merchant.orgId}`,
    );
    expect(
      (await repo.claimDue(50)).filter((e) => e.orgId === merchant.orgId),
    ).toHaveLength(0);
  });

  it('stores the secret only encrypted', async () => {
    const merchant = await gate.merchant();
    const secret = await subscribe(merchant);
    const rows = await gate.client`
      SELECT signing_secret_encrypted, secret_last4 FROM outbound_webhook_endpoints WHERE org_id = ${merchant.orgId}`;
    expect(rows[0].signing_secret_encrypted).toMatch(/^v1:/);
    expect(JSON.stringify(rows)).not.toContain(secret.slice(6));
    expect(rows[0].secret_last4).toBe(secret.slice(-4));
  });

  it('retention removes only events older than 30 days', async () => {
    const merchant = await gate.merchant();
    await subscribe(merchant);
    for (let i = 0; i < 2; i += 1) {
      const { verification } = await sentOrder(merchant);
      await gate.reply(verification.id, PHONE, 'confirm');
    }
    const [old] = await eventsOf(merchant.orgId);
    await gate.db.execute(
      sql`UPDATE outbound_webhook_events SET created_at = now() - interval '31 days' WHERE id = ${old.id}`,
    );
    expect(await repo.purgeOlderThan(30)).toBeGreaterThanOrEqual(1);
    const left = await eventsOf(merchant.orgId);
    expect(left).toHaveLength(1);
    expect(left[0].id).not.toBe(old.id);
  });

  it('the database refuses an endpoint that is not HTTPS or a secret stored in clear', async () => {
    const merchant = await gate.merchant();
    await expect(
      gate.client`INSERT INTO outbound_webhook_endpoints (org_id, url, events, signing_secret_encrypted, secret_last4)
        VALUES (${merchant.orgId}, 'http://x.example.com', ARRAY['order.confirmed'], 'v1:a:b:c', 'abcd')`,
    ).rejects.toThrow(/outbound_webhook_endpoints_url_check/);
    await expect(
      gate.client`INSERT INTO outbound_webhook_endpoints (org_id, url, events, signing_secret_encrypted, secret_last4)
        VALUES (${merchant.orgId}, 'https://x.example.com', ARRAY['order.confirmed'], 'whsec_plain', 'lain')`,
    ).rejects.toThrow(/outbound_webhook_endpoints_secret_check/);
  });
});
