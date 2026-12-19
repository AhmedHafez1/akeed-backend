import type { ConfigService } from '@nestjs/config';
import type {
  CustomerPhoneExclusion,
  CustomerPhoneExclusionsRepository,
  IntegrationPhones,
} from '../../infrastructure/database/repositories/customer-phone-exclusions.repository';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';
import { CUSTOMER_PHONE_EXCLUSIONS_BATCH } from './customer-history.constants';
import {
  CustomerPhoneExclusionsRefreshError,
  CustomerPhoneExclusionsService,
} from './customer-phone-exclusions.service';

const hasher = new CustomerPhoneHasher({
  get: () => 'k'.repeat(32),
} as unknown as ConfigService);

function store(
  id: string,
  merchantWhatsappPhone: string | null,
  shopPhone: string | null,
): IntegrationPhones {
  return { id, merchantWhatsappPhone, shopPhone };
}

function build(pages: IntegrationPhones[][]) {
  const written: CustomerPhoneExclusion[][] = [];
  const listIntegrationPhones = jest.fn((afterId: string | null) => {
    void afterId;
    return Promise.resolve(pages.shift() ?? []);
  });
  const upsert = jest.fn((rows: CustomerPhoneExclusion[]) => {
    written.push(rows);
    return Promise.resolve(rows.length);
  });
  const repository = {
    listIntegrationPhones,
    upsert,
  } as unknown as CustomerPhoneExclusionsRepository;
  return {
    service: new CustomerPhoneExclusionsService(repository, hasher),
    listIntegrationPhones,
    written,
  };
}

describe('CustomerPhoneExclusionsService', () => {
  it('hashes both phone fields once each and never sends a raw number', async () => {
    const { service, written } = build([
      [
        store('a', '+201001234567', '+20 100 123 4567'),
        store('b', null, '+966501234567'),
        store('c', '', null),
      ],
    ]);

    await expect(service.refresh()).resolves.toEqual({
      stores: 3,
      phones: 2,
    });

    expect(written).toEqual([
      [
        {
          phoneHash: hasher.hash('+201001234567'),
          source: 'merchant_whatsapp_phone',
        },
        { phoneHash: hasher.hash('+966501234567'), source: 'shop_phone' },
      ],
    ]);
    expect(JSON.stringify(written)).not.toMatch(/2010|9665/);
  });

  it('pages by the last id and skips hashes an earlier page wrote', async () => {
    const full = Array.from(
      { length: CUSTOMER_PHONE_EXCLUSIONS_BATCH },
      (_, i) => store(`s${String(i).padStart(4, '0')}`, '+201001234567', null),
    );
    const { service, listIntegrationPhones, written } = build([
      full,
      [store('t', '+201001234567', '+201009999999')],
    ]);

    await service.refresh();

    expect(listIntegrationPhones.mock.calls).toEqual([
      [null, CUSTOMER_PHONE_EXCLUSIONS_BATCH],
      [full[full.length - 1].id, CUSTOMER_PHONE_EXCLUSIONS_BATCH],
    ]);
    expect(written.map((rows) => rows.length)).toEqual([1, 1]);
    expect(written[1][0].phoneHash).toBe(hasher.hash('+201009999999'));
  });

  it('fails with a message that carries no value from the failure', async () => {
    const repository = {
      listIntegrationPhones: () =>
        Promise.reject(new Error('value +201001234567 rejected')),
      upsert: jest.fn(),
    } as unknown as CustomerPhoneExclusionsRepository;

    const failure = new CustomerPhoneExclusionsService(
      repository,
      hasher,
    ).refresh();
    await expect(failure).rejects.toBeInstanceOf(
      CustomerPhoneExclusionsRefreshError,
    );
    await expect(failure).rejects.not.toThrow(/2010/);
  });
});
