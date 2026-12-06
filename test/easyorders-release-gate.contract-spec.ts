import { EasyOrdersExistingOrderService } from '../src/infrastructure/spokes/easyorders/easyorders-existing-order.service';
import {
  EASYORDERS_MIGRATIONS,
  easyOrdersConformanceDriver,
  installEasyOrders,
} from './contracts/easyorders-conformance-driver';
import {
  assembleConformanceWorld,
  createConformanceBase,
  defineSourceConformance,
  type JobEnd,
} from './contracts/source-conformance-harness';

/**
 * The EasyOrders release gate: one store through install, order, send,
 * customer outcome and store status, over PostgreSQL, with two tenants and a
 * Shopify source beside it. Real repositories and services; the edges are
 * fakes: the provider fake (never EasyOrders), the messaging port (never
 * Meta) and the BullMQ queues, whose jobs are recorded and run in process.
 *
 * The matrix every source shares lives in the source conformance harness;
 * what only EasyOrders decides is in its driver. The cases below
 * the matrix are the ones only EasyOrders has: it reads an order back from
 * the provider while it ingests it.
 */

const base = createConformanceBase({
  namespacePrefix: 'e06_gate',
  messageIdPrefix: 'wamid-e06',
});
const easyOrders = installEasyOrders(base);
const world = assembleConformanceWorld(base, [easyOrders.spoke]);
const { driver, connectionOf, storeRequests, deliverPayload } =
  easyOrdersConformanceDriver(world, easyOrders);
const { provider } = easyOrders;
const existingOrders = new EasyOrdersExistingOrderService(
  world.integrations,
  easyOrders.connections,
  world.ordersRepo,
  world.verificationsRepo,
  easyOrders.normalizer,
  world.hub,
);

defineSourceConformance({
  title: 'EasyOrders release gate PostgreSQL contract',
  world,
  driver,
  migrations: EASYORDERS_MIGRATIONS,
  besides: [world.shopifyBeside()],
  extraCases: ({ reconcile }) => {
    describe('Verify Existing Order', () => {
      const shortId = 10482;

      it('previews as a Viewer and returns the status of a webhook received before Send', async () => {
        const merchant = await driver.connect();
        const viewer = { ...merchant.owner, role: 'viewer' as const };
        const order = driver.placeOrder(merchant);
        provider.placeOrder(merchant.storeId, order.externalOrderId, {
          ...order.payload,
          short_id: shortId,
        });

        const preview = await existingOrders.preview(viewer, String(shortId));
        expect(preview).toMatchObject({
          externalOrderId: order.externalOrderId,
          canSend: true,
          existing: null,
        });
        expect(JSON.stringify(preview)).not.toContain(order.expectedPhone);
        expect(await reconcile(merchant)).toMatchObject({
          orders: 0,
          sends: 0,
          usage: 0,
        });

        await deliverPayload(merchant, order.payload);
        expect(await world.drain()).toEqual([{ kind: 'done' }]);
        expect(
          await existingOrders.send(viewer, preview.externalOrderId),
        ).toMatchObject({
          status: 'existing',
          verificationStatus: 'sent',
        });
        expect(await reconcile(merchant)).toMatchObject({
          orders: 1,
          verifications: 1,
          sends: 1,
          usage: 1,
        });
      });

      it('keeps one send and charge when two clicks and a webhook compete', async () => {
        const merchant = await driver.connect();
        const order = driver.placeOrder(merchant);
        provider.placeOrder(merchant.storeId, order.externalOrderId, {
          ...order.payload,
          short_id: shortId,
        });
        const preview = await existingOrders.preview(
          merchant.owner,
          String(shortId),
        );
        const [first, second] = await Promise.all([
          existingOrders.send(merchant.owner, preview.externalOrderId),
          existingOrders.send(merchant.owner, preview.externalOrderId),
          (async () => {
            await deliverPayload(merchant, order.payload);
            await world.drain();
          })(),
        ]);
        expect(first).toHaveProperty('orderId');
        expect(second).toHaveProperty('orderId');
        if ('orderId' in first)
          expect(second).toMatchObject({ orderId: first.orderId });
        expect(await reconcile(merchant)).toMatchObject({
          orders: 1,
          verifications: 1,
          sends: 1,
          usage: 1,
        });
      });

      it('sends as a Viewer with automatic verification off and syncs the reply to the original UUID', async () => {
        const merchant = await driver.connect();
        const order = driver.placeOrder(merchant);
        const viewer = { ...merchant.owner, role: 'viewer' as const };
        provider.placeOrder(merchant.storeId, order.externalOrderId, {
          ...order.payload,
          short_id: shortId,
        });
        await world.client`UPDATE integrations SET is_auto_verify_enabled = false WHERE id = ${merchant.integrationId}`;
        await deliverPayload(merchant, order.payload);
        expect(await world.drain()).toEqual([{ kind: 'done' }]);
        expect(await reconcile(merchant)).toMatchObject({
          orders: 0,
          sends: 0,
          usage: 0,
        });

        const preview = await existingOrders.preview(viewer, String(shortId));
        expect(
          await existingOrders.send(viewer, preview.externalOrderId),
        ).toMatchObject({
          status: 'accepted',
          verificationStatus: 'sent',
        });
        const sent = await world.sentVerification(
          merchant.integrationId,
          order.externalOrderId,
        );
        await world.reply(sent.verificationId, sent.phone, 'confirm');
        expect(provider.statusOf(order.externalOrderId)).toBe('confirmed');
        expect(await reconcile(merchant)).toMatchObject({
          orders: 1,
          verifications: 1,
          sends: 1,
          usage: 1,
        });
      });

      it('rejects another store and checks the latest provider status on Send', async () => {
        const merchant = await driver.connect();
        const another = await driver.connect();
        const order = driver.placeOrder(merchant);
        provider.placeOrder(merchant.storeId, order.externalOrderId, {
          ...order.payload,
          short_id: shortId,
        });
        provider.behavior.crossStoreReads = true;
        await expect(
          existingOrders.preview(another.owner, String(shortId)),
        ).rejects.toMatchObject({ status: 404 });
        await expect(
          existingOrders.send(another.owner, order.externalOrderId),
        ).rejects.toMatchObject({ status: 404 });
        const preview = await existingOrders.preview(
          merchant.owner,
          String(shortId),
        );
        provider.setStatus(order.externalOrderId, 'delivered');
        expect(
          await existingOrders.send(merchant.owner, preview.externalOrderId),
        ).toEqual({
          status: 'ineligible',
          sourceStatus: 'delivered',
        });
        expect(await reconcile(merchant)).toMatchObject({
          orders: 0,
          sends: 0,
          usage: 0,
        });
      });

      it('runs a scheduled explicit send even while automatic verification is off', async () => {
        const merchant = await driver.connect();
        const order = driver.placeOrder(merchant);
        provider.placeOrder(merchant.storeId, order.externalOrderId, {
          ...order.payload,
          short_id: shortId,
        });
        await world.client`
          UPDATE integrations SET is_auto_verify_enabled = false, send_delay_minutes = 5
          WHERE id = ${merchant.integrationId}`;
        const preview = await existingOrders.preview(
          merchant.owner,
          String(shortId),
        );
        expect(
          await existingOrders.send(merchant.owner, preview.externalOrderId),
        ).toMatchObject({
          status: 'accepted',
          verificationStatus: 'pending',
        });
        expect(await reconcile(merchant)).toMatchObject({ sends: 0, usage: 0 });
        const job = world.automationJobs.find(
          (candidate) => candidate.kind === 'initial',
        );
        expect(job).toBeDefined();
        await world.runAutomation(job!.verificationId, 'initial');
        expect(await reconcile(merchant)).toMatchObject({
          orders: 1,
          verifications: 1,
          sends: 1,
          usage: 1,
        });
      });
    });

    describe('AC3 key revocation', () => {
      it('a revoked key on an order lookup is permanent: the event is closed and the connection flagged', async () => {
        const merchant = await driver.connect();
        const { payload } = driver.placeOrder(merchant);
        provider.revokeKey(merchant.apiKey);

        await deliverPayload(merchant, { ...payload, full_name: undefined });
        const ends = await world.drain();

        expect(ends).toEqual([{ kind: 'done' }]);
        expect(await world.eventsOf(merchant)).toMatchObject([
          { status: 'skipped', last_error: 'source_credentials_rejected' },
        ]);
        expect((await connectionOf(merchant)).health).toBe(
          'credentials_rejected',
        );
        expect(storeRequests(merchant.apiKey)).toHaveLength(1);
        expect(await reconcile(merchant)).toMatchObject({
          orders: 0,
          sends: 0,
          usage: 0,
        });
      });
    });

    describe('fault injection', () => {
      it('rate limiting on the order lookup: the event is released, not failed, and the order arrives once', async () => {
        const merchant = await driver.connect();
        const { payload } = driver.placeOrder(merchant);
        provider.failNext(
          'read',
          { kind: 'rate_limited', retryAfterSeconds: 1 },
          merchant.apiKey,
        );

        await deliverPayload(merchant, { ...payload, full_name: undefined });
        const [end] = await world.drain();

        expect(end).toMatchObject({ kind: 'delayed' });
        expect(await world.eventsOf(merchant)).toMatchObject([
          { status: 'pending', last_error: 'source_rate_limited' },
        ]);
        await new Promise((done) => setTimeout(done, 1_100));
        const delayed = end as Extract<JobEnd, { kind: 'delayed' }>;
        expect(await world.runJob(delayed.payload)).toEqual({ kind: 'done' });

        expect(await reconcile(merchant)).toMatchObject({
          events: 1,
          completedEvents: 1,
          orders: 1,
          verifications: 1,
          sends: 1,
          usage: 1,
        });
      });
    });
  },
});
