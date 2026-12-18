import { ConfigService } from '@nestjs/config';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { ShopifyOutcomeAdapter } from '../../infrastructure/spokes/shopify/services/shopify-outcome.adapter';
import { BadGatewayException, BadRequestException } from '@nestjs/common';
import {
  USAGE_ALERTS_CONFIG,
  parseUsageAlertsConfig,
} from '../../shared/config/usage-alerts.config';
import { VerificationsService, latestTimestamp } from './verifications.service';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';

/**
 * Held orders are a second, additive stream on the listing. A fake that only
 * knows the verification side still has to answer them, with nothing.
 */
function withHeldDefaults(repo: Record<string, unknown>) {
  return {
    findHeldByOrg: jest.fn().mockResolvedValue([]),
    countHeldByOrg: jest.fn().mockResolvedValue(0),
    countBlocked: jest.fn().mockResolvedValue(0),
    getCustomerHistoryByPhones: jest.fn().mockResolvedValue([]),
    countByTab: jest.fn().mockResolvedValue({
      all: 0,
      needs_action: 0,
      confirmed: 0,
      canceled: 0,
      failed: 0,
    }),
    ...repo,
  };
}

describe('latestTimestamp', () => {
  it('returns the newest value, whatever order they come in', () => {
    expect(
      latestTimestamp([
        '2026-09-16T06:49:00.000Z',
        '2026-09-16T07:00:00.000Z',
        null,
        '2026-09-16T06:50:00.000Z',
      ]),
    ).toBe('2026-09-16T07:00:00.000Z');
  });

  it('skips what is not a date and is null with nothing to compare', () => {
    expect(latestTimestamp(['soon', '2026-09-16T06:49:00.000Z'])).toBe(
      '2026-09-16T06:49:00.000Z',
    );
    expect(latestTimestamp([null, undefined])).toBeNull();
  });
});

const organizationOwner: AuthenticatedUser = {
  userId: 'owner-1',
  orgId: 'org-1',
  role: 'owner',
  source: 'supabase',
};

interface VerificationStatusCounts {
  total: number;
  pending: number;
  failed: number;
  awaitingReply: number;
  confirmed: number;
  canceled: number;
  customerCanceled: number;
  sent: number;
  delivered: number;
  read: number;
  followUpsSent: number;
  confirmationRateSent: number;
  confirmationRateConfirmed: number;
}

/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access */

function buildCounts(
  overrides: Partial<VerificationStatusCounts>,
): VerificationStatusCounts {
  return {
    total: 0,
    pending: 0,
    failed: 0,
    awaitingReply: 0,
    confirmed: 0,
    canceled: 0,
    customerCanceled: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    followUpsSent: 0,
    confirmationRateSent: 0,
    confirmationRateConfirmed: 0,
    ...overrides,
  };
}

function callReplyRate(
  svc: VerificationsService,
  counts: Partial<VerificationStatusCounts>,
): number {
  return (svc as any).calculateReplyRate(buildCounts(counts));
}

function callConfirmationRate(
  svc: VerificationsService,
  counts: Partial<VerificationStatusCounts>,
): number {
  return (svc as any).calculateConfirmationRate(buildCounts(counts));
}

/* eslint-enable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access */

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function createMocks() {
  const verificationsRepo = {
    findByIdForOrg: jest.fn(),
    findNeedsActionReason: jest.fn().mockResolvedValue('no_reply'),
    markMerchantNoReplyCanceled: jest.fn(),
  };

  const ordersRepo = {
    findById: jest.fn(),
  };

  const orderAdmin = {
    cancelOrder: jest.fn(),
  };

  const orderTagging = {
    addOrderTag: jest.fn(),
  };

  const billingEntitlements = {
    beginReads: jest.fn(),
    readEntitlement: jest.fn().mockResolvedValue({
      consumedCount: 4,
      includedLimit: 30,
      periodEnd: '2026-10-01T00:00:00.000Z',
    }),
  };

  const service = new VerificationsService(
    verificationsRepo as any,
    billingEntitlements as any,
    null as any,
    ordersRepo as any,
    new CommerceOutcomeRegistryService(
      {
        findForOutcomeDispatch: (...args: unknown[]) =>
          ordersRepo.findById(...args) as unknown,
      } as never,
      [new ShopifyOutcomeAdapter({ ...orderAdmin, ...orderTagging } as never)],
    ),
    { finalizeVerification: jest.fn() } as never,
  );

  return {
    service,
    verificationsRepo,
    ordersRepo,
    orderAdmin,
    orderTagging,
    billingEntitlements,
  };
}

function buildVerification(overrides: Record<string, unknown> = {}) {
  return {
    id: 'v-1',
    orgId: 'org-1',
    orderId: 'order-1',
    status: 'no_reply',
    cancellationSource: null,
    merchantCanceledAt: null,
    ...overrides,
  };
}

function buildOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    orgId: 'org-1',
    integrationId: 'int-1',
    externalOrderId: 'ext-123',
    integration: {
      id: 'int-1',
      orgId: 'org-1',
      platformType: 'shopify',
      isActive: true,
      platformStoreUrl: 'test.myshopify.com',
      accessToken: 'tok',
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VerificationsService', () => {
  it('rejects a viewer cancellation before tenant or provider lookup', async () => {
    const { service, verificationsRepo, ordersRepo, orderAdmin, orderTagging } =
      createMocks();

    await expect(
      service.cancelNoReplyOrder(
        { ...organizationOwner, userId: 'viewer-1', role: 'viewer' },
        'v-1',
      ),
    ).rejects.toMatchObject({
      response: { code: 'VERIFICATION_ROLE_REQUIRED' },
    });
    expect(verificationsRepo.findByIdForOrg).not.toHaveBeenCalled();
    expect(ordersRepo.findById).not.toHaveBeenCalled();
    expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
    expect(orderTagging.addOrderTag).not.toHaveBeenCalled();
  });
  describe('calculateReplyRate', () => {
    let service: VerificationsService;

    beforeEach(() => {
      service = new VerificationsService(
        null as any,
        null as any,
        null as any,
        null as any,
        null as any,
        { finalizeVerification: jest.fn() } as never,
      );
    });

    it('should return 0 when sent is 0', () => {
      expect(
        callReplyRate(service, {
          sent: 0,
        }),
      ).toBe(0);
    });

    it('never advertises more replies than sends', () => {
      // Replies and sends are counted off different columns, so a row carrying
      // a customer's answer but no recorded send used to push this past 100 —
      // the dashboard rendered a 150% reply rate. A share of sends is bounded
      // by definition, whatever the columns say.
      expect(
        callReplyRate(service, {
          total: 3,
          confirmed: 2,
          canceled: 1,
          customerCanceled: 1,
          sent: 2,
        }),
      ).toBe(100);
    });

    it('should return correct reply rate using sent denominator and customerCanceled', () => {
      expect(
        callReplyRate(service, {
          total: 100,
          confirmed: 40,
          canceled: 15,
          customerCanceled: 10,
          sent: 80,
          delivered: 80,
          read: 60,
        }),
      ).toBe(62.5);
    });

    it('should round to 1 decimal place', () => {
      expect(
        callReplyRate(service, {
          total: 3,
          confirmed: 1,
          canceled: 0,
          customerCanceled: 0,
          sent: 3,
          delivered: 2,
          read: 1,
        }),
      ).toBe(33.3);
    });

    it('should exclude merchant_no_reply cancellations from reply rate', () => {
      // 5 merchant_no_reply cancellations should not count as replies
      expect(
        callReplyRate(service, {
          total: 100,
          confirmed: 40,
          canceled: 15,
          customerCanceled: 10,
          sent: 100,
          delivered: 80,
          read: 60,
        }),
      ).toBe(50); // (40 + 10) / 100 = 50%, not (40 + 15) / 100 = 55%
    });

    it('should treat legacy null cancellationSource as customer cancel', () => {
      // When all canceled have customerCanceled = canceled (null source = customer)
      expect(
        callReplyRate(service, {
          total: 100,
          confirmed: 40,
          canceled: 10,
          customerCanceled: 10,
          sent: 100,
          delivered: 80,
          read: 60,
        }),
      ).toBe(50); // (40 + 10) / 100 = 50%
    });

    it('should not count pending or failed verifications as replies', () => {
      expect(
        callReplyRate(service, {
          total: 100,
          pending: 20,
          failed: 10,
          confirmed: 24,
          customerCanceled: 12,
          sent: 60,
        }),
      ).toBe(60);
    });
  });

  describe('calculateConfirmationRate', () => {
    let service: VerificationsService;

    beforeEach(() => {
      service = new VerificationsService(
        null as any,
        null as any,
        null as any,
        null as any,
        null as any,
        { finalizeVerification: jest.fn() } as never,
      );
    });

    it('should return 0 when sent is 0', () => {
      expect(
        callConfirmationRate(service, {
          confirmationRateSent: 0,
        }),
      ).toBe(0);
    });

    it('never advertises more confirmations than sends', () => {
      expect(
        callConfirmationRate(service, {
          total: 2,
          confirmationRateConfirmed: 2,
          confirmationRateSent: 1,
        }),
      ).toBe(100);
    });

    it('should return the confirmation rate using the eligible denominator', () => {
      expect(
        callConfirmationRate(service, {
          total: 100,
          confirmationRateConfirmed: 60,
          canceled: 10,
          customerCanceled: 10,
          sent: 100,
          confirmed: 65,
          confirmationRateSent: 80,
          delivered: 80,
          read: 60,
        }),
      ).toBe(75);
    });

    it('should round to 1 decimal place', () => {
      expect(
        callConfirmationRate(service, {
          total: 3,
          confirmationRateConfirmed: 1,
          canceled: 0,
          customerCanceled: 0,
          confirmationRateSent: 3,
          delivered: 2,
          read: 1,
        }),
      ).toBe(33.3);
    });

    it('should return 100 when all are confirmed', () => {
      expect(
        callConfirmationRate(service, {
          total: 50,
          confirmationRateConfirmed: 50,
          canceled: 0,
          customerCanceled: 0,
          confirmationRateSent: 50,
          delivered: 50,
          read: 50,
        }),
      ).toBe(100);
    });

    it('should not count pending or failed verifications as confirmations', () => {
      expect(
        callConfirmationRate(service, {
          total: 100,
          pending: 20,
          failed: 10,
          confirmationRateConfirmed: 30,
          confirmationRateSent: 60,
        }),
      ).toBe(50);
    });
  });

  describe('cancelNoReplyOrder', () => {
    it('throws NotFoundException for non-owned verification', async () => {
      const { service, verificationsRepo } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(null);

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-nonexistent'),
      ).rejects.toThrow('Verification not found');
    });

    it('returns idempotent success for already merchant_no_reply canceled', async () => {
      const { service, verificationsRepo, orderAdmin } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(
        buildVerification({
          status: 'canceled',
          cancellationSource: 'merchant_no_reply',
          merchantCanceledAt: '2026-04-01T00:00:00Z',
        }),
      );

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.success).toBe(true);
      expect(result.alreadyCanceled).toBe(true);
      expect(result.status).toBe('canceled');
      expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
    });

    it('returns idempotent success for an order canceled after a call to a number not on WhatsApp', async () => {
      const { service, verificationsRepo, orderAdmin } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(
        buildVerification({
          status: 'canceled',
          cancellationSource: 'merchant_no_whatsapp',
          merchantCanceledAt: '2026-04-01T00:00:00Z',
        }),
      );

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.alreadyCanceled).toBe(true);
      expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
    });

    it('rejects statuses that are not escalated to no reply', async () => {
      const statuses = [
        'pending',
        'sent',
        'delivered',
        'read',
        'confirmed',
        'expired',
        'failed',
      ];

      for (const status of statuses) {
        const { service, verificationsRepo } = createMocks();
        verificationsRepo.findByIdForOrg.mockResolvedValue(
          buildVerification({ status }),
        );

        await expect(
          service.cancelNoReplyOrder(organizationOwner, 'v-1'),
        ).rejects.toThrow(BadRequestException);
      }
    });

    it.each(['no_reply_after_follow_up', 'read_no_reply'])(
      'cancels an escalated order that needs action for %s',
      async (reason) => {
        const { service, verificationsRepo, ordersRepo, orderAdmin } =
          createMocks();
        verificationsRepo.findByIdForOrg.mockResolvedValue(
          buildVerification({ status: 'no_reply' }),
        );
        verificationsRepo.findNeedsActionReason.mockResolvedValue(reason);
        ordersRepo.findById.mockResolvedValue(buildOrder());
        orderAdmin.cancelOrder.mockResolvedValue({ jobId: 'job-1' });
        verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(
          buildVerification({
            status: 'canceled',
            cancellationSource: 'merchant_no_reply',
          }),
        );

        const result = await service.cancelNoReplyOrder(
          organizationOwner,
          'v-1',
        );

        expect(result.status).toBe('canceled');
        expect(orderAdmin.cancelOrder).toHaveBeenCalled();
      },
    );

    it.each([null, 'delivery_failed', 'send_failed'])(
      'rejects an order without a no-reply reason (%s) without touching the store',
      async (reason) => {
        const { service, verificationsRepo, ordersRepo, orderAdmin } =
          createMocks();
        verificationsRepo.findByIdForOrg.mockResolvedValue(
          buildVerification({ status: 'no_reply' }),
        );
        verificationsRepo.findNeedsActionReason.mockResolvedValue(reason);
        ordersRepo.findById.mockResolvedValue(buildOrder());

        await expect(
          service.cancelNoReplyOrder(organizationOwner, 'v-1'),
        ).rejects.toThrow(BadRequestException);
        expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
        expect(
          verificationsRepo.markMerchantNoReplyCanceled,
        ).not.toHaveBeenCalled();
      },
    );

    it('rejects customer-canceled verifications (not idempotent)', async () => {
      const { service, verificationsRepo } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(
        buildVerification({
          status: 'canceled',
          cancellationSource: 'customer',
          merchantCanceledAt: null,
        }),
      );

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects when order has no linked integration', async () => {
      const { service, verificationsRepo, ordersRepo } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        integration: null,
      });

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow('Cannot cancel: order has no linked integration');
    });

    it('rejects when order has no external order ID', async () => {
      const { service, verificationsRepo, ordersRepo } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(
        buildOrder({ externalOrderId: null }),
      );

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow('Cannot cancel: order has no external order ID');
    });

    it('calls Shopify cancellation before local update', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      const callOrder: string[] = [];

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockImplementation(() => {
        callOrder.push('shopify');
        return Promise.resolve({ jobId: 'job-1' });
      });
      verificationsRepo.markMerchantNoReplyCanceled.mockImplementation(() => {
        callOrder.push('local');
        return Promise.resolve(buildVerification({ status: 'canceled' }));
      });
      orderTagging.addOrderTag.mockResolvedValue(undefined);

      await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(callOrder).toEqual(['shopify', 'local']);
    });

    it('does not mark local canceled if Shopify cancellation fails', async () => {
      const { service, verificationsRepo, ordersRepo, orderAdmin } =
        createMocks();

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockRejectedValue(new Error('Shopify 502'));

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow(BadGatewayException);

      expect(
        verificationsRepo.markMerchantNoReplyCanceled,
      ).not.toHaveBeenCalled();
    });

    it('marks status=canceled with cancellationSource=merchant_no_reply and merchantCanceledAt', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockResolvedValue({ jobId: 'job-1' });
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(
        buildVerification({
          status: 'canceled',
          cancellationSource: 'merchant_no_reply',
        }),
      );
      orderTagging.addOrderTag.mockResolvedValue(undefined);

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.status).toBe('canceled');
      expect(result.providerOperationId).toBe('job-1');
      expect(
        verificationsRepo.markMerchantNoReplyCanceled,
      ).toHaveBeenCalledWith(
        'v-1',
        'org-1',
        expect.any(String),
        expect.objectContaining({ status: expect.any(String) as unknown }),
      );
    });

    it('cancels test orders locally without calling Shopify', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(
        buildOrder({ externalOrderId: 'akeed-test-1770000000000' }),
      );
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(
        buildVerification({
          status: 'canceled',
          cancellationSource: 'merchant_no_reply',
        }),
      );

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.status).toBe('canceled');
      expect(result.providerOperationId).toBeUndefined();
      expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
      expect(orderTagging.addOrderTag).not.toHaveBeenCalled();
      expect(
        verificationsRepo.markMerchantNoReplyCanceled,
      ).toHaveBeenCalledWith(
        'v-1',
        'org-1',
        expect.any(String),
        expect.objectContaining({ status: expect.any(String) as unknown }),
      );
    });

    it('applies Akeed: Canceled tag after local update', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockResolvedValue({ jobId: undefined });
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(
        buildVerification({ status: 'canceled' }),
      );
      orderTagging.addOrderTag.mockResolvedValue(undefined);

      await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(orderTagging.addOrderTag).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'int-1' }),
        'ext-123',
        'Akeed: Canceled',
      );
    });

    it('tag failure logs but still returns cancellation success', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockResolvedValue({ jobId: 'job-1' });
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(
        buildVerification({ status: 'canceled' }),
      );
      orderTagging.addOrderTag.mockRejectedValue(new Error('tag failed'));

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.success).toBe(true);
      expect(result.status).toBe('canceled');
    });

    it('handles race condition when status changes during cancellation', async () => {
      const { service, verificationsRepo, ordersRepo, orderAdmin } =
        createMocks();

      verificationsRepo.findByIdForOrg
        .mockResolvedValueOnce(buildVerification())
        .mockResolvedValueOnce(buildVerification({ status: 'confirmed' }));
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockResolvedValue({ jobId: 'job-1' });
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(null);

      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns idempotent success on race when another thread already merchant-canceled', async () => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();

      verificationsRepo.findByIdForOrg
        .mockResolvedValueOnce(buildVerification())
        .mockResolvedValueOnce(
          buildVerification({
            status: 'canceled',
            cancellationSource: 'merchant_no_reply',
            merchantCanceledAt: '2026-04-01T00:00:00Z',
          }),
        );
      ordersRepo.findById.mockResolvedValue(buildOrder());
      orderAdmin.cancelOrder.mockResolvedValue({ jobId: 'job-1' });
      verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue(null);
      orderTagging.addOrderTag.mockResolvedValue(undefined);

      const result = await service.cancelNoReplyOrder(organizationOwner, 'v-1');

      expect(result.success).toBe(true);
      expect(result.alreadyCanceled).toBe(true);
    });
  });
});

describe('Merchant cancellation source and operation contract', () => {
  it.each([
    'inactive',
    'foreign_owner',
    'wrong_integration',
    'unsupported',
    'foreign_order',
  ])(
    'rejects %s without outbound cancellation or local mutation',
    async (kind) => {
      const {
        service,
        verificationsRepo,
        ordersRepo,
        orderAdmin,
        orderTagging,
      } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
      const order = buildOrder();
      if (kind === 'inactive') order.integration.isActive = false;
      if (kind === 'foreign_owner') order.integration.orgId = 'org-2';
      if (kind === 'wrong_integration') order.integration.id = 'int-2';
      if (kind === 'unsupported') order.integration.platformType = 'standalone';
      if (kind === 'foreign_order') order.orgId = 'org-2';
      ordersRepo.findById.mockResolvedValue(order);
      await expect(
        service.cancelNoReplyOrder(organizationOwner, 'v-1'),
      ).rejects.toThrow(BadRequestException);
      expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
      expect(orderTagging.addOrderTag).not.toHaveBeenCalled();
      expect(
        verificationsRepo.markMerchantNoReplyCanceled,
      ).not.toHaveBeenCalled();
    },
  );

  it('returns stored pending operation on idempotent repeat without another provider action', async () => {
    const { service, verificationsRepo, orderAdmin } = createMocks();
    const operation = {
      status: 'pending_provider_operation',
      providerOperationId: 'gid://shopify/Job/42',
    };
    verificationsRepo.findByIdForOrg.mockResolvedValue(
      buildVerification({
        status: 'canceled',
        cancellationSource: 'merchant_no_reply',
        merchantCanceledAt: '2026-09-02T00:00:00Z',
        metadata: { commerceCancellation: operation, retained: true },
      }),
    );
    await expect(
      service.cancelNoReplyOrder(organizationOwner, 'v-1'),
    ).resolves.toEqual({
      success: true,
      verificationId: 'v-1',
      status: 'canceled',
      alreadyCanceled: true,
      operation,
      providerOperationId: operation.providerOperationId,
    });
    expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
  });

  it('keeps the cancel/local/tag sequence across adapter dispatch', async () => {
    const { service, verificationsRepo, ordersRepo, orderAdmin, orderTagging } =
      createMocks();
    const sequence: string[] = [];
    verificationsRepo.findByIdForOrg.mockResolvedValue(buildVerification());
    ordersRepo.findById.mockResolvedValue(buildOrder());
    orderAdmin.cancelOrder.mockImplementation(() => {
      sequence.push('cancel');
      return Promise.resolve({ jobId: 'operation-1' });
    });
    verificationsRepo.markMerchantNoReplyCanceled.mockImplementation(() => {
      sequence.push('local');
      return Promise.resolve(buildVerification({ status: 'canceled' }));
    });
    orderTagging.addOrderTag.mockImplementation(() => {
      sequence.push('tag');
      return Promise.resolve();
    });
    await service.cancelNoReplyOrder(organizationOwner, 'v-1');
    expect(sequence).toEqual(['cancel', 'local', 'tag']);
    expect(verificationsRepo.markMerchantNoReplyCanceled).toHaveBeenCalledWith(
      'v-1',
      'org-1',
      expect.any(String),
      {
        status: 'pending_provider_operation',
        providerOperationId: 'operation-1',
      },
    );
  });
});

describe('Dashboard cancellation capabilities', () => {
  it.each(['shopify', 'standalone', 'inactive', 'missing', 'foreign'])(
    'reports per-order support for %s without provider calls',
    async (kind) => {
      const repo = {
        findByOrg: jest.fn().mockResolvedValue([
          {
            id: 'ver-1',
            status: 'no_reply',
            orderId: 'order-1',
            order: { orgId: 'org-1', integrationId: 'int-1' },
          },
        ]),
        countByOrg: jest.fn().mockResolvedValue(1),
      };
      const integration = {
        id: 'int-1',
        orgId: kind === 'foreign' ? 'org-2' : 'org-1',
        isActive: kind !== 'inactive',
        platformType: kind === 'standalone' ? 'standalone' : 'shopify',
      };
      const integrations = {
        findByOrg: jest
          .fn()
          .mockResolvedValue(kind === 'missing' ? [] : [integration]),
      };
      const registry = new CommerceOutcomeRegistryService({} as never, [
        new ShopifyOutcomeAdapter({} as never),
      ]);
      const service = new VerificationsService(
        withHeldDefaults(repo) as never,
        {
          beginReads: jest.fn(),
          readEntitlement: jest.fn().mockResolvedValue({
            consumedCount: 0,
            includedLimit: 30,
            periodEnd: null,
          }),
        } as never,
        integrations as never,
        {} as never,
        registry,
        { finalizeVerification: jest.fn() } as never,
      );
      const result = await service.listByOrg('org-1', {});
      expect(result.data[0].capabilities).toEqual([
        {
          action: 'merchant_no_reply_cancellation',
          supported: kind === 'shopify',
        },
        // A `no_reply` verification is never retryable, whatever the source —
        // retry is reserved for resolvable send failures.
        { action: 'retry_verification', supported: false },
        {
          action: 'merchant_manual_confirmation',
          supported: kind === 'shopify' || kind === 'standalone',
        },
        // Only an order held as a possible duplicate can be sent this way.
        { action: 'send_held_duplicate', supported: false },
      ]);
      if (kind === 'standalone') {
        expect(result.page_context?.usage).toEqual({
          used: 0,
          limit: 30,
          remaining: 30,
          period_end: null,
        });
        // The list carries the dashboard's blocked-orders summary too.
        expect(result.page_context?.capacity).toEqual({
          blocked_count: 0,
          held_orders_state: null,
          mode: 'plan',
          remaining: 30,
          action: 'upgrade',
          renew_plan_id: null,
          reset_at: null,
        });
      }
      expect(JSON.stringify(result)).not.toContain('accessToken');
    },
  );
});

describe('Capacity renewal offer', () => {
  it.each([
    ['active', null, 'out_of_capacity', 'basic'],
    ['cancelled', 'billing_not_active', 'waiting', null],
    ['frozen', 'billing_not_active', 'waiting', null],
  ])(
    'derives the state and renewal offer for a %s Shopify subscription',
    async (billingStatus, reason, state, renewPlanId) => {
      const repo = {
        findByOrg: jest.fn().mockResolvedValue([]),
        countByOrg: jest.fn().mockResolvedValue(0),
      };
      const integrations = {
        findByOrg: jest.fn().mockResolvedValue([
          {
            id: 'int-1',
            orgId: 'org-1',
            isActive: true,
            isAutoVerifyEnabled: true,
            onboardingStatus: 'completed',
            platformType: 'shopify',
            billingStatus,
          },
        ]),
      };
      const service = new VerificationsService(
        withHeldDefaults({
          ...repo,
          countBlocked: jest.fn().mockResolvedValue(3),
          hasRecoverableBlockedOrder: jest.fn().mockResolvedValue(true),
        }) as never,
        {
          beginReads: jest.fn(),
          evaluateAccess: jest.fn().mockReturnValue({ reason }),
          hasAvailableSlot: jest.fn().mockResolvedValue({
            available: false,
            reason: 'plan_limit_reached',
          }),
          readEntitlement: jest.fn().mockResolvedValue({
            planId: 'basic',
            consumedCount: 300,
            includedLimit: 300,
            periodEnd: '2026-11-01',
          }),
        } as never,
        integrations as never,
        {} as never,
        new CommerceOutcomeRegistryService({} as never, []),
        { finalizeVerification: jest.fn() } as never,
      );

      const result = await service.listByOrg('org-1', {});

      expect(result.page_context?.capacity).toMatchObject({
        action: 'upgrade',
        held_orders_state: state,
        renew_plan_id: renewPlanId,
      });
    },
  );

  it.each([
    {
      available: false,
      autoVerify: true,
      recoveryEnabled: true,
      hasCandidate: true,
      expected: 'out_of_capacity',
    },
    {
      available: true,
      autoVerify: true,
      recoveryEnabled: true,
      hasCandidate: true,
      expected: 'sending',
    },
    {
      available: true,
      autoVerify: false,
      recoveryEnabled: true,
      hasCandidate: true,
      expected: 'waiting',
    },
    {
      available: true,
      autoVerify: false,
      recoveryEnabled: true,
      hasCandidate: true,
      hasExplicit: true,
      expected: 'sending',
    },
    {
      available: true,
      autoVerify: true,
      recoveryEnabled: false,
      hasCandidate: true,
      expected: 'waiting',
    },
    {
      available: true,
      autoVerify: true,
      recoveryEnabled: true,
      hasCandidate: false,
      expected: 'waiting',
    },
  ])(
    'reports $expected with positive credit balance and availability $available',
    async ({
      available,
      autoVerify,
      recoveryEnabled,
      hasCandidate,
      hasExplicit = false,
      expected,
    }: {
      available: boolean;
      autoVerify: boolean;
      recoveryEnabled: boolean;
      hasCandidate: boolean;
      hasExplicit?: boolean;
      expected: string;
    }) => {
      const slot = jest.fn().mockResolvedValue({
        available,
        reason: available ? null : 'INSUFFICIENT_CREDITS',
      });
      // With auto-confirm off, only an explicitly sent order is recoverable.
      const hasRecoverableBlockedOrder = jest.fn(
        (
          _orgId: string,
          _integrationId: string,
          _cutoff: string,
          options?: { explicitOnly?: boolean },
        ) =>
          Promise.resolve(
            options?.explicitOnly ? hasCandidate && hasExplicit : hasCandidate,
          ),
      );
      const recoverable = autoVerify
        ? hasCandidate
        : hasCandidate && hasExplicit;
      const service = new VerificationsService(
        withHeldDefaults({
          findByOrg: jest.fn().mockResolvedValue([]),
          countByOrg: jest.fn().mockResolvedValue(0),
          countBlocked: jest.fn().mockResolvedValue(3),
          hasRecoverableBlockedOrder,
        }) as never,
        {
          beginReads: jest.fn(),
          evaluateAccess: jest.fn().mockReturnValue({ reason: null }),
          hasAvailableSlot: slot,
          readEntitlement: jest.fn().mockResolvedValue({
            planId: null,
            includedLimit: 1,
            consumedCount: 0,
            credits: {
              availableCredits: available ? 1 : 0,
              spareCredit: available ? 0 : 1,
            },
          }),
        } as never,
        {
          findByOrg: jest.fn().mockResolvedValue([
            {
              id: 'int-1',
              orgId: 'org-1',
              isActive: true,
              isAutoVerifyEnabled: autoVerify,
              onboardingStatus: 'completed',
              platformType: 'standalone',
            },
          ]),
        } as never,
        {} as never,
        new CommerceOutcomeRegistryService({} as never, []),
        { finalizeVerification: jest.fn() } as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          get: (key: string) =>
            key === USAGE_ALERTS_CONFIG
              ? { ...parseUsageAlertsConfig({}), recoveryEnabled }
              : undefined,
        } as never,
      );

      const result = await service.listByOrg('org-1', {});

      expect(result.page_context?.capacity).toMatchObject({
        blocked_count: 3,
        held_orders_state: expected,
        renew_plan_id: null,
      });
      expect(result.page_context?.capacity?.remaining).toBeGreaterThan(0);
      expect(hasRecoverableBlockedOrder).toHaveBeenCalledWith(
        'org-1',
        'int-1',
        expect.any(String),
        { explicitOnly: !autoVerify },
      );
      expect(slot).toHaveBeenCalledTimes(recoverable ? 1 : 0);
    },
  );
});

describe('Listing fetch size', () => {
  function buildService(
    repo: { findByOrg: jest.Mock; countByOrg: jest.Mock },
    inquiries?: { page: jest.Mock; forList: jest.Mock },
  ) {
    const findListSources = jest.fn().mockResolvedValue([
      {
        id: 'int-1',
        orgId: 'org-1',
        isActive: true,
        platformType: 'shopify',
      },
    ]);
    return new VerificationsService(
      withHeldDefaults(repo) as never,
      {
        beginReads: jest.fn(),
        readEntitlement: jest.fn().mockResolvedValue({
          consumedCount: 0,
          includedLimit: 30,
          periodEnd: null,
        }),
      } as never,
      {
        findListSources,
        findByOrg: jest.fn().mockResolvedValue([
          {
            id: 'int-1',
            orgId: 'org-1',
            isActive: true,
            platformType: 'shopify',
          },
        ]),
      } as never,
      {} as never,
      new CommerceOutcomeRegistryService({} as never, [
        new ShopifyOutcomeAdapter({} as never),
      ]),
      { finalizeVerification: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      inquiries as never,
    );
  }

  it('uses inquiry recency, message counts and the message cursor across order dates', async () => {
    const latest = '2026-12-14T12:00:00.000Z';
    const ids = [
      'e09b4aa1-fad7-4829-a93e-948be17130a6',
      'e09b4aa1-fad7-4829-a93e-948be17130a7',
    ];
    const counts = { count: 3, unread_count: 1, latest_received_at: latest };
    const inquiries = {
      page: jest.fn().mockResolvedValue({
        total: 2,
        items: ids.map((id) => ({ id, createdAt: latest })),
      }),
      forList: jest.fn().mockResolvedValue(new Map([[ids[0], counts]])),
    };
    const repo = {
      findByOrg: jest.fn().mockResolvedValue(
        [...ids].reverse().map((id) => ({
          id,
          orderId: id,
          status: 'confirmed',
          createdAt: '2020-01-01T00:00:00Z',
          order: { orgId: 'org-1', integrationId: 'int-1' },
        })),
      ),
      countByOrg: jest.fn(),
    };
    const service = buildService(repo, inquiries);
    const query = {
      messages: 'unread' as const,
      limit: 1,
      date_range: 'today' as const,
    };
    const page = await service.listByOrg('org-1', query);
    expect(repo.findByOrg).toHaveBeenCalledWith(
      'org-1',
      undefined,
      undefined,
      expect.objectContaining({ verificationIds: ids }),
    );
    expect(page.data).toMatchObject([
      { id: ids[0], customer_messages: counts },
    ]);
    expect(page.total_count).toBe(2);
    expect(repo.countByOrg).not.toHaveBeenCalled();
    await service.listByOrg('org-1', { ...query, cursor: page.next_cursor! });
    expect(inquiries.page).toHaveBeenLastCalledWith(
      'org-1',
      'unread',
      1,
      { id: ids[0], createdAt: latest },
      undefined,
      true,
    );
    const continuation = await service.listByOrg('org-1', {
      ...query,
      cursor: page.next_cursor!,
      include_context: 'false',
    });
    expect(continuation.data).toEqual(page.data);
    expect(continuation.page_context).toBeUndefined();
    expect(continuation.total_count).toBeUndefined();
    expect(inquiries.page).toHaveBeenLastCalledWith(
      'org-1',
      'unread',
      1,
      { id: ids[0], createdAt: latest },
      undefined,
      false,
    );
  });

  // The client sends its own page size; this is what a caller that does not
  // gets. It is deliberately a screenful, because the table pages with
  // Load-more and every row drags its joined order along with it.
  it('reads 20 rows when the caller asks for no limit', async () => {
    const repo = {
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(0),
    };

    await buildService(repo).listByOrg('org-1', {});

    expect(repo.findByOrg).toHaveBeenCalledWith(
      'org-1',
      undefined,
      expect.anything(),
      expect.objectContaining({ limit: 21 }),
    );
  });

  // The extra row is never returned: it exists only so the response can say
  // whether another page follows without a second round trip.
  it('over-fetches one row past an explicit limit and withholds it', async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      id: `ver-${index}`,
      status: 'confirmed',
      orderId: `order-${index}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      order: { orgId: 'org-1', integrationId: 'int-1' },
    }));
    const repo = {
      findByOrg: jest.fn().mockResolvedValue(rows),
      countByOrg: jest.fn().mockResolvedValue(40),
      countByTab: jest.fn().mockResolvedValue({ all: 40 }),
    };

    const result = await buildService(repo).listByOrg('org-1', { limit: 20 });

    expect(repo.findByOrg).toHaveBeenCalledWith(
      'org-1',
      undefined,
      expect.anything(),
      expect.objectContaining({ limit: 21 }),
    );
    expect(result.data).toHaveLength(20);
    expect(result.next_cursor).not.toBeNull();
    expect(result.total_count).toBe(40);
  });
});

/**
 * Imported orders are held: commit deliberately creates no verification for
 * them, so without this second stream the merchant's own orders would be
 * missing from the list that is supposed to show every order.
 */
describe('Held orders on the verifications listing', () => {
  const heldOrder = (id: string, createdAt: string) => ({
    id,
    orderId: id,
    createdAt,
    orderNumber: `#${id}`,
    customerName: 'Ahmed Ali',
    customerPhone: '+201012345678',
    totalPrice: '750.00',
    currency: 'EGP',
    isTest: false,
    orgId: 'org-1',
    integrationId: 'int-1',
    externalOrderId: `ref:${id}`,
    stage: 'awaiting_start',
  });

  const verification = (id: string, createdAt: string) => ({
    id,
    status: 'confirmed',
    orderId: `order-${id}`,
    createdAt,
    metadata: null,
    order: { orgId: 'org-1', integrationId: 'int-1' },
  });

  function service(repo: Record<string, unknown>) {
    return new VerificationsService(
      withHeldDefaults(repo) as never,
      {
        beginReads: jest.fn(),
        readEntitlement: jest.fn().mockResolvedValue({
          consumedCount: 0,
          includedLimit: 30,
          periodEnd: null,
        }),
      } as never,
      {
        findByOrg: jest.fn().mockResolvedValue([
          {
            id: 'int-1',
            orgId: 'org-1',
            isActive: true,
            platformType: 'standalone',
          },
        ]),
      } as never,
      {} as never,
      new CommerceOutcomeRegistryService({} as never, []),
      { finalizeVerification: jest.fn() } as never,
    );
  }

  it('shows a held order as awaiting_start with nothing to act on', async () => {
    const result = await service({
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(0),
      findHeldByOrg: jest
        .fn()
        .mockResolvedValue([heldOrder('order-1', '2026-09-19T10:00:00.000Z')]),
      countHeldByOrg: jest.fn().mockResolvedValue(1),
    }).listByOrg('org-1', {});

    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      id: 'order-1',
      order_id: 'order-1',
      status: 'awaiting_start',
      order_number: '#order-1',
      customer_name: 'Ahmed Ali',
      total_price: '750.00',
    });
    // Nothing has been sent, so there is nothing to cancel or retry.
    expect(result.data[0].capabilities).toEqual([]);
    expect(result.total_count).toBe(1);
  });

  it.each(['queued', 'sending'])(
    'shows an order without a verification at its %s stage',
    async (stage) => {
      const result = await service({
        findByOrg: jest.fn().mockResolvedValue([]),
        countByOrg: jest.fn().mockResolvedValue(0),
        findHeldByOrg: jest.fn().mockResolvedValue([
          {
            ...heldOrder('order-1', '2026-09-19T10:00:00.000Z'),
            stage,
          },
        ]),
        countHeldByOrg: jest.fn().mockResolvedValue(1),
      }).listByOrg('org-1', {});

      expect(result.data[0]).toMatchObject({ id: 'order-1', status: stage });
      expect(result.data[0].capabilities).toEqual([]);
    },
  );

  it('interleaves held orders with verifications by recency', async () => {
    const result = await service({
      findByOrg: jest
        .fn()
        .mockResolvedValue([
          verification('ver-1', '2026-09-19T12:00:00.000Z'),
          verification('ver-2', '2026-09-19T08:00:00.000Z'),
        ]),
      countByOrg: jest.fn().mockResolvedValue(2),
      findHeldByOrg: jest
        .fn()
        .mockResolvedValue([heldOrder('order-1', '2026-09-19T10:00:00.000Z')]),
      countHeldByOrg: jest.fn().mockResolvedValue(1),
      countByTab: jest.fn().mockResolvedValue({ all: 2 }),
    }).listByOrg('org-1', {});

    expect(result.data.map((row) => row.id)).toEqual([
      'ver-1',
      'order-1',
      'ver-2',
    ]);
    expect(result.total_count).toBe(3);
  });

  it('counts both streams behind one total', async () => {
    const result = await service({
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(12),
      countByTab: jest.fn().mockResolvedValue({ all: 12 }),
      findHeldByOrg: jest.fn().mockResolvedValue([]),
      countHeldByOrg: jest.fn().mockResolvedValue(30),
    }).listByOrg('org-1', {});

    expect(result.total_count).toBe(42);
  });

  it('reads only held orders when the filter asks for awaiting_start', async () => {
    const repo = {
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(0),
      findHeldByOrg: jest.fn().mockResolvedValue([]),
      countHeldByOrg: jest.fn().mockResolvedValue(0),
    };

    await service(repo).listByOrg('org-1', { status: 'awaiting_start' });

    expect(repo.findByOrg).not.toHaveBeenCalled();
    expect(repo.findHeldByOrg).toHaveBeenCalled();
  });

  it('skips the held stream when the filter names only stored statuses', async () => {
    const repo = {
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(0),
      findHeldByOrg: jest.fn().mockResolvedValue([]),
      countHeldByOrg: jest.fn().mockResolvedValue(0),
    };

    await service(repo).listByOrg('org-1', { status: 'confirmed' });

    expect(repo.findHeldByOrg).not.toHaveBeenCalled();
    expect(repo.findByOrg).toHaveBeenCalledWith(
      'org-1',
      ['confirmed'],
      expect.anything(),
      expect.anything(),
    );
  });

  it('passes the import batch filter to both streams', async () => {
    const repo = {
      findByOrg: jest.fn().mockResolvedValue([]),
      countByOrg: jest.fn().mockResolvedValue(0),
      findHeldByOrg: jest.fn().mockResolvedValue([]),
      countHeldByOrg: jest.fn().mockResolvedValue(0),
      countByTab: jest.fn().mockResolvedValue({ all: 0 }),
    };
    const importBatchId = '5f1c6f7e-6d7a-4a53-9c6e-0d9b1c2e3f40';

    await service(repo).listByOrg('org-1', { importBatchId });

    expect(repo.findByOrg).toHaveBeenCalledWith(
      'org-1',
      undefined,
      expect.anything(),
      expect.objectContaining({ importBatchId }),
    );
    expect(repo.findHeldByOrg).toHaveBeenCalledWith(
      'org-1',
      expect.anything(),
      expect.objectContaining({ importBatchId }),
    );
    // The total has to describe the same filtered set as the rows.
    expect(repo.countByTab).toHaveBeenCalledWith(
      'org-1',
      expect.anything(),
      importBatchId,
    );
    expect(repo.countByOrg).not.toHaveBeenCalled();
    expect(repo.countHeldByOrg).toHaveBeenCalledWith(
      'org-1',
      expect.anything(),
      importBatchId,
    );
  });

  it('still refuses a status that is neither stored nor a hold state', async () => {
    await expect(
      service({
        findByOrg: jest.fn(),
        countByOrg: jest.fn(),
      }).listByOrg('org-1', { status: 'not_a_status' }),
    ).rejects.toThrow(/Invalid status filter/);
  });

  it('pages the merged stream and withholds the over-fetched row', async () => {
    const verifications = Array.from({ length: 2 }, (_, index) =>
      verification(`ver-${index}`, `2026-09-19T1${index}:00:00.000Z`),
    );
    const held = Array.from({ length: 2 }, (_, index) =>
      heldOrder(`order-${index}`, `2026-09-19T0${index}:00:00.000Z`),
    );

    const result = await service({
      findByOrg: jest.fn().mockResolvedValue(verifications),
      countByOrg: jest.fn().mockResolvedValue(2),
      findHeldByOrg: jest.fn().mockResolvedValue(held),
      countHeldByOrg: jest.fn().mockResolvedValue(2),
    }).listByOrg('org-1', { limit: 3 });

    expect(result.data).toHaveLength(3);
    expect(result.next_cursor).not.toBeNull();
  });
});

describe('Customer track record and export', () => {
  function buildService(repo: Record<string, unknown>) {
    return new VerificationsService(
      withHeldDefaults(repo) as never,
      {
        beginReads: jest.fn(),
        readEntitlement: jest.fn().mockResolvedValue({
          consumedCount: 0,
          includedLimit: 30,
          periodEnd: null,
        }),
      } as never,
      {
        findByOrg: jest.fn().mockResolvedValue([
          {
            id: 'int-1',
            orgId: 'org-1',
            isActive: true,
            platformType: 'shopify',
            timezone: 'Africa/Cairo',
          },
        ]),
      } as never,
      {} as never,
      new CommerceOutcomeRegistryService({} as never, [
        new ShopifyOutcomeAdapter({} as never),
      ]),
      { finalizeVerification: jest.fn() } as never,
    );
  }

  const row = (id: string, status: string, order: Record<string, unknown>) => ({
    id,
    status,
    orderId: `order-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    order: {
      orgId: 'org-1',
      integrationId: 'int-1',
      externalOrderId: `ext-${id}`,
      isTest: false,
      ...order,
    },
  });

  it('reports the other orders of each customer from one grouped read', async () => {
    const repo = {
      findByOrg: jest.fn().mockResolvedValue([
        row('a', 'canceled', { customerPhone: '+201000000001' }),
        row('b', 'confirmed', { customerPhone: '+201000000001' }),
        row('c', 'sent', { customerPhone: '+201000000002' }),
        row('t', 'confirmed', {
          customerPhone: '+201000000003',
          isTest: true,
        }),
      ]),
      countByOrg: jest.fn().mockResolvedValue(4),
      getCustomerHistoryByPhones: jest.fn().mockResolvedValue([
        {
          phone: '+201000000001',
          orders: 5,
          confirmed: 3,
          canceled: 2,
          noReply: 0,
        },
      ]),
    };

    const result = await buildService(repo).listByOrg('org-1', {});

    expect(repo.getCustomerHistoryByPhones).toHaveBeenCalledTimes(1);
    expect(repo.getCustomerHistoryByPhones).toHaveBeenCalledWith('org-1', [
      '+201000000001',
      '+201000000002',
    ]);
    expect(result.data.map((item) => item.customer_history)).toEqual([
      {
        other_orders: 4,
        confirmed: 3,
        canceled: 1,
        no_reply: 0,
        other_stores: 0,
      },
      {
        other_orders: 4,
        confirmed: 2,
        canceled: 2,
        no_reply: 0,
        other_stores: 0,
      },
      {
        other_orders: 0,
        confirmed: 0,
        canceled: 0,
        no_reply: 0,
        other_stores: 0,
      },
      null,
    ]);
  });

  describe('other stores', () => {
    const hasher = new CustomerPhoneHasher(new ConfigService({}));
    const counts = (partial: Record<string, number>) => ({
      orders: 0,
      confirmed: 0,
      canceled_by_customer: 0,
      canceled_other: 0,
      no_reply: 0,
      no_whatsapp: 0,
      delivered: 0,
      stores: 0,
      ...partial,
    });

    function buildWithArchive(
      repo: Record<string, unknown>,
      archive: { findPhoneHistory: jest.Mock },
    ) {
      return new VerificationsService(
        withHeldDefaults(repo) as never,
        {
          beginReads: jest.fn(),
          readEntitlement: jest.fn().mockResolvedValue({
            consumedCount: 0,
            includedLimit: 30,
            periodEnd: null,
          }),
        } as never,
        {
          findByOrg: jest.fn().mockResolvedValue([
            {
              id: 'int-1',
              orgId: 'org-1',
              isActive: true,
              platformType: 'shopify',
              timezone: 'Africa/Cairo',
            },
          ]),
        } as never,
        {} as never,
        new CommerceOutcomeRegistryService({} as never, [
          new ShopifyOutcomeAdapter({} as never),
        ]),
        { finalizeVerification: jest.fn() } as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        hasher,
        archive as never,
      );
    }

    const page = () => ({
      findByOrg: jest.fn().mockResolvedValue([
        row('a', 'confirmed', { customerPhone: '+201000000001' }),
        row('b', 'sent', { customerPhone: '+20 100 000 0002' }),
        row('t', 'confirmed', {
          customerPhone: '+201000000003',
          isTest: true,
        }),
      ]),
      countByOrg: jest.fn().mockResolvedValue(3),
      getCustomerHistoryByPhones: jest.fn().mockResolvedValue([
        {
          phone: '+201000000001',
          orders: 2,
          confirmed: 2,
          canceled: 0,
          noReply: 0,
        },
      ]),
    });

    it("adds two or more orders at other stores, read without the user's org", async () => {
      const first = hasher.hash('+201000000001')!;
      const second = hasher.hash('+20 100 000 0002')!;
      const archive = {
        findPhoneHistory: jest.fn().mockResolvedValue(
          new Map([
            [
              first,
              counts({
                orders: 4,
                confirmed: 1,
                canceled_by_customer: 1,
                canceled_other: 1,
                no_reply: 1,
                stores: 2,
              }),
            ],
            [second, counts({ orders: 1, no_reply: 1, stores: 1 })],
          ]),
        ),
      };

      const result = await buildWithArchive(page(), archive).listByOrg(
        'org-1',
        {},
      );

      expect(archive.findPhoneHistory).toHaveBeenCalledTimes(1);
      expect(archive.findPhoneHistory).toHaveBeenCalledWith([first, second], {
        excludeOrgId: 'org-1',
      });
      expect(result.data.map((item) => item.customer_history)).toEqual([
        {
          other_orders: 5,
          confirmed: 2,
          canceled: 2,
          no_reply: 1,
          other_stores: 2,
        },
        // One order elsewhere is not shown.
        {
          other_orders: 0,
          confirmed: 0,
          canceled: 0,
          no_reply: 0,
          other_stores: 0,
        },
        null,
      ]);
    });

    it("keeps this store's history when the other stores read fails", async () => {
      const archive = {
        findPhoneHistory: jest
          .fn()
          .mockRejectedValue(new Error('pool stalled')),
      };

      const result = await buildWithArchive(page(), archive).listByOrg(
        'org-1',
        {},
      );

      expect(result.data.map((item) => item.customer_history)).toEqual([
        {
          other_orders: 1,
          confirmed: 1,
          canceled: 0,
          no_reply: 0,
          other_stores: 0,
        },
        {
          other_orders: 0,
          confirmed: 0,
          canceled: 0,
          no_reply: 0,
          other_stores: 0,
        },
        null,
      ]);
    });

    it('asks nothing of the other stores for a page of test orders only', async () => {
      const archive = { findPhoneHistory: jest.fn() };
      const repo = {
        ...page(),
        findByOrg: jest.fn().mockResolvedValue([
          row('t', 'confirmed', {
            customerPhone: '+201000000003',
            isTest: true,
          }),
        ]),
      };

      await buildWithArchive(repo, archive).listByOrg('org-1', {});

      expect(archive.findPhoneHistory).not.toHaveBeenCalled();
    });
  });

  it('exports the filtered list for the authenticated org as CSV', async () => {
    const repo = {
      findForExport: jest.fn().mockResolvedValue([
        {
          orderNumber: '#1170',
          customerName: 'Russell Winfield',
          customerPhone: '+201148675077',
          totalPrice: '973.75',
          currency: 'USD',
          shippingRegion: 'Cairo',
          shippingAddress: '12 Tahrir St, Floor 3',
          lineItems: null,
          status: 'confirmed',
          createdAt: '2026-10-09T14:42:00.000Z',
          confirmedAt: '2026-10-09T14:50:00.000Z',
          canceledAt: null,
          shippingStatus: 'read',
          shippingReasonCode: null,
          shippingReply: 'address',
          shippingReplyResolvedAt: null,
        },
      ]),
    };

    const csv = await buildService(repo).exportByOrg('org-1', {
      tab: 'confirmed',
      q: '#11 70',
    });

    expect(repo.findForExport).toHaveBeenCalledWith(
      'org-1',
      expect.anything(),
      { tab: 'confirmed', searchDigits: '1170', importBatchId: undefined },
      5001,
    );
    expect(csv).toContain(
      '#1170,Russell Winfield,+201148675077,973.75,USD,confirmed,read,address,',
    );
    expect(csv).toContain('2026-10-09 17:42');
  });

  it('refuses an export larger than one file instead of truncating it', async () => {
    const repo = {
      findForExport: jest.fn().mockResolvedValue(new Array(5001).fill({})),
    };

    await expect(
      buildService(repo).exportByOrg('org-1', {}),
    ).rejects.toMatchObject({
      response: { code: 'VERIFICATION_EXPORT_TOO_LARGE' },
    });
  });
});

describe('Manual confirmation of an order with an open change request', () => {
  const user = {
    userId: 'user-1',
    orgId: 'org-1',
    role: 'owner',
  } as never;

  function buildService(openRequest: unknown, resolution: unknown) {
    const verificationsRepo = {
      findByIdForOrg: jest.fn().mockResolvedValue({
        id: 'ver-1',
        orgId: 'org-1',
        status: 'delivered',
      }),
      markMerchantConfirmed: jest.fn().mockResolvedValue({ id: 'ver-1' }),
    };
    const changeRequests = {
      findOpenForVerification: jest.fn().mockResolvedValue(openRequest),
      resolveByMerchantConfirmation: jest.fn().mockResolvedValue(resolution),
    };
    const verificationHub = { finalizeVerification: jest.fn() };
    const service = new VerificationsService(
      verificationsRepo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      verificationHub as never,
      undefined,
      undefined,
      changeRequests as never,
    );
    return { service, verificationsRepo, changeRequests, verificationHub };
  }

  it('confirms through the request, which closes it with the merchant as actor', async () => {
    const { service, verificationsRepo, changeRequests, verificationHub } =
      buildService(
        { id: 'cr-1', status: 'open' },
        { outcome: 'resolved', request: {}, verification: { id: 'ver-1' } },
      );

    await expect(service.confirmManually(user, 'ver-1')).resolves.toEqual({
      success: true,
      verificationId: 'ver-1',
      status: 'confirmed',
    });
    expect(changeRequests.resolveByMerchantConfirmation).toHaveBeenCalledWith({
      orgId: 'org-1',
      verificationId: 'ver-1',
      actorUserId: 'user-1',
    });
    expect(verificationsRepo.markMerchantConfirmed).not.toHaveBeenCalled();
    expect(verificationHub.finalizeVerification).toHaveBeenCalledWith(
      'ver-1',
      'confirmed',
    );
  });

  it('reports a conflict when the customer settled the request first', async () => {
    const { service, verificationHub } = buildService(
      { id: 'cr-1', status: 'open' },
      {
        outcome: 'already_resolved',
        request: null,
        verificationStatus: 'canceled',
      },
    );

    await expect(service.confirmManually(user, 'ver-1')).rejects.toMatchObject({
      response: { code: 'VERIFICATION_NOT_CONFIRMABLE' },
    });
    expect(verificationHub.finalizeVerification).not.toHaveBeenCalled();
  });

  it('keeps the plain manual confirmation when no request is open', async () => {
    const { service, verificationsRepo } = buildService(undefined, undefined);

    await service.confirmManually(user, 'ver-1');

    expect(verificationsRepo.markMerchantConfirmed).toHaveBeenCalledWith(
      'ver-1',
      'org-1',
      'user-1',
    );
  });
});
