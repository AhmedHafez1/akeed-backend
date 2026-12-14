import { DEPOSIT_SYNC_JOB, DepositDeadlineQueue } from './deposit-queue';

describe('DepositDeadlineQueue', () => {
  it('debounces a sync per deposit and carries why it was queued', async () => {
    const add = jest.fn(() => Promise.resolve());
    const queue = new DepositDeadlineQueue({ add } as never);
    await queue.kickSync('org-1', 'deposit-1', 'order_changed', 3_000, 1);
    expect(add).toHaveBeenCalledWith(
      DEPOSIT_SYNC_JOB,
      {
        id: 'deposit-1',
        orgId: 'org-1',
        trigger: 'order_changed',
        followUps: 1,
      },
      expect.objectContaining({
        delay: 3_000,
        deduplication: {
          id: 'deposit-kick-deposit-1',
          ttl: 3_000,
          extend: true,
          replace: true,
        },
        attempts: 1,
      }),
    );
  });

  it('keeps a short window for an immediate sync', async () => {
    const add = jest.fn(() => Promise.resolve());
    await new DepositDeadlineQueue({ add } as never).kickSync(
      'org-1',
      'deposit-1',
      'decision',
    );
    expect(add).toHaveBeenCalledWith(
      DEPOSIT_SYNC_JOB,
      expect.anything(),
      expect.objectContaining({
        delay: 0,
        deduplication: expect.objectContaining({ ttl: 1_000 }) as unknown,
      }),
    );
  });

  it('leaves a lost enqueue to the sweep instead of failing the caller', async () => {
    const add = jest.fn(() => Promise.reject(new Error('redis down')));
    const queue = new DepositDeadlineQueue({ add } as never);
    await expect(
      queue.kickSync('org-1', 'deposit-1', 'decision'),
    ).resolves.toBeUndefined();
    await expect(queue.kickReplies()).resolves.toBeUndefined();
  });

  it('uses one job id for every reply sweep, so replies never run twice at once', async () => {
    const add = jest.fn<Promise<void>, [string, unknown, unknown]>(() =>
      Promise.resolve(),
    );
    const queue = new DepositDeadlineQueue({ add } as never);
    await queue.kickReplies();
    await queue.kickReplies();
    expect(add.mock.calls.map((call) => call[2])).toEqual([
      expect.objectContaining({ jobId: 'deposit_replies' }),
      expect.objectContaining({ jobId: 'deposit_replies' }),
    ]);
  });
});
