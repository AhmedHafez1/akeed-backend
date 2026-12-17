import type { ConfigService } from '@nestjs/config';
import type { CustomerOrderOutcomesRepository } from '../../infrastructure/database/repositories/customer-order-outcomes.repository';
import { hashCustomerPhone } from '../../shared/customers/customer-phone-hash';
import {
  CUSTOMER_HISTORY_BATCH,
  CUSTOMER_HISTORY_BATCHES_PER_RUN,
} from './customer-history.constants';
import { CustomerHistoryService } from './customer-history.service';

const key = 'k'.repeat(32);

function build(pages: { verificationId: string; customerPhone: string }[][]) {
  const outcomes = {
    findUnrecorded: jest.fn(() => Promise.resolve(pages.shift() ?? [])),
    insertMany: jest.fn((rows: unknown[]) => Promise.resolve(rows.length)),
    refreshRecent: jest.fn(() => Promise.resolve(3)),
  };
  const config = {
    get: jest.fn(() => key),
  } as unknown as ConfigService;
  const service = new CustomerHistoryService(
    outcomes as unknown as CustomerOrderOutcomesRepository,
    config,
  );
  return { service, outcomes };
}

function page(size: number, prefix = 'v') {
  return Array.from({ length: size }, (_, i) => ({
    verificationId: `${prefix}-${i}`,
    customerPhone: '+201001234567',
  }));
}

describe('CustomerHistoryService.sync', () => {
  it('hashes the phone with the key and keeps no number', async () => {
    const { service, outcomes } = build([
      [{ verificationId: 'v-1', customerPhone: '+20 100 123 4567' }],
    ]);

    await expect(service.sync()).resolves.toEqual({
      recorded: 1,
      refreshed: 3,
      caughtUp: true,
    });
    expect(outcomes.insertMany).toHaveBeenCalledWith([
      {
        verificationId: 'v-1',
        phoneHash: hashCustomerPhone('201001234567', key),
        phoneCountry: 'EG',
      },
    ]);
    expect(JSON.stringify(outcomes.insertMany.mock.calls)).not.toContain(
      '1001234567',
    );
  });

  it('skips a phone with no digits', async () => {
    const { service, outcomes } = build([
      [{ verificationId: 'v-1', customerPhone: '' }],
    ]);
    await service.sync();
    expect(outcomes.insertMany).toHaveBeenCalledWith([]);
  });

  it('keeps reading full batches, then stops when one comes back short', async () => {
    const { service, outcomes } = build([
      page(CUSTOMER_HISTORY_BATCH, 'a'),
      page(2, 'b'),
    ]);
    const result = await service.sync();
    expect(outcomes.findUnrecorded).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      recorded: CUSTOMER_HISTORY_BATCH + 2,
      caughtUp: true,
    });
    expect(outcomes.refreshRecent).toHaveBeenCalledTimes(1);
  });

  it('stops after its batch limit and leaves the rest to the next run', async () => {
    const pages = Array.from(
      { length: CUSTOMER_HISTORY_BATCHES_PER_RUN + 2 },
      (_, i) => page(CUSTOMER_HISTORY_BATCH, `p${i}`),
    );
    const { service, outcomes } = build(pages);
    const result = await service.sync();
    expect(outcomes.findUnrecorded).toHaveBeenCalledTimes(
      CUSTOMER_HISTORY_BATCHES_PER_RUN,
    );
    expect(result.caughtUp).toBe(false);
    expect(outcomes.refreshRecent).toHaveBeenCalledTimes(1);
  });
});
