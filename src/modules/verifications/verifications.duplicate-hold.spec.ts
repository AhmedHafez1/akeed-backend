import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { ShopifyOutcomeAdapter } from '../../infrastructure/spokes/shopify/services/shopify-outcome.adapter';
import { VerificationsService } from './verifications.service';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';

const owner: AuthenticatedUser = {
  userId: 'user-1',
  orgId: 'org-1',
  role: 'owner',
  source: 'supabase',
} as AuthenticatedUser;

function buildOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-2',
    orgId: 'org-1',
    integrationId: 'int-1',
    externalOrderId: 'ext-2',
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

function createMocks() {
  const verificationsRepo = {
    findByIdForOrg: jest.fn().mockResolvedValue({
      id: 'v-2',
      orgId: 'org-1',
      orderId: 'order-2',
      status: 'on_hold',
      cancellationSource: null,
      merchantCanceledAt: null,
    }),
    releaseHeld: jest.fn().mockResolvedValue(true),
    returnToHold: jest.fn().mockResolvedValue(true),
    findNeedsActionReason: jest.fn().mockResolvedValue('possible_duplicate'),
    markMerchantNoReplyCanceled: jest.fn(),
  };
  const ordersRepo = { findById: jest.fn().mockResolvedValue(buildOrder()) };
  const orderAdmin = {
    cancelOrder: jest.fn().mockResolvedValue({ jobId: 'job-1' }),
  };
  const orderTagging = { addOrderTag: jest.fn().mockResolvedValue(undefined) };
  const hub = {
    finalizeVerification: jest.fn(),
    resumeInitialSend: jest.fn().mockResolvedValue(undefined),
  };
  const service = new VerificationsService(
    verificationsRepo as never,
    {} as never,
    null as never,
    ordersRepo as never,
    new CommerceOutcomeRegistryService(
      {
        findForOutcomeDispatch: (...args: unknown[]) =>
          ordersRepo.findById(...args) as unknown,
      } as never,
      [new ShopifyOutcomeAdapter({ ...orderAdmin, ...orderTagging } as never)],
    ),
    hub as never,
  );
  return { service, verificationsRepo, ordersRepo, orderAdmin, hub };
}

describe('Sending an order held as a possible duplicate', () => {
  it('reopens it and hands it to the normal send path', async () => {
    const { service, verificationsRepo, hub } = createMocks();
    verificationsRepo.findByIdForOrg
      .mockResolvedValueOnce({
        id: 'v-2',
        orgId: 'org-1',
        orderId: 'order-2',
        status: 'on_hold',
      })
      .mockResolvedValueOnce({ id: 'v-2', orgId: 'org-1', status: 'sent' });

    const result = await service.releaseHeldOrder(owner, 'v-2');

    expect(verificationsRepo.releaseHeld).toHaveBeenCalledWith(
      'v-2',
      'org-1',
      'user-1',
    );
    expect(hub.resumeInitialSend).toHaveBeenCalledWith(
      'v-2',
      { id: 'order-2', orgId: 'org-1' },
      expect.objectContaining({ id: 'int-1' }),
    );
    expect(result).toEqual({
      success: true,
      verificationId: 'v-2',
      status: 'sent',
    });
  });

  it('refuses a viewer before reading anything', async () => {
    const { service, verificationsRepo, hub } = createMocks();

    await expect(
      service.releaseHeldOrder({ ...owner, role: 'viewer' }, 'v-2'),
    ).rejects.toMatchObject({
      response: { code: 'VERIFICATION_ROLE_REQUIRED' },
    });
    expect(verificationsRepo.findByIdForOrg).not.toHaveBeenCalled();
    expect(hub.resumeInitialSend).not.toHaveBeenCalled();
  });

  it('answers not found for another organization', async () => {
    const { service, verificationsRepo, hub } = createMocks();
    verificationsRepo.findByIdForOrg.mockResolvedValue(null);

    await expect(service.releaseHeldOrder(owner, 'v-2')).rejects.toMatchObject({
      response: { code: 'VERIFICATION_NOT_FOUND' },
    });
    expect(verificationsRepo.releaseHeld).not.toHaveBeenCalled();
    expect(hub.resumeInitialSend).not.toHaveBeenCalled();
  });

  it('answers not found when the order belongs to another organization', async () => {
    const { service, ordersRepo, verificationsRepo } = createMocks();
    ordersRepo.findById.mockResolvedValue(buildOrder({ orgId: 'org-2' }));

    await expect(service.releaseHeldOrder(owner, 'v-2')).rejects.toMatchObject({
      response: { code: 'VERIFICATION_NOT_FOUND' },
    });
    expect(verificationsRepo.releaseHeld).not.toHaveBeenCalled();
  });

  it.each(['pending', 'sent', 'confirmed', 'canceled', 'blocked'])(
    'refuses an order at %s',
    async (status) => {
      const { service, verificationsRepo, hub } = createMocks();
      verificationsRepo.findByIdForOrg.mockResolvedValue({
        id: 'v-2',
        orgId: 'org-1',
        orderId: 'order-2',
        status,
      });

      await expect(
        service.releaseHeldOrder(owner, 'v-2'),
      ).rejects.toMatchObject({
        response: { code: 'VERIFICATION_NOT_ON_HOLD' },
      });
      expect(verificationsRepo.releaseHeld).not.toHaveBeenCalled();
      expect(hub.resumeInitialSend).not.toHaveBeenCalled();
    },
  );

  it('refuses the second of two clicks', async () => {
    const { service, verificationsRepo, hub } = createMocks();
    verificationsRepo.releaseHeld.mockResolvedValue(false);

    await expect(service.releaseHeldOrder(owner, 'v-2')).rejects.toMatchObject({
      response: { code: 'VERIFICATION_NOT_ON_HOLD' },
    });
    expect(hub.resumeInitialSend).not.toHaveBeenCalled();
  });

  it('puts the order back on hold when the hand-off fails', async () => {
    const { service, verificationsRepo, hub } = createMocks();
    hub.resumeInitialSend.mockRejectedValue(new Error('queue down'));

    await expect(service.releaseHeldOrder(owner, 'v-2')).rejects.toMatchObject({
      response: { code: 'VERIFICATION_HOLD_RELEASE_FAILED' },
    });
    expect(verificationsRepo.returnToHold).toHaveBeenCalledWith('v-2', 'org-1');
  });
});

describe('Canceling an order held as a possible duplicate', () => {
  it('cancels it in the store like an unanswered order', async () => {
    const { service, verificationsRepo, orderAdmin } = createMocks();
    verificationsRepo.markMerchantNoReplyCanceled.mockResolvedValue({
      id: 'v-2',
      status: 'canceled',
    });

    const result = await service.cancelNoReplyOrder(owner, 'v-2');

    expect(result.success).toBe(true);
    expect(orderAdmin.cancelOrder).toHaveBeenCalled();
    expect(verificationsRepo.markMerchantNoReplyCanceled).toHaveBeenCalledWith(
      'v-2',
      'org-1',
      expect.any(String),
      expect.anything(),
    );
  });

  it('returns the earlier cancellation for a repeated request', async () => {
    const { service, verificationsRepo, orderAdmin } = createMocks();
    verificationsRepo.findByIdForOrg.mockResolvedValue({
      id: 'v-2',
      orgId: 'org-1',
      orderId: 'order-2',
      status: 'canceled',
      cancellationSource: 'merchant_duplicate',
      merchantCanceledAt: '2026-12-17T10:00:00Z',
    });

    const result = await service.cancelNoReplyOrder(owner, 'v-2');

    expect(result.alreadyCanceled).toBe(true);
    expect(orderAdmin.cancelOrder).not.toHaveBeenCalled();
  });
});
