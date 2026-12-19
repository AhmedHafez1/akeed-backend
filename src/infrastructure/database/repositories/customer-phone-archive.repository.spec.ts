import { CustomerPhoneArchiveRepository } from './customer-phone-archive.repository';
import { PHONE_HISTORY_BATCH_MAX } from './customer-phone-archive.sql';
import type { DrizzleDB } from '../database.provider';

const hash = (n: number) => n.toString(16).padStart(64, '0');

describe('CustomerPhoneArchiveRepository.findPhoneHistory', () => {
  const execute = jest.fn();
  const repository = new CustomerPhoneArchiveRepository({
    execute,
  } as unknown as DrizzleDB);

  beforeEach(() => execute.mockReset());

  it('returns an empty map without a query for no phones', async () => {
    await expect(repository.findPhoneHistory([])).resolves.toEqual(new Map());
    expect(execute).not.toHaveBeenCalled();
  });

  it(`refuses more than ${PHONE_HISTORY_BATCH_MAX} distinct phones`, async () => {
    const phones = Array.from({ length: PHONE_HISTORY_BATCH_MAX + 1 }, (_, i) =>
      hash(i),
    );
    await expect(repository.findPhoneHistory(phones)).rejects.toThrow(
      RangeError,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('counts duplicates once toward the limit', async () => {
    execute.mockResolvedValue([]);
    const phones = Array.from({ length: PHONE_HISTORY_BATCH_MAX * 2 }, (_, i) =>
      hash(i % PHONE_HISTORY_BATCH_MAX),
    );
    await expect(repository.findPhoneHistory(phones)).resolves.toEqual(
      new Map(),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('maps rows to numeric counters keyed by hash', async () => {
    execute.mockResolvedValue([
      {
        phone_hash: hash(1),
        orders: '3',
        confirmed: 2,
        canceled_by_customer: 1,
        canceled_other: 0,
        no_reply: 0,
        no_whatsapp: 0,
        shipped: 1,
        stores: 2,
      },
    ]);
    const result = await repository.findPhoneHistory([hash(1)]);
    expect(result.get(hash(1))).toEqual({
      orders: 3,
      confirmed: 2,
      canceled_by_customer: 1,
      canceled_other: 0,
      no_reply: 0,
      no_whatsapp: 0,
      shipped: 1,
      stores: 2,
    });
  });
});

describe('CustomerPhoneArchiveRepository.findOrderHistory', () => {
  it('reads 100 order windows in one query, skipping an empty page', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new CustomerPhoneArchiveRepository({
      execute,
    } as unknown as DrizzleDB);
    await repo.findOrderHistory('org', []);
    expect(execute).not.toHaveBeenCalled();
    await repo.findOrderHistory(
      'org',
      Array.from({ length: 100 }, (_, i) => ({
        orderId: String(i),
        phoneHash: hash(1),
      })),
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
