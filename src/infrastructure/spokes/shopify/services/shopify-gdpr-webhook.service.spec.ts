import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CustomerPhoneHasher } from '../../../../shared/customers/customer-phone-hasher';
import { PhoneService } from '../../../../shared/services/phone.service';
import { ShopifyGdprWebhookService } from './shopify-gdpr-webhook.service';
import { buildShopifyCustomerKeys } from './shopify-customer-keys';

const phoneHasher = new CustomerPhoneHasher(new ConfigService({}));

describe('ShopifyGdprWebhookService customer requests', () => {
  const ordersRepo = {
    findShopifyCustomerOrders: jest.fn(),
    findShopifyCustomerPhones: jest.fn(),
    redactShopifyCustomer: jest.fn(),
  };
  const phoneArchive = {
    deleteByPhoneHashes: jest.fn<Promise<number>, [string[]]>(),
  };
  const integrationsRepo = { findByPlatformDomain: jest.fn() };
  const webhookEventsRepo = {
    insertIfNew: jest.fn(),
    replaceRawPayload: jest.fn(),
  };
  const shopDomain = 'synthetic.myshopify.com';

  function service() {
    return new ShopifyGdprWebhookService(
      ordersRepo as never,
      integrationsRepo as never,
      webhookEventsRepo as never,
      {} as never,
      new PhoneService(),
      phoneHasher,
      phoneArchive as never,
    );
  }

  beforeEach(() => {
    jest.resetAllMocks();
    phoneArchive.deleteByPhoneHashes.mockResolvedValue(0);
    ordersRepo.findShopifyCustomerPhones.mockResolvedValue([]);
    integrationsRepo.findByPlatformDomain.mockResolvedValue({
      id: 'integration-1',
      orgId: 'org-1',
    });
    webhookEventsRepo.insertIfNew.mockResolvedValue({ id: 'event-1' });
    ordersRepo.redactShopifyCustomer.mockResolvedValue({
      orders: 2,
      verifications: 1,
      webhookEvents: 3,
    });
    ordersRepo.findShopifyCustomerOrders.mockResolvedValue([]);
  });

  it('redacts by customer id and order ids when the customer has no phone', async () => {
    await service().handleCustomerRedact(
      {
        customer: { id: '9177889997097', email: 'Redact@Example.com' },
        orders_to_redact: ['5001', '5002'],
      },
      shopDomain,
      'delivery-1',
      'customers/redact',
    );

    expect(ordersRepo.redactShopifyCustomer).toHaveBeenCalledWith(
      'org-1',
      'integration-1',
      {
        customerId: '9177889997097',
        email: 'Redact@Example.com',
        phones: [],
        externalOrderIds: ['5001', '5002'],
      },
    );
    expect(webhookEventsRepo.replaceRawPayload).toHaveBeenCalledWith(
      'event-1',
      {
        customer: { id: '9177889997097' },
        orders_to_redact: ['5001', '5002'],
      },
    );
  });

  it("deletes the archive rows for the request phone and the matched orders' phones, before the redact", async () => {
    ordersRepo.findShopifyCustomerPhones.mockResolvedValue([
      '+201001234567',
      '+201112223334',
    ]);
    const calls: string[] = [];
    phoneArchive.deleteByPhoneHashes.mockImplementation(() => {
      calls.push('archive');
      return Promise.resolve(1);
    });
    ordersRepo.redactShopifyCustomer.mockImplementation(() => {
      calls.push('redact');
      return Promise.resolve({ orders: 1, verifications: 1, webhookEvents: 0 });
    });

    await service().handleCustomerRedact(
      {
        customer: { id: '9', phone: '+20 100 123 4567' },
        orders_to_redact: ['1'],
      },
      shopDomain,
      'delivery-1',
      'customers/redact',
    );

    const requestHashes = phoneArchive.deleteByPhoneHashes.mock.calls[0][0];
    expect(requestHashes).toEqual(
      phoneHasher.hashAll(['+20 100 123 4567', '+201001234567']),
    );
    // The matched order phone already covered by the request is not repeated.
    expect(phoneArchive.deleteByPhoneHashes.mock.calls[1][0]).toEqual([
      phoneHasher.hash('+201112223334'),
    ]);
    expect(calls).toEqual(['archive', 'archive', 'redact']);
  });

  it('still deletes the archive rows when the store no longer exists', async () => {
    integrationsRepo.findByPlatformDomain.mockResolvedValue(null);

    const ack = await service().handleCustomerRedact(
      { customer: { id: '9', phone: '+201001234567' } },
      shopDomain,
      'delivery-1',
      'customers/redact',
    );

    expect(ack).toEqual({ received: true });
    expect(phoneArchive.deleteByPhoneHashes).toHaveBeenCalledWith([
      phoneHasher.hash('+201001234567'),
    ]);
    expect(ordersRepo.redactShopifyCustomer).not.toHaveBeenCalled();
  });

  it('skips without writing when the request names no one', async () => {
    await service().handleCustomerRedact(
      { customer: {} },
      shopDomain,
      'delivery-1',
      'customers/redact',
    );

    expect(ordersRepo.redactShopifyCustomer).not.toHaveBeenCalled();
    expect(webhookEventsRepo.replaceRawPayload).not.toHaveBeenCalled();
  });

  it('does nothing for a duplicate delivery', async () => {
    webhookEventsRepo.insertIfNew.mockResolvedValue(null);

    const ack = await service().handleCustomerRedact(
      { customer: { id: '1' } },
      shopDomain,
      'delivery-1',
      'customers/redact',
    );

    expect(ack).toEqual({ received: true, duplicate: true });
    expect(ordersRepo.redactShopifyCustomer).not.toHaveBeenCalled();
  });

  it('looks up a data request by customer id when the customer has no phone', async () => {
    await service().handleCustomerDataRequest(
      { customer: { id: '8886487220521' }, orders_requested: ['7001'] },
      shopDomain,
      'delivery-2',
      'customers/data_request',
    );

    expect(ordersRepo.findShopifyCustomerOrders).toHaveBeenCalledWith(
      'org-1',
      'integration-1',
      {
        customerId: '8886487220521',
        email: undefined,
        phones: [],
        externalOrderIds: ['7001'],
      },
    );
  });
});

describe('buildShopifyCustomerKeys', () => {
  const phoneService = new PhoneService();

  it('tries the phone as sent and in E.164', () => {
    const keys = buildShopifyCustomerKeys(
      { phone: ' +966 50 123 4567 ' },
      undefined,
      phoneService,
    );
    expect(keys.phones).toEqual(['+966 50 123 4567', '+966501234567']);
  });

  it('keeps an unparseable phone as sent and drops blank order ids', () => {
    const keys = buildShopifyCustomerKeys(
      { id: 42, phone: '0501234567' },
      [' 9 ', '', 9],
      phoneService,
    );
    expect(keys).toEqual({
      customerId: '42',
      email: undefined,
      phones: ['0501234567'],
      externalOrderIds: ['9'],
    });
  });
});

describe('ShopifyGdprWebhookService shop redact', () => {
  const integrationsRepo = { findByPlatformDomain: jest.fn() };
  const webhookEventsRepo = { insertIfNew: jest.fn() };
  const storeDataDeletion = {
    deleteStoreData: jest.fn(),
    deleteUninstalledShopifyStore: jest.fn(),
  };

  function service() {
    return new ShopifyGdprWebhookService(
      {} as never,
      integrationsRepo as never,
      webhookEventsRepo as never,
      storeDataDeletion as never,
      new PhoneService(),
      phoneHasher,
      { deleteByPhoneHashes: jest.fn() } as never,
    );
  }

  beforeEach(() => {
    jest.resetAllMocks();
    webhookEventsRepo.insertIfNew.mockResolvedValue({ id: 'event-1' });
    storeDataDeletion.deleteUninstalledShopifyStore.mockResolvedValue({
      outcome: 'deleted',
      counts: { webhookEvents: 4 },
    });
  });

  it('deletes the whole uninstalled organization through the guarded routine and keeps its own request row', async () => {
    integrationsRepo.findByPlatformDomain.mockResolvedValue({
      id: 'integration-1',
      orgId: 'org-1',
    });

    await service().handleShopRedact(
      { shop_id: '1', shop_domain: 'Synthetic.myshopify.com' },
      'Synthetic.myshopify.com',
      'delivery-1',
      'shop/redact',
    );

    expect(
      storeDataDeletion.deleteUninstalledShopifyStore,
    ).toHaveBeenCalledWith(
      {
        orgId: 'org-1',
        integrationId: 'integration-1',
        platform: 'shopify',
        storeDomain: 'synthetic.myshopify.com',
      },
      { keepWebhookEventId: 'event-1' },
    );
    expect(storeDataDeletion.deleteStoreData).not.toHaveBeenCalled();
  });

  it.each(['reinstalled', 'not_found'] as const)(
    'acknowledges without error when the routine skips (%s)',
    async (reason) => {
      integrationsRepo.findByPlatformDomain.mockResolvedValue({
        id: 'integration-1',
        orgId: 'org-1',
        isActive: reason === 'reinstalled',
      });
      storeDataDeletion.deleteUninstalledShopifyStore.mockResolvedValue({
        outcome: 'skipped',
        reason,
      });
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      const ack = await service().handleShopRedact(
        { shop_id: '1', shop_domain: 'synthetic.myshopify.com' },
        'synthetic.myshopify.com',
        'delivery-1',
        'shop/redact',
      );

      expect(ack).toEqual({ received: true });
      const warned = warn.mock.calls.some(([line]) =>
        String(line).includes('handleShopRedact.storeReinstalled'),
      );
      expect(warned).toBe(reason === 'reinstalled');
      warn.mockRestore();
    },
  );

  it('deletes nothing for an unknown store or a duplicate delivery', async () => {
    integrationsRepo.findByPlatformDomain.mockResolvedValue(undefined);
    await service().handleShopRedact(
      { shop_id: '1', shop_domain: 'gone.myshopify.com' },
      'gone.myshopify.com',
      'delivery-1',
      'shop/redact',
    );

    integrationsRepo.findByPlatformDomain.mockResolvedValue({
      id: 'integration-1',
      orgId: 'org-1',
    });
    webhookEventsRepo.insertIfNew.mockResolvedValue(null);
    const ack = await service().handleShopRedact(
      { shop_id: '1', shop_domain: 'synthetic.myshopify.com' },
      'synthetic.myshopify.com',
      'delivery-1',
      'shop/redact',
    );

    expect(ack).toEqual({ received: true, duplicate: true });
    expect(
      storeDataDeletion.deleteUninstalledShopifyStore,
    ).not.toHaveBeenCalled();
  });
});
