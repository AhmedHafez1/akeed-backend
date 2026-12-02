import type { ConfigService } from '@nestjs/config';
import {
  RestrictedHttpError,
  type RestrictedHttp,
  type RestrictedHttpRequest,
} from '../../shared/http/restricted-http';
import { computeSignature } from '../../shared/outbound-webhooks/outbound-webhook-signature';
import { encryptToken } from '../../shared/utils/token-encryption.util';
import type {
  OutboundWebhookEndpointRow,
  OutboundWebhookEventRow,
  OutboundWebhooksRepository,
} from '../../infrastructure/database/repositories/outbound-webhooks.repository';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';

const KEY = 'a'.repeat(64);
const NOW = Date.parse('2026-12-02T15:00:00Z');
const SECRET = 'whsec_current_secret_value';
const OLD_SECRET = 'whsec_previous_secret_value';

function endpoint(
  overrides: Partial<OutboundWebhookEndpointRow> = {},
): OutboundWebhookEndpointRow {
  return {
    id: 'endpoint-1',
    orgId: 'org-1',
    url: 'https://hooks.example.com/akeed',
    enabled: true,
    events: ['order.confirmed', 'order.canceled'],
    signingSecretEncrypted: encryptToken(SECRET, KEY),
    secretLast4: 'alue',
    secretRotatedAt: '2026-12-01T00:00:00Z',
    previousSecretEncrypted: null,
    previousSecretExpiresAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function event(
  overrides: Partial<OutboundWebhookEventRow> = {},
): OutboundWebhookEventRow {
  return {
    id: 'evt_0123456789abcdef0123456789abcdef',
    orgId: 'org-1',
    endpointId: 'endpoint-1',
    type: 'order.confirmed',
    verificationId: 'ver-1',
    orderId: 'ord-1',
    dedupeKey: 'order.confirmed:ver-1:1',
    payload: {
      id: 'evt_0123456789abcdef0123456789abcdef',
      type: 'order.confirmed',
      data: { externalOrderId: 'EXT-1', status: 'confirmed' },
    },
    state: 'delivering',
    attempts: 1,
    nextAttemptAt: null,
    leaseUntil: '2026-12-02T15:02:00Z',
    lastAttemptAt: '2026-12-02T15:00:00Z',
    lastStatusCode: null,
    lastErrorCode: null,
    deliveredAt: null,
    expiresAt: '2026-12-03T15:00:00Z',
    createdAt: '2026-12-02T15:00:00Z',
    ...overrides,
  };
}

function setup(options: {
  endpoint?: OutboundWebhookEndpointRow | null;
  respond?: (request: RestrictedHttpRequest) => Promise<{
    status: number;
    headers?: Record<string, string>;
  }>;
  claims?: OutboundWebhookEventRow[][];
}) {
  const requests: RestrictedHttpRequest[] = [];
  const claims = [...(options.claims ?? [])];
  const repo = {
    findEndpoint: jest.fn(() =>
      Promise.resolve(
        options.endpoint === undefined ? endpoint() : options.endpoint,
      ),
    ),
    claimDue: jest.fn(() => Promise.resolve(claims.shift() ?? [])),
    settle: jest.fn(() => Promise.resolve(true)),
    purgeOlderThan: jest.fn(() => Promise.resolve(3)),
  };
  const http: RestrictedHttp = async (request) => {
    requests.push(request);
    const response = options.respond
      ? await options.respond(request)
      : { status: 200 };
    return { headers: {}, body: Buffer.alloc(0), ...response };
  };
  const config = { getOrThrow: () => KEY } as unknown as ConfigService;
  const service = new OutboundWebhookDeliveryService(
    repo as unknown as OutboundWebhooksRepository,
    http,
    config,
  );
  service.clock = () => NOW;
  return { service, repo, requests };
}

describe('OutboundWebhookDeliveryService', () => {
  it('posts the stored payload, signed, and records the delivery', async () => {
    const { service, repo, requests } = setup({});
    await service.deliverClaimed(event());

    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toBe('https://hooks.example.com/akeed');
    expect(request.method).toBe('POST');
    expect(request.contentType).toBe('application/json');
    expect(JSON.parse(request.body!)).toEqual(event().payload);
    const timestamp = Number(request.akeedHeaders!['X-Akeed-Timestamp']);
    expect(timestamp).toBe(NOW / 1000);
    expect(request.akeedHeaders).toMatchObject({
      'X-Akeed-Event-Id': event().id,
      'X-Akeed-Event-Type': 'order.confirmed',
      'X-Akeed-Signature': `v1=${computeSignature(SECRET, timestamp, request.body!)}`,
    });
    expect(repo.settle).toHaveBeenCalledWith(event(), {
      state: 'delivered',
      statusCode: 200,
    });
  });

  it('signs with the previous secret too while it is in its grace period', async () => {
    const rotated = endpoint({
      previousSecretEncrypted: encryptToken(OLD_SECRET, KEY),
      previousSecretExpiresAt: new Date(NOW + 60_000).toISOString(),
    });
    const { service, requests } = setup({ endpoint: rotated });
    await service.deliverClaimed(event());
    const body = requests[0].body!;
    expect(requests[0].akeedHeaders!['X-Akeed-Signature']).toBe(
      `v1=${computeSignature(SECRET, NOW / 1000, body)},v1=${computeSignature(OLD_SECRET, NOW / 1000, body)}`,
    );

    const expired = endpoint({
      previousSecretEncrypted: encryptToken(OLD_SECRET, KEY),
      previousSecretExpiresAt: new Date(NOW - 1).toISOString(),
    });
    const later = setup({ endpoint: expired });
    await later.service.deliverClaimed(event());
    expect(later.requests[0].akeedHeaders!['X-Akeed-Signature']).not.toContain(
      ',',
    );
  });

  it('schedules a retry on a 503 and keeps the same event id', async () => {
    const { service, repo, requests } = setup({
      respond: () => Promise.resolve({ status: 503 }),
    });
    await service.deliverClaimed(event({ attempts: 2 }));
    expect(requests[0].akeedHeaders!['X-Akeed-Event-Id']).toBe(event().id);
    expect(repo.settle).toHaveBeenCalledWith(
      expect.objectContaining({ attempts: 2 }),
      expect.objectContaining({
        state: 'pending',
        statusCode: 503,
        errorCode: 'http_503',
      }),
    );
  });

  it('fails a 400 without retrying', async () => {
    const { service, repo } = setup({
      respond: () => Promise.resolve({ status: 400 }),
    });
    await service.deliverClaimed(event());
    expect(repo.settle).toHaveBeenCalledWith(expect.anything(), {
      state: 'failed',
      statusCode: 400,
      errorCode: 'http_400',
    });
  });

  it('retries a timeout and gives up on a refused redirect', async () => {
    const timeout = setup({
      respond: () =>
        Promise.reject(new RestrictedHttpError('timeout', 'hooks.example.com')),
    });
    await timeout.service.deliverClaimed(event());
    expect(timeout.repo.settle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: 'pending', errorCode: 'timeout' }),
    );

    const redirect = setup({
      respond: () =>
        Promise.reject(
          new RestrictedHttpError('redirect', 'hooks.example.com'),
        ),
    });
    await redirect.service.deliverClaimed(event());
    expect(redirect.repo.settle).toHaveBeenCalledWith(expect.anything(), {
      state: 'failed',
      statusCode: null,
      errorCode: 'redirect',
    });
  });

  it('fails the event after the last attempt', async () => {
    const { service, repo } = setup({
      respond: () => Promise.resolve({ status: 500 }),
    });
    await service.deliverClaimed(event({ attempts: 8 }));
    expect(repo.settle).toHaveBeenCalledWith(expect.anything(), {
      state: 'failed',
      statusCode: 500,
      errorCode: 'http_500',
    });
  });

  it('skips an event whose endpoint is disabled, gone or replaced, without sending', async () => {
    for (const current of [
      endpoint({ enabled: false }),
      null,
      endpoint({ id: 'endpoint-2' }),
    ]) {
      const { service, repo, requests } = setup({ endpoint: current });
      await service.deliverClaimed(event());
      expect(requests).toHaveLength(0);
      expect(repo.settle).toHaveBeenCalledWith(expect.anything(), {
        state: 'skipped',
        statusCode: null,
        errorCode: 'endpoint_disabled',
      });
    }
  });

  it('fails an expired event without sending', async () => {
    const { service, repo, requests } = setup({});
    await service.deliverClaimed(
      event({ expiresAt: new Date(NOW).toISOString() }),
    );
    expect(requests).toHaveLength(0);
    expect(repo.settle).toHaveBeenCalledWith(expect.anything(), {
      state: 'failed',
      statusCode: null,
      errorCode: 'expired',
    });
  });

  it('never throws: a repository fault leaves the row to its lease', async () => {
    const { service, repo } = setup({});
    repo.settle.mockRejectedValueOnce(new Error('pool stalled'));
    await expect(service.deliverClaimed(event())).resolves.toBeUndefined();
  });

  it('claims batches until none are due', async () => {
    const { service, repo, requests } = setup({
      claims: [
        [event({ id: 'evt_a' }), event({ id: 'evt_b' })],
        [event({ id: 'evt_c' })],
      ],
    });
    expect(await service.deliverDue()).toBe(3);
    expect(requests).toHaveLength(3);
    expect(repo.claimDue).toHaveBeenCalledTimes(3);
  });
});
