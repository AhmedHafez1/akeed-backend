import { ConfigService } from '@nestjs/config';
import { DepositWorkflowService } from './deposit-workflow.service';
import type { DepositAction } from '../../shared/deposits/deposit-handoff';

const user = {
  userId: 'merchant-1',
  orgId: 'org-1',
  role: 'owner',
  source: 'shopify',
} as const;

const row = {
  id: 'deposit-1',
  orgId: 'org-1',
  verificationId: 'verification-1',
  state: 'received',
  revision: 2,
  amountMinor: 10_000,
  currency: 'EGP',
  balance: null,
  handoffState: 'pending',
  storeSyncState: 'pending',
  reasonCode: null,
  dueAt: null,
  overdueAt: null,
  lastOutboundReply: null,
  canceledAt: null,
  cancelClaimedAt: null,
};

function setup(result: 'applied' | 'replayed' | 'conflict') {
  const queue = {
    schedule: jest.fn(() => Promise.resolve()),
    // A Redis that never answers must not hold the merchant's response.
    kickSync: jest.fn(() => new Promise<void>(() => undefined)),
    kickReplies: jest.fn(() => new Promise<void>(() => undefined)),
  };
  const deposits = {
    decide: jest.fn(() => Promise.resolve(result)),
    current: jest.fn(() => Promise.resolve({ deposit: row })),
  };
  const receipts = { latest: jest.fn(() => Promise.resolve(undefined)) };
  const service = new DepositWorkflowService(
    deposits as never,
    receipts as never,
    {} as never,
    {} as never,
    new ConfigService({}),
    queue as never,
  );
  const decide = (action: DepositAction) =>
    service.decide(user, 'verification-1', {
      action,
      expectedRevision: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000001',
    });
  return { decide, queue, deposits };
}

describe('DepositWorkflowService.decide', () => {
  it('answers at once and queues the store sync and the customer reply', async () => {
    const { decide, queue } = setup('applied');
    await expect(decide('received')).resolves.toMatchObject({
      id: 'deposit-1',
      state: 'received',
      syncState: 'pending',
    });
    expect(queue.kickSync).toHaveBeenCalledWith(
      'org-1',
      'deposit-1',
      'decision',
    );
    expect(queue.kickReplies).toHaveBeenCalledTimes(1);
  });

  it('queues again for a replayed decision, which changes nothing twice', async () => {
    const { decide, queue, deposits } = setup('replayed');
    await decide('received');
    expect(deposits.decide).toHaveBeenCalledTimes(1);
    expect(queue.kickSync).toHaveBeenCalledTimes(1);
  });

  it('queues no reply for decisions without a customer message', async () => {
    const { decide, queue } = setup('applied');
    await decide('waive');
    expect(queue.kickSync).toHaveBeenCalledTimes(1);
    expect(queue.kickReplies).not.toHaveBeenCalled();
  });

  it('queues no sync for the refund check, which leaves no store work', async () => {
    const { decide, queue } = setup('applied');
    await decide('mark_refund_reviewed');
    expect(queue.kickSync).not.toHaveBeenCalled();
  });

  it('queues nothing for a conflicting decision', async () => {
    const { decide, queue } = setup('conflict');
    await expect(decide('received')).rejects.toMatchObject({
      response: { code: 'DEPOSIT_STATE_CONFLICT' },
    });
    expect(queue.kickSync).not.toHaveBeenCalled();
    expect(queue.kickReplies).not.toHaveBeenCalled();
  });

  it('refuses a viewer before touching the deposit', async () => {
    const { queue, deposits } = setup('applied');
    const service = new DepositWorkflowService(
      deposits as never,
      {} as never,
      {} as never,
      {} as never,
      new ConfigService({}),
      queue as never,
    );
    await expect(
      service.decide({ ...user, role: 'viewer' }, 'verification-1', {
        action: 'received',
        expectedRevision: 1,
        idempotencyKey: '00000000-0000-4000-8000-000000000001',
      }),
    ).rejects.toMatchObject({
      response: { code: 'VERIFICATION_ROLE_REQUIRED' },
    });
    expect(deposits.decide).not.toHaveBeenCalled();
  });
});

describe('DepositWorkflowService.sync', () => {
  function syncSetup(
    state: Partial<{
      storeSyncState: string;
      nextSyncAt: string | null;
      state: string;
      verificationStatus: string;
      decidedAt: string | null;
    }>,
    lease: string | null = 'lease',
  ) {
    const queue = { kickSync: jest.fn(() => Promise.resolve()) };
    const deposits = {
      claimSynchronization: jest.fn(() => Promise.resolve(lease ?? undefined)),
      releaseSynchronization: jest.fn(() => Promise.resolve()),
      // An inactive integration ends the pass without store calls.
      context: jest.fn(() => Promise.resolve({ active: false })),
      syncState: jest.fn(() =>
        Promise.resolve({
          state: 'received',
          storeSyncState: 'pending',
          nextSyncAt: null,
          syncAttempts: 0,
          handoffState: 'ready',
          decidedAt: null,
          integrationId: 'integration-1',
          verificationId: 'verification-1',
          verificationStatus: 'awaiting_deposit',
          ...state,
        }),
      ),
    };
    const service = new DepositWorkflowService(
      deposits as never,
      {} as never,
      {} as never,
      {} as never,
      new ConfigService({}),
      queue as never,
    );
    return { service, queue, deposits };
  }

  it('queues a settled follow-up when the pass ends still pending and due', async () => {
    const { service, queue, deposits } = syncSetup({});
    await service.sync('org-1', 'deposit-1', { trigger: 'decision' });
    expect(deposits.releaseSynchronization).toHaveBeenCalledWith(
      'org-1',
      'deposit-1',
      'lease',
    );
    expect(queue.kickSync).toHaveBeenCalledWith(
      'org-1',
      'deposit-1',
      'follow_up',
      3_000,
      1,
    );
  });

  it('leaves a backed-off retry to its time and a synced deposit alone', async () => {
    const later = syncSetup({
      nextSyncAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await later.service.sync('org-1', 'deposit-1');
    expect(later.queue.kickSync).not.toHaveBeenCalled();

    const synced = syncSetup({ storeSyncState: 'synced' });
    await synced.service.sync('org-1', 'deposit-1');
    expect(synced.queue.kickSync).not.toHaveBeenCalled();
  });

  it('stops at the follow-up cap', async () => {
    const { service, queue } = syncSetup({});
    await service.sync('org-1', 'deposit-1', {
      trigger: 'follow_up',
      followUps: 3,
    });
    expect(queue.kickSync).not.toHaveBeenCalled();
  });

  it('skips a deposit another worker is syncing; that worker re-checks after release', async () => {
    const { service, queue, deposits } = syncSetup({}, null);
    await service.sync('org-1', 'deposit-1', { trigger: 'order_changed' });
    expect(deposits.context).not.toHaveBeenCalled();
    expect(deposits.releaseSynchronization).not.toHaveBeenCalled();
    expect(queue.kickSync).not.toHaveBeenCalled();
  });
});
