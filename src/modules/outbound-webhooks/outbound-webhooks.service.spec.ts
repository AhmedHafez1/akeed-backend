import type { ConfigService } from '@nestjs/config';
import type { RestrictedLookup } from '../../shared/http/restricted-http';
import { decryptToken } from '../../shared/utils/token-encryption.util';
import type {
  NewSecret,
  OutboundWebhookEndpointRow,
  OutboundWebhooksRepository,
  SaveEndpointInput,
} from '../../infrastructure/database/repositories/outbound-webhooks.repository';
import type { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';
import {
  OutboundWebhooksService,
  SECRET_ROTATION_GRACE_MS,
} from './outbound-webhooks.service';

const KEY = 'b'.repeat(64);
const owner = { orgId: 'org-1', role: 'owner' as const };
const viewer = { orgId: 'org-1', role: 'viewer' as const };
const lookup: RestrictedLookup = (hostname) =>
  hostname === 'hooks.example.com'
    ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
    : hostname === 'internal.example.com'
      ? Promise.resolve([{ address: '10.1.2.3', family: 4 }])
      : Promise.reject(new Error('ENOTFOUND'));

function row(
  overrides: Partial<OutboundWebhookEndpointRow> = {},
): OutboundWebhookEndpointRow {
  return {
    id: 'endpoint-1',
    orgId: 'org-1',
    url: 'https://hooks.example.com/akeed',
    enabled: true,
    events: ['order.confirmed'],
    signingSecretEncrypted: 'v1:a:b:c',
    secretLast4: 'abcd',
    secretRotatedAt: '2026-12-01T00:00:00Z',
    previousSecretEncrypted: null,
    previousSecretExpiresAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function setup(existing: OutboundWebhookEndpointRow | null = null) {
  const repo = {
    findEndpoint: jest.fn((orgId: string) =>
      Promise.resolve(existing && existing.orgId === orgId ? existing : null),
    ),
    createEndpoint: jest.fn((input: SaveEndpointInput, secret: NewSecret) =>
      Promise.resolve(
        row({
          ...input,
          signingSecretEncrypted: secret.encrypted,
          secretLast4: secret.last4,
        }),
      ),
    ),
    updateEndpoint: jest.fn((input: SaveEndpointInput) =>
      Promise.resolve(row({ ...input })),
    ),
    rotateSecret: jest.fn((_orgId: string, secret: NewSecret) =>
      Promise.resolve(
        existing
          ? row({
              signingSecretEncrypted: secret.encrypted,
              secretLast4: secret.last4,
            })
          : null,
      ),
    ),
    deleteEndpoint: jest.fn(() => Promise.resolve(existing !== null)),
    listRecentEvents: jest.fn(() => Promise.resolve([])),
    insertTestEvent: jest.fn(() => Promise.resolve(undefined)),
    settle: jest.fn(() => Promise.resolve(true)),
  };
  const delivery = {
    send: jest.fn(() => Promise.resolve({ kind: 'response', status: 204 })),
  };
  const config = { getOrThrow: () => KEY } as unknown as ConfigService;
  const service = new OutboundWebhooksService(
    repo as unknown as OutboundWebhooksRepository,
    delivery as unknown as OutboundWebhookDeliveryService,
    config,
    lookup,
  );
  return { service, repo, delivery };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { getResponse(): { code?: string } }).getResponse().code;
  }
  return undefined;
}

const valid = {
  url: 'https://hooks.example.com/akeed',
  enabled: true,
  events: ['order.canceled', 'order.confirmed'],
};

describe('OutboundWebhooksService', () => {
  it('creates an endpoint and returns its secret once, stored only encrypted', async () => {
    const { service, repo } = setup();
    const result = await service.save(owner, valid);
    expect(result.signingSecret).toMatch(/^whsec_/);
    const [input, secret] = repo.createEndpoint.mock.calls[0];
    expect(input).toEqual({
      orgId: 'org-1',
      url: 'https://hooks.example.com/akeed',
      enabled: true,
      events: ['order.confirmed', 'order.canceled'],
    });
    expect(secret.encrypted).toMatch(/^v1:/);
    expect(secret.encrypted).not.toContain(result.signingSecret);
    expect(decryptToken(secret.encrypted, KEY)).toBe(result.signingSecret);
    expect(JSON.stringify(result.config)).not.toContain(result.signingSecret);
  });

  it('updates an existing endpoint without returning any secret', async () => {
    const { service, repo } = setup(row());
    const result = await service.save(owner, { ...valid, enabled: false });
    expect(result.signingSecret).toBeUndefined();
    expect(repo.createEndpoint).not.toHaveBeenCalled();
    expect(repo.updateEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', enabled: false }),
    );
  });

  it('never returns the secret when reading', async () => {
    const { service } = setup(row());
    const config = await service.get(owner);
    expect(config).not.toHaveProperty('signingSecretEncrypted');
    expect(config).not.toHaveProperty('previousSecretEncrypted');
    expect(config?.secretLast4).toBe('abcd');
  });

  it('reads only the caller organization', async () => {
    const { service } = setup(row({ orgId: 'org-2' }));
    expect(await service.get(owner)).toBeNull();
    expect(await codeOf(service.sendTest(owner))).toBe(
      'OUTBOUND_WEBHOOK_NOT_CONFIGURED',
    );
  });

  it.each([
    ['save', (s: OutboundWebhooksService) => s.save(viewer, valid)],
    ['rotate', (s: OutboundWebhooksService) => s.rotateSecret(viewer)],
    ['remove', (s: OutboundWebhooksService) => s.remove(viewer)],
    ['test', (s: OutboundWebhooksService) => s.sendTest(viewer)],
  ])('refuses %s to a viewer', async (_name, call) => {
    const { service, repo } = setup(row());
    expect(await codeOf(call(service))).toBe('OUTBOUND_WEBHOOK_ROLE_REQUIRED');
    expect(repo.updateEndpoint).not.toHaveBeenCalled();
    expect(repo.rotateSecret).not.toHaveBeenCalled();
    expect(repo.deleteEndpoint).not.toHaveBeenCalled();
  });

  it.each([
    ['http://hooks.example.com/', 'OUTBOUND_WEBHOOK_URL_INVALID'],
    ['https://hooks.example.com:8443/', 'OUTBOUND_WEBHOOK_URL_INVALID'],
    ['https://u:p@hooks.example.com/', 'OUTBOUND_WEBHOOK_URL_INVALID'],
    ['', 'OUTBOUND_WEBHOOK_URL_INVALID'],
    ['https://internal.example.com/', 'OUTBOUND_WEBHOOK_URL_NOT_PUBLIC'],
    ['https://127.0.0.1/', 'OUTBOUND_WEBHOOK_URL_NOT_PUBLIC'],
    ['https://169.254.169.254/', 'OUTBOUND_WEBHOOK_URL_NOT_PUBLIC'],
  ])('refuses the URL %s', async (url, code) => {
    const { service, repo } = setup();
    expect(await codeOf(service.save(owner, { ...valid, url }))).toBe(code);
    expect(repo.createEndpoint).not.toHaveBeenCalled();
  });

  it.each([[[]], [['order.shipped']], [['order.confirmed', 'webhook.test']]])(
    'refuses the events %j',
    async (events) => {
      const { service } = setup();
      expect(await codeOf(service.save(owner, { ...valid, events }))).toBe(
        'OUTBOUND_WEBHOOK_EVENTS_INVALID',
      );
    },
  );

  it('rotates the secret, keeping the old one for the grace period', async () => {
    const { service, repo } = setup(row());
    const result = await service.rotateSecret(owner);
    expect(result.signingSecret).toMatch(/^whsec_/);
    expect(repo.rotateSecret).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        encrypted: expect.stringMatching(/^v1:/) as string,
      }),
      SECRET_ROTATION_GRACE_MS,
    );
  });

  it('sends a test, records it, and limits how often', async () => {
    const { service, repo, delivery } = setup(row({ enabled: false }));
    const result = await service.sendTest(owner);
    expect(result).toMatchObject({
      delivered: true,
      statusCode: 204,
      errorCode: null,
    });
    expect(delivery.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'endpoint-1' }),
      expect.objectContaining({ type: 'webhook.test' }),
    );
    expect(repo.insertTestEvent).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', endpointId: 'endpoint-1' }),
    );
    expect(repo.settle).toHaveBeenCalledWith(
      expect.objectContaining({ id: result.eventId, orgId: 'org-1' }),
      { state: 'delivered', statusCode: 204 },
    );
    expect(await codeOf(service.sendTest(owner))).toBe(
      'OUTBOUND_WEBHOOK_TEST_RATE_LIMITED',
    );
  });

  it('reports a failed test with its code', async () => {
    const { service, delivery, repo } = setup(row());
    delivery.send.mockResolvedValueOnce({
      kind: 'error',
      code: 'timeout',
    } as never);
    const result = await service.sendTest(owner);
    expect(result).toMatchObject({
      delivered: false,
      statusCode: null,
      errorCode: 'timeout',
    });
    expect(repo.settle).toHaveBeenCalledWith(expect.anything(), {
      state: 'failed',
      statusCode: null,
      errorCode: 'timeout',
    });
  });

  it('bounds the delivery list', async () => {
    const { service, repo } = setup(row());
    await service.listDeliveries(owner, 1000);
    expect(repo.listRecentEvents).toHaveBeenCalledWith('org-1', 50);
    await service.listDeliveries(owner, 0);
    expect(repo.listRecentEvents).toHaveBeenLastCalledWith('org-1', 20);
  });
});
