import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CustomerRepliesService,
  type ReplyUser,
} from './customer-replies.service';
import { PhoneService } from '../../shared/services/phone.service';

const owner: ReplyUser = { userId: 'u1', orgId: 'org-1', role: 'owner' };
const target = {
  phone: '201000000000',
  currentPhone: '+201000000000',
  connectionId: null as string | null,
  receivedAt: new Date(Date.now() - 3_600_000).toISOString(),
  language: 'ar',
  integrationId: 'int-1',
  platformType: 'standalone',
  storeName: 'Elegance',
  integrationActive: true,
};

function build(
  overrides: {
    target?: Partial<typeof target> | null;
    existing?: unknown;
    count?: number;
    mode?: 'prepaid_credit' | 'periodic_plan';
    connection?: unknown;
    ownSending?: boolean;
  } = {},
) {
  const inquiries = {
    replyTarget: jest
      .fn()
      .mockResolvedValue(
        overrides.target === null ? null : { ...target, ...overrides.target },
      ),
    acknowledgeAll: jest.fn(),
  };
  const replies = {
    findByKey: jest.fn().mockResolvedValue(overrides.existing ?? null),
    countSince: jest.fn().mockResolvedValue(overrides.count ?? 0),
    create: jest.fn(),
  };
  const dispatches = { claim: jest.fn() };
  const accounting = {
    mode: jest.fn().mockReturnValue(overrides.mode ?? 'prepaid_credit'),
  };
  const connections = {
    findByOrg: jest.fn().mockResolvedValue(overrides.connection ?? null),
  };
  const config = new ConfigService({
    WA_PHONE_NUMBER_ID: 'shared',
    whatsappOwnNumber: { sendingEnabled: overrides.ownSending ?? true },
  });
  const service = new CustomerRepliesService(
    inquiries as never,
    replies as never,
    dispatches as never,
    accounting as never,
    connections as never,
    new PhoneService(),
    config,
    { sendFreeFormText: jest.fn() } as never,
  );
  return { service, replies, dispatches };
}

async function code(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return ((error as HttpException).getResponse() as { code: string }).code;
  }
  throw new Error('expected a refusal');
}

describe('CustomerRepliesService', () => {
  const input = { body: 'Hello', idempotencyKey: 'key-12345678' };

  it('refuses viewers before reading anything', async () => {
    const { service, replies } = build();
    await expect(
      code(service.send({ ...owner, role: 'viewer' }, 'v1', input)),
    ).resolves.toBe('CUSTOMER_REPLY_FORBIDDEN');
    expect(replies.findByKey).not.toHaveBeenCalled();
  });

  it('refuses an empty reply', async () => {
    const { service } = build();
    await expect(
      code(service.send(owner, 'v1', { ...input, body: '  ' })),
    ).resolves.toBe('CUSTOMER_REPLY_INVALID');
  });

  it('refuses a key already used for another reply', async () => {
    const { service } = build({
      existing: { verificationId: 'v2', body: 'Hello', state: 'sent' },
    });
    await expect(code(service.send(owner, 'v1', input))).resolves.toBe(
      'CUSTOMER_REPLY_IDEMPOTENCY_CONFLICT',
    );
  });

  it('refuses when the order number changed since the customer wrote', async () => {
    const { service } = build({ target: { currentPhone: '+201111111111' } });
    await expect(code(service.send(owner, 'v1', input))).resolves.toBe(
      'CUSTOMER_REPLY_UNAVAILABLE',
    );
  });

  it('refuses a store that has disconnected the number the customer wrote to', async () => {
    const { service, dispatches } = build({
      target: { connectionId: 'conn-1' },
      connection: null,
    });
    await expect(code(service.send(owner, 'v1', input))).resolves.toBe(
      'CUSTOMER_REPLY_SENDER_UNAVAILABLE',
    );
    expect(dispatches.claim).not.toHaveBeenCalled();
  });

  it('stops at 30 replies per order a day', async () => {
    const { service, replies } = build({ count: 30 });
    await expect(code(service.send(owner, 'v1', input))).resolves.toBe(
      'CUSTOMER_REPLY_RATE_LIMITED',
    );
    expect(replies.create).not.toHaveBeenCalled();
  });

  it('prices a reply in credits on standalone and in messages on Shopify', async () => {
    await expect(build().service.availability(owner, 'v1')).resolves.toEqual(
      expect.objectContaining({
        window_open: true,
        can_send: true,
        cost: { unit: 'credit', amount: 2 },
      }),
    );
    await expect(
      build({ mode: 'periodic_plan' }).service.availability(owner, 'v1'),
    ).resolves.toEqual(
      expect.objectContaining({ cost: { unit: 'message', amount: 1 } }),
    );
    await expect(
      build().service.availability({ ...owner, role: 'viewer' }, 'v1'),
    ).resolves.toEqual(expect.objectContaining({ can_send: false }));
    await expect(
      build({
        target: {
          receivedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
        },
      }).service.availability(owner, 'v1'),
    ).resolves.toEqual(
      expect.objectContaining({ window_open: false, can_send: false }),
    );
  });
});
