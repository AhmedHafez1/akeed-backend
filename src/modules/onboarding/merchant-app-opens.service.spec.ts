import { Logger } from '@nestjs/common';
import {
  APP_OPEN_THROTTLE_MS,
  MerchantAppOpensService,
} from './merchant-app-opens.service';

const flush = async () => {
  for (let index = 0; index < 5; index++) await Promise.resolve();
};

describe('MerchantAppOpensService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-07T10:00:00.000Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('records an open with the store and time', async () => {
    const opens = { recordOpen: jest.fn().mockResolvedValue(undefined) };
    new MerchantAppOpensService(opens as never).record('org-a', 'store-a');
    await flush();

    expect(opens.recordOpen).toHaveBeenCalledWith({
      orgId: 'org-a',
      integrationId: 'store-a',
      openedAt: '2026-12-07T10:00:00.000Z',
    });
  });

  it('writes a store at most once an hour, and other stores apart', async () => {
    const opens = {
      recordOpen: jest
        .fn<Promise<void>, [{ integrationId: string }]>()
        .mockResolvedValue(undefined),
    };
    const service = new MerchantAppOpensService(opens as never);

    service.record('org-a', 'store-a');
    jest.advanceTimersByTime(APP_OPEN_THROTTLE_MS - 1);
    service.record('org-a', 'store-a');
    service.record('org-b', 'store-b');
    jest.advanceTimersByTime(1);
    service.record('org-a', 'store-a');
    await flush();

    expect(
      opens.recordOpen.mock.calls.map(([call]) => call.integrationId),
    ).toEqual(['store-a', 'store-b', 'store-a']);
  });

  it('logs a failed write, never throws, and retries on the next open', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const opens = {
      recordOpen: jest
        .fn()
        .mockRejectedValueOnce(new Error('pool closed'))
        .mockResolvedValue(undefined),
    };
    const service = new MerchantAppOpensService(opens as never);

    expect(() => service.record('org-a', 'store-a')).not.toThrow();
    await flush();
    service.record('org-a', 'store-a');
    await flush();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('merchant-app-open-record');
    expect(opens.recordOpen).toHaveBeenCalledTimes(2);
  });

  it('does nothing without a repository', () => {
    expect(() =>
      new MerchantAppOpensService().record('org-a', 'store-a'),
    ).not.toThrow();
  });
});
