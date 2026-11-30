import { Test } from '@nestjs/testing';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import { PublicStatsController } from './public-stats.controller';
import {
  PUBLIC_STATS_CACHE_TTL_MS,
  PublicStatsService,
} from './public-stats.service';

describe('PublicStatsService', () => {
  const now = Date.parse('2026-11-25T10:00:00.000Z');

  function setup() {
    const repository = {
      countCustomerConfirmedProductionOrders: jest.fn(() =>
        Promise.resolve(1234),
      ),
    };
    const integrations = {
      countActiveStores: jest.fn(() => Promise.resolve(42)),
    };
    const orders = {
      countProductionOrders: jest.fn(() => Promise.resolve(5678)),
    };
    const service = new PublicStatsService(
      repository as unknown as VerificationsRepository,
      integrations as unknown as IntegrationsRepository,
      orders as unknown as OrdersRepository,
    );
    return { repository, integrations, orders, service };
  }

  it('returns both order totals with the time they were read', async () => {
    const { service } = setup();
    await expect(service.getStats(now)).resolves.toEqual({
      confirmed_orders_total: 1234,
      processed_orders_total: 5678,
      active_stores_total: 42,
      as_of: '2026-11-25T10:00:00.000Z',
    });
  });

  it('serves the cached value until it expires', async () => {
    const { repository, integrations, orders, service } = setup();
    await service.getStats(now);
    await service.getStats(now + PUBLIC_STATS_CACHE_TTL_MS - 1);
    expect(
      repository.countCustomerConfirmedProductionOrders,
    ).toHaveBeenCalledTimes(1);
    expect(integrations.countActiveStores).toHaveBeenCalledTimes(1);
    expect(orders.countProductionOrders).toHaveBeenCalledTimes(1);

    repository.countCustomerConfirmedProductionOrders.mockResolvedValueOnce(
      1300,
    );
    orders.countProductionOrders.mockResolvedValueOnce(5700);
    await expect(
      service.getStats(now + PUBLIC_STATS_CACHE_TTL_MS),
    ).resolves.toEqual(
      expect.objectContaining({
        confirmed_orders_total: 1300,
        processed_orders_total: 5700,
      }),
    );
  });

  it('shares one query per aggregate between concurrent misses', async () => {
    const { repository, integrations, orders, service } = setup();
    await Promise.all([service.getStats(now), service.getStats(now)]);
    expect(
      repository.countCustomerConfirmedProductionOrders,
    ).toHaveBeenCalledTimes(1);
    expect(integrations.countActiveStores).toHaveBeenCalledTimes(1);
    expect(orders.countProductionOrders).toHaveBeenCalledTimes(1);
  });

  it('keeps the order total available when the store count fails', async () => {
    const { integrations, service } = setup();
    integrations.countActiveStores.mockRejectedValueOnce(new Error('db down'));

    await expect(service.getStats(now)).resolves.toEqual({
      confirmed_orders_total: 1234,
      processed_orders_total: 5678,
      active_stores_total: null,
      as_of: '2026-11-25T10:00:00.000Z',
    });
  });

  it('preserves the existing totals when the processed count fails', async () => {
    const { orders, service } = setup();
    orders.countProductionOrders.mockRejectedValueOnce(new Error('db down'));

    await expect(service.getStats(now)).resolves.toEqual({
      confirmed_orders_total: 1234,
      processed_orders_total: null,
      active_stores_total: 42,
      as_of: '2026-11-25T10:00:00.000Z',
    });
  });

  it('propagates a failure and does not cache it', async () => {
    const { repository, integrations, service } = setup();
    repository.countCustomerConfirmedProductionOrders.mockRejectedValueOnce(
      new Error('db down'),
    );
    await expect(service.getStats(now)).rejects.toThrow('db down');
    await expect(service.getStats(now)).resolves.toEqual(
      expect.objectContaining({
        confirmed_orders_total: 1234,
        active_stores_total: 42,
      }),
    );
    expect(integrations.countActiveStores).toHaveBeenCalledTimes(2);
  });
});

describe('PublicStatsController', () => {
  it('answers with the service stats', async () => {
    const stats = {
      confirmed_orders_total: 7,
      processed_orders_total: 11,
      active_stores_total: 3,
      as_of: '2026-11-25T10:00:00.000Z',
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [PublicStatsController],
      providers: [
        {
          provide: PublicStatsService,
          useValue: { getStats: jest.fn(() => Promise.resolve(stats)) },
        },
      ],
    }).compile();

    await expect(
      moduleRef.get(PublicStatsController).getStats(),
    ).resolves.toEqual(stats);
  });
});
