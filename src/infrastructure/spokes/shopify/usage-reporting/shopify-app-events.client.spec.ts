import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { of, throwError } from 'rxjs';
import type { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from '../../../../shared/config/shopify-overage.config';
import {
  ShopifyAppEventsClient,
  classifyEventError,
} from './shopify-app-events.client';

function axiosError(status: number, data: unknown = {}) {
  return new AxiosError('failed', String(status), undefined, undefined, {
    status,
    data,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse);
}

function ok(status: number, headers: Record<string, string> = {}) {
  return of({ status, data: { success: true }, headers } as AxiosResponse);
}

const event = {
  shopGid: 'gid://shopify/Shop/42',
  idempotencyKey: 'akeed-ovg-1',
  value: 1 as const,
  timestamp: '2026-12-10T11:00:00.000Z',
};

function client(post: jest.Mock, env: Record<string, string> = {}) {
  const config = new ConfigService({
    SHOPIFY_API_KEY: 'client-id',
    SHOPIFY_API_SECRET: 'client-secret',
    [SHOPIFY_OVERAGE_CONFIG]: parseShopifyOverageConfig({}),
    ...env,
  });
  return new ShopifyAppEventsClient({ post } as unknown as HttpService, config);
}

describe('ShopifyAppEventsClient', () => {
  it('gets a client-credentials token once and sends the event', async () => {
    const post = jest.fn<unknown, [string, unknown?, unknown?]>(
      (url: string) =>
        url.endsWith('/auth/access_token')
          ? of({
              status: 200,
              data: { access_token: 'tok', token_type: 'Bearer' },
            })
          : ok(202),
    );
    const events = client(post);
    expect(await events.send(event)).toEqual({
      outcome: 'accepted',
      replay: false,
    });
    expect(await events.send(event)).toEqual({
      outcome: 'accepted',
      replay: false,
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[0][1]).toEqual({
      client_id: 'client-id',
      client_secret: 'client-secret',
      grant_type: 'client_credentials',
    });
    expect(post.mock.calls[1][0]).toBe(
      'https://api.shopify.com/app/2026-10/events',
    );
    expect(post.mock.calls[1][1]).toEqual({
      shop_id: 'gid://shopify/Shop/42',
      event_handle: 'extra-message',
      timestamp: '2026-12-10T11:00:00.000Z',
      idempotency_key: 'akeed-ovg-1',
      attributes: { value: 1 },
    });
    expect(
      (post.mock.calls[1][2] as { headers: Record<string, string> }).headers
        .Authorization,
    ).toBe('Bearer tok');
  });

  it('marks a replay of a key Shopify already has', async () => {
    const post = jest.fn<unknown, [string, unknown?, unknown?]>(
      (url: string) =>
        url.endsWith('/auth/access_token')
          ? of({ status: 200, data: { access_token: 'tok' } })
          : ok(202, { 'idempotent-replay': 'true' }),
    );
    expect(await client(post).send(event)).toEqual({
      outcome: 'accepted',
      replay: true,
    });
  });

  it('renews the token once after a 401', async () => {
    let tokens = 0;
    let events = 0;
    const post = jest.fn<unknown, [string, unknown?, unknown?]>(
      (url: string) => {
        if (url.endsWith('/auth/access_token'))
          return of({ status: 200, data: { access_token: `tok${++tokens}` } });
        return ++events === 1 ? throwError(() => axiosError(401)) : ok(202);
      },
    );
    expect(await client(post).send(event)).toMatchObject({
      outcome: 'accepted',
    });
    expect(tokens).toBe(2);
  });

  it('waits without credentials instead of failing the charge', async () => {
    const post = jest.fn();
    expect(
      await client(post, { SHOPIFY_API_KEY: '', SHOPIFY_API_SECRET: '' }).send(
        event,
      ),
    ).toEqual({ outcome: 'retry', code: 'not_configured' });
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a shop id that is not a Shop GID', async () => {
    expect(
      await client(jest.fn()).send({ ...event, shopGid: 'shop.myshopify.com' }),
    ).toEqual({ outcome: 'rejected', code: 'invalid_shop' });
  });
});

describe('classifyEventError', () => {
  it.each([
    [axiosError(409), { outcome: 'retry', code: 'in_flight' }],
    [axiosError(429), { outcome: 'retry', code: 'rate_limited' }],
    [axiosError(503), { outcome: 'retry', code: 'server_error' }],
    [axiosError(401), { outcome: 'retry', code: 'unauthorized' }],
    [axiosError(403, {}), { outcome: 'retry', code: 'forbidden' }],
    [
      axiosError(403, { errors: [{ code: 'not_installed' }] }),
      { outcome: 'not_installed' },
    ],
    [
      axiosError(400, { errors: [{ field: 'timestamp', code: 'invalid' }] }),
      { outcome: 'rejected', code: 'invalid' },
    ],
    [
      axiosError(422, { errors: 'odd' }),
      { outcome: 'rejected', code: 'http_422' },
    ],
    [new Error('socket hang up'), { outcome: 'retry', code: 'network' }],
  ])('classifies %#', (error, expected) => {
    expect(classifyEventError(error)).toEqual(expected);
  });
});
