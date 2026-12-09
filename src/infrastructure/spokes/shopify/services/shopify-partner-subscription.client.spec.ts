import type { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { of, throwError } from 'rxjs';
import { SHOPIFY_APP_PRICING_CONFIG } from '../../../../shared/config/shopify-app-pricing.config';
import { ShopifyPartnerSubscriptionClient } from './shopify-partner-subscription.client';

const SHOP_GID = 'gid://shopify/Shop/123';
const APP_GID = 'gid://shopify/App/456';
const LEGACY_GID = 'gid://shopify/AppSubscription/789';
const TEST_TOKEN = 'fixture-partner-token';

const recurringItem = (handle: string | null) => ({
  handle,
  price: { __typename: 'FlatRatePrice', amount: '0.00' },
});

const liteSubscription = {
  app: { id: APP_GID },
  shop: { id: SHOP_GID },
  billingPeriod: 'EVERY_30_DAYS',
  cancelAtEndOfCycle: true,
  currentBillingCycle: {
    startTime: '2026-11-01T12:00:00Z',
    endTime: '2026-12-01T12:00:00Z',
  },
  trialEndsAt: null,
  items: [
    { handle: 'future_usage', price: { __typename: 'TieredPrice' } },
    recurringItem('lite'),
  ],
  legacySubscriptionId: LEGACY_GID,
  pendingUpdate: {
    billingPeriod: 'EVERY_30_DAYS',
    items: [recurringItem('starter')],
    legacySubscriptionId: null,
  },
};

function makeClient(body: unknown, configured = true) {
  const post = jest.fn().mockReturnValue(of({ data: body }));
  const config = new ConfigService({
    [SHOPIFY_APP_PRICING_CONFIG]: {
      mode: 'hosted',
      appHandle: 'akeed-fixture',
      partner: configured
        ? { partnerId: '987', appGid: APP_GID, accessToken: TEST_TOKEN }
        : null,
    },
  });
  return {
    post,
    client: new ShopifyPartnerSubscriptionClient(
      { post } as unknown as HttpService,
      config,
    ),
  };
}

describe('ShopifyPartnerSubscriptionClient', () => {
  it('reads a flat-rate extra-message meter as a meter, not a second plan', async () => {
    const { client } = makeClient({
      data: {
        activeSubscription: {
          ...liteSubscription,
          items: [
            recurringItem('basic'),
            {
              handle: 'extra-message',
              price: { __typename: 'FlatRatePrice', amount: '0.03' },
            },
          ],
          pendingUpdate: null,
        },
      },
    });

    await expect(client.getActiveSubscription(SHOP_GID)).resolves.toEqual(
      expect.objectContaining({
        planHandle: 'basic',
        usageHandles: ['extra-message'],
      }),
    );
  });

  it('keeps the effective term separate from a scheduled update and binds the app and shop GIDs', async () => {
    const { client, post } = makeClient({
      data: { activeSubscription: liteSubscription },
    });

    await expect(client.getActiveSubscription(SHOP_GID)).resolves.toEqual({
      planHandle: 'lite',
      usageHandles: ['future_usage'],
      billingPeriod: 'EVERY_30_DAYS',
      legacySubscriptionId: LEGACY_GID,
      cancelAtEndOfCycle: true,
      currentBillingCycle: {
        startTime: new Date('2026-11-01T12:00:00Z'),
        endTime: new Date('2026-12-01T12:00:00Z'),
      },
      trialEndsAt: null,
      pendingUpdate: {
        planHandle: 'starter',
        usageHandles: [],
        billingPeriod: 'EVERY_30_DAYS',
        legacySubscriptionId: null,
      },
    });
    expect(post).toHaveBeenCalledWith(
      'https://partners.shopify.com/987/api/2026-10/graphql.json',
      expect.objectContaining({
        variables: { appId: APP_GID, shopId: SHOP_GID },
      }),
      expect.objectContaining({
        timeout: 5000,
        maxRedirects: 0,
        headers: expect.objectContaining({
          'X-Shopify-Access-Token': TEST_TOKEN,
        }) as Record<string, string>,
      }),
    );
  });

  it('retains a native subscription with a $0 recurring item, trial and no legacy ID', async () => {
    const { client } = makeClient({
      data: {
        activeSubscription: {
          ...liteSubscription,
          currentBillingCycle: null,
          trialEndsAt: '2026-12-05T12:00:00Z',
          legacySubscriptionId: null,
          pendingUpdate: null,
          items: [recurringItem('starter')],
        },
      },
    });
    await expect(client.getActiveSubscription(SHOP_GID)).resolves.toMatchObject(
      {
        planHandle: 'starter',
        legacySubscriptionId: null,
        currentBillingCycle: null,
        trialEndsAt: new Date('2026-12-05T12:00:00Z'),
      },
    );
  });

  it('retains a legacy GID for a recurring item without a plan handle', async () => {
    const { client } = makeClient({
      data: {
        activeSubscription: {
          ...liteSubscription,
          items: [recurringItem(null)],
        },
      },
    });
    await expect(client.getActiveSubscription(SHOP_GID)).resolves.toMatchObject(
      {
        planHandle: null,
        legacySubscriptionId: LEGACY_GID,
      },
    );
  });

  it('only returns absence from a clean, explicit null', async () => {
    const { client } = makeClient({ data: { activeSubscription: null } });
    await expect(client.getActiveSubscription(SHOP_GID)).resolves.toBeNull();
    const resultWithErrors = makeClient({
      data: { activeSubscription: null },
      errors: [{ message: 'token-protected error payload' }],
    });
    await expect(
      resultWithErrors.client.getActiveSubscription(SHOP_GID),
    ).rejects.toMatchObject({
      reason: 'graphql_error',
      message: 'Shopify Partner subscription lookup failed (graphql_error).',
    });
  });

  it.each([
    { app: { id: 'gid://shopify/App/999' } },
    { shop: { id: 'gid://shopify/Shop/999' } },
    {
      currentBillingCycle: {
        startTime: '2026-02-30T00:00:00Z',
        endTime: '2026-03-30T00:00:00Z',
      },
    },
    { items: [recurringItem('lite'), recurringItem('starter')] },
  ])('throws for an unverifiable non-null subscription', async (override) => {
    const { client } = makeClient({
      data: { activeSubscription: { ...liteSubscription, ...override } },
    });
    await expect(client.getActiveSubscription(SHOP_GID)).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  it('rejects a missing or malformed response and stops transport failures leaking headers', async () => {
    const { client, post } = makeClient({ data: {} });
    await expect(client.getActiveSubscription(SHOP_GID)).rejects.toMatchObject({
      reason: 'invalid_response',
    });
    post.mockReturnValue(throwError(() => new Error(TEST_TOKEN)));
    await expect(client.getActiveSubscription(SHOP_GID)).rejects.toMatchObject({
      reason: 'request_failed',
      message: 'Shopify Partner subscription lookup failed (request_failed).',
    });
  });

  it('refuses invalid shop identifiers and refuses to make a request without credentials', async () => {
    const unavailable = makeClient({}, false);
    await expect(
      unavailable.client.getActiveSubscription(SHOP_GID),
    ).rejects.toMatchObject({ reason: 'not_configured' });
    expect(unavailable.post).not.toHaveBeenCalled();
    const { client, post } = makeClient({});
    await expect(
      client.getActiveSubscription('store.myshopify.com'),
    ).rejects.toMatchObject({ reason: 'invalid_shop' });
    expect(post).not.toHaveBeenCalled();
  });

  it('limits concurrent reads to four per rolling second and waits out Shopify throttling', async () => {
    jest.useFakeTimers();
    try {
      const { client, post } = makeClient({
        data: { activeSubscription: null },
      });
      await Promise.all(
        Array.from({ length: 4 }, () => client.getActiveSubscription(SHOP_GID)),
      );
      await expect(
        client.getActiveSubscription(SHOP_GID),
      ).rejects.toMatchObject({ reason: 'rate_limited' });
      expect(post).toHaveBeenCalledTimes(4);

      jest.advanceTimersByTime(1_000);
      post.mockReturnValueOnce(
        of({ data: { errors: [{ extensions: { code: '429' } }] } }),
      );
      await expect(
        client.getActiveSubscription(SHOP_GID),
      ).rejects.toMatchObject({ reason: 'rate_limited' });
      await expect(
        client.getActiveSubscription(SHOP_GID),
      ).rejects.toMatchObject({ reason: 'rate_limited' });
      expect(post).toHaveBeenCalledTimes(5);

      jest.advanceTimersByTime(1_000);
      await expect(client.getActiveSubscription(SHOP_GID)).resolves.toBeNull();
      expect(post).toHaveBeenCalledTimes(6);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('getMeterUsage', () => {
    const usageSubscription = (items: unknown[]) => ({
      data: {
        activeSubscription: {
          app: { id: APP_GID },
          shop: { id: SHOP_GID },
          currentBillingCycle: {
            startTime: '2026-12-01T00:00:00Z',
            endTime: '2026-12-31T00:00:00Z',
          },
          items,
        },
      },
    });

    it('reads the meter usage for the current cycle', async () => {
      const { client, post } = makeClient(
        usageSubscription([
          { handle: 'pro', usage: null },
          {
            handle: 'extra-message',
            usage: {
              quantity: 12,
              cost: { amount: '0.3', currencyCode: 'USD' },
            },
          },
        ]),
      );
      await expect(
        client.getMeterUsage(SHOP_GID, 'extra-message'),
      ).resolves.toEqual({
        currentBillingCycle: {
          startTime: new Date('2026-12-01T00:00:00Z'),
          endTime: new Date('2026-12-31T00:00:00Z'),
        },
        quantity: 12,
        cost: { amount: '0.3', currencyCode: 'USD' },
      });
      expect(
        (post.mock.calls[0] as [string, { query: string }])[1].query,
      ).toContain('AkeedMeterUsage');
    });

    it('reports no quantity when the subscription has no such meter', async () => {
      const { client } = makeClient(
        usageSubscription([{ handle: 'pro', usage: null }]),
      );
      await expect(
        client.getMeterUsage(SHOP_GID, 'extra-message'),
      ).resolves.toMatchObject({ quantity: null, cost: null });
    });

    it('rejects a malformed usage amount', async () => {
      const { client } = makeClient(
        usageSubscription([
          {
            handle: 'extra-message',
            usage: {
              quantity: 1,
              cost: { amount: '1e3', currencyCode: 'USD' },
            },
          },
        ]),
      );
      await expect(
        client.getMeterUsage(SHOP_GID, 'extra-message'),
      ).rejects.toMatchObject({ reason: 'invalid_response' });
    });
  });
});
