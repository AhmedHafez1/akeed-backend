import { DatabaseTimeoutError } from '../../../shared/errors/database-timeout.error';
import type { DrizzleDB } from '../database.provider';
import { MetaWebhookEventsRepository } from './meta-webhook-events.repository';

const events = [
  {
    dedupeHash: 'hash',
    field: null,
    wabaId: null,
    phoneNumberId: null,
    payload: '{}',
  },
];

function repositoryWith(transaction: jest.Mock) {
  return new MetaWebhookEventsRepository({
    transaction,
  } as unknown as DrizzleDB);
}

describe('MetaWebhookEventsRepository.insertManyPrepared', () => {
  const prepare = jest.fn((payload: string) => Promise.resolve(payload));

  it('runs the intake transaction once more after a missed deadline', async () => {
    const transaction = jest
      .fn()
      .mockRejectedValueOnce(
        new Error('wrapped', {
          cause: new DatabaseTimeoutError('transaction', 8_000),
        }),
      )
      .mockResolvedValueOnce([{ id: 'event-1' }]);

    await expect(
      repositoryWith(transaction).insertManyPrepared(events, 'due', prepare),
    ).resolves.toEqual([{ id: 'event-1' }]);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second missed deadline', async () => {
    const timeout = new DatabaseTimeoutError('transaction', 8_000);
    const transaction = jest.fn().mockRejectedValue(timeout);

    await expect(
      repositoryWith(transaction).insertManyPrepared(events, 'due', prepare),
    ).rejects.toBe(timeout);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('does not rerun a transaction that failed for another reason', async () => {
    const failure = new Error('constraint');
    const transaction = jest.fn().mockRejectedValue(failure);

    await expect(
      repositoryWith(transaction).insertManyPrepared(events, 'due', prepare),
    ).rejects.toBe(failure);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
