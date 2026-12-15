import { isBillingStatusActive } from '../../../../shared/utils/billing.util';
import { ShopifyBillingWebhookService } from '../services/shopify-billing-webhook.service';
import { ShopifySubscriptionSyncService } from './shopify-subscription-sync.service';
import { isShopifySubscriptionSyncEnabled } from './shopify-subscription-sync.constants';

/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */

const SUB = 'gid://shopify/AppSubscription/CURRENT';
const PAYMENT_REQUIRED = Object.assign(new Error('Payment Required'), {
  isAxiosError: true,
  response: { status: 402 },
});

function makeStore(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-1',
    orgId: 'org-1',
    platformType: 'shopify',
    platformStoreUrl: 'test.myshopify.com',
    isActive: true,
    billingStatus: 'active',
    billingPlanId: 'pro',
    shopifySubscriptionId: SUB,
    billingActivatedAt: '2026-01-01T00:00:00Z',
    billingCanceledAt: null,
    billingStatusUpdatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function setup(stores: Array<Record<string, unknown>>) {
  const integrationsRepo = {
    findActiveShopifySubscriptions: jest.fn().mockResolvedValue(stores),
    findByPlatformDomain: jest.fn(
      (domain: string) =>
        stores.find((store) => store.platformStoreUrl === domain) ?? undefined,
    ),
    reconcileShopifySubscriptionStatus: jest.fn().mockResolvedValue(true),
    endShopifySubscriptionForFreePlan: jest.fn().mockResolvedValue(true),
  };
  const billing = {
    getAppSubscriptionStatus: jest.fn(),
    listActiveAppSubscriptions: jest.fn().mockResolvedValue([]),
  };
  const capacityRecovery = { request: jest.fn() };
  // The real webhook rules, so the reconciliation is tested against them.
  const webhookService = new ShopifyBillingWebhookService(
    integrationsRepo as any,
    { insertIfNew: jest.fn() } as any,
    { closeOpenForUninstalledStore: jest.fn() } as any,
    { stopPendingForIntegration: jest.fn() } as any,
    capacityRecovery as any,
  );
  const service = new ShopifySubscriptionSyncService(
    integrationsRepo as any,
    billing as any,
    webhookService,
  );
  return { service, integrationsRepo, billing, capacityRecovery };
}

describe('ShopifySubscriptionSyncService', () => {
  it('blocks a store whose subscription Shopify reports as cancelled', async () => {
    const { service, integrationsRepo, billing, capacityRecovery } = setup([
      makeStore(),
    ]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });

    const summary = await service.reconcileAll();

    expect(billing.getAppSubscriptionStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
    );
    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
      expect.objectContaining({
        billingStatus: 'cancelled',
        billingCanceledAt: expect.any(String),
      }),
    );
    const [, , update] =
      integrationsRepo.reconcileShopifySubscriptionStatus.mock.calls[0];
    expect(update).not.toHaveProperty('isActive');
    expect(capacityRecovery.request).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 1, corrected: 1, failed: 0 });
  });

  it('holds a store that Shopify bills through a newer subscription', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    billing.listActiveAppSubscriptions.mockResolvedValue([
      { id: 'gid://shopify/AppSubscription/NEWER', status: 'ACTIVE' },
    ]);

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 1, corrected: 0, held: 1 });
  });

  const free = {
    id: 'gid://shopify/AppSubscription/FREE',
    status: 'ACTIVE',
    createdAt: '2026-12-14T17:56:00Z',
    isFree: true,
  };

  function cancelledWithReplacement(
    store: Record<string, unknown>,
    active: unknown[],
  ) {
    const context = setup([store]);
    context.billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    context.billing.listActiveAppSubscriptions.mockResolvedValue(active);
    return context;
  }

  it('keeps the charged period, then stops, when the replacement is free', async () => {
    const store = makeStore({ billingActivatedAt: '2026-11-20T01:02:03Z' });
    const { service, integrationsRepo } = cancelledWithReplacement(store, [
      free,
    ]);

    const summary = await service.reconcileAll();

    // The end of the period running at the switch, however late it is read.
    expect(
      integrationsRepo.endShopifySubscriptionForFreePlan,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
      '2026-12-20T01:02:03.000Z',
    );
    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 1, corrected: 1, held: 0 });
  });

  it('ends the plan at the first charge for a subscription still in trial', async () => {
    const { service, integrationsRepo } = cancelledWithReplacement(
      makeStore({ billingActivatedAt: '2026-12-18T00:00:00Z' }),
      [free],
    );

    await service.reconcileAll();

    expect(
      integrationsRepo.endShopifySubscriptionForFreePlan,
    ).toHaveBeenCalledWith(expect.anything(), SUB, '2026-12-18T00:00:00.000Z');
  });

  it.each([
    ['one replacement is paid', {}, [free, { ...free, isFree: false }]],
    ['the store is already blocked', { billingStatus: 'cancelled' }, [free]],
    ['the store has no activation date', { billingActivatedAt: null }, [free]],
  ])('still holds the store when %s', async (_case, overrides, active) => {
    const { service, integrationsRepo } = cancelledWithReplacement(
      makeStore(overrides),
      active,
    );

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.endShopifySubscriptionForFreePlan,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ held: 1, corrected: 0 });
  });

  it('holds the store when billing changed during the read', async () => {
    const { service, integrationsRepo } = cancelledWithReplacement(
      makeStore(),
      [free],
    );
    integrationsRepo.endShopifySubscriptionForFreePlan.mockResolvedValue(false);

    const summary = await service.reconcileAll();

    expect(summary).toMatchObject({ held: 1, corrected: 0 });
  });

  it.each(['cancelled', 'canceled'])(
    'holds a store already marked %s that Shopify bills through a newer subscription',
    async (billingStatus) => {
      const { service, integrationsRepo, billing } = setup([
        makeStore({ billingStatus }),
      ]);
      billing.getAppSubscriptionStatus.mockResolvedValue({
        id: SUB,
        status: billingStatus.toUpperCase(),
      });
      billing.listActiveAppSubscriptions.mockResolvedValue([
        { id: 'gid://shopify/AppSubscription/NEWER', status: 'ACTIVE' },
      ]);

      const summary = await service.reconcileAll();

      expect(
        integrationsRepo.reconcileShopifySubscriptionStatus,
      ).not.toHaveBeenCalled();
      expect(summary).toMatchObject({
        checked: 1,
        held: 1,
        unchanged: 0,
        corrected: 0,
      });
    },
  );

  it.each([
    ['has no active subscription', []],
    [
      'lists only the stored subscription',
      [{ id: SUB, status: 'ACTIVE' as const }],
    ],
  ])(
    'leaves a cancelled store unchanged when Shopify %s',
    async (_case, active) => {
      const { service, integrationsRepo, billing } = setup([
        makeStore({ billingStatus: 'cancelled' }),
      ]);
      billing.getAppSubscriptionStatus.mockResolvedValue({
        id: SUB,
        status: 'CANCELLED',
      });
      billing.listActiveAppSubscriptions.mockResolvedValue(active);

      const summary = await service.reconcileAll();

      expect(
        integrationsRepo.reconcileShopifySubscriptionStatus,
      ).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ unchanged: 1, held: 0, corrected: 0 });
    },
  );

  it('leaves a cancelled store unchanged when the replacement lookup returns 402', async () => {
    const { service, integrationsRepo, billing } = setup([
      makeStore({ billingStatus: 'cancelled' }),
    ]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    billing.listActiveAppSubscriptions.mockRejectedValue(PAYMENT_REQUIRED);

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ unchanged: 1, held: 0, failed: 0 });
  });

  it('does not hold a cancelled store whose billing callback landed meanwhile', async () => {
    const { service, integrationsRepo, billing } = setup([
      makeStore({ billingStatus: 'cancelled' }),
    ]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    integrationsRepo.findByPlatformDomain.mockImplementation(() =>
      makeStore({ shopifySubscriptionId: 'gid://shopify/AppSubscription/NEW' }),
    );

    const summary = await service.reconcileAll();

    expect(billing.listActiveAppSubscriptions).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ ignored: 1, held: 0 });
  });

  it('leaves a store untouched when its active subscriptions cannot be read', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    billing.listActiveAppSubscriptions.mockRejectedValue(
      new Error('Shopify unavailable'),
    );

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ corrected: 0, failed: 1 });
  });

  it('pauses paid sends on a Shopify 402 and still checks other stores', async () => {
    const { service, integrationsRepo, billing, capacityRecovery } = setup([
      makeStore(),
      makeStore({
        id: 'int-2',
        orgId: 'org-2',
        platformStoreUrl: 'other.myshopify.com',
      }),
    ]);
    billing.getAppSubscriptionStatus
      .mockRejectedValueOnce(PAYMENT_REQUIRED)
      .mockResolvedValueOnce({ id: SUB, status: 'ACTIVE' });

    const summary = await service.reconcileAll();

    expect(billing.listActiveAppSubscriptions).not.toHaveBeenCalled();
    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledTimes(1);
    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledWith(expect.objectContaining({ id: 'int-1' }), SUB, {
      billingStatus: 'frozen',
      billingStatusUpdatedAt: expect.any(String),
      billingCanceledAt: expect.any(String),
    });
    const [, , update] =
      integrationsRepo.reconcileShopifySubscriptionStatus.mock.calls[0];
    expect(isBillingStatusActive(update.billingStatus)).toBe(false);
    expect(capacityRecovery.request).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      checked: 2,
      corrected: 1,
      unchanged: 1,
      failed: 0,
    });
  });

  it('handles a shop freeze detected during the replacement subscription lookup', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    billing.listActiveAppSubscriptions.mockRejectedValue(PAYMENT_REQUIRED);

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
      expect.objectContaining({ billingStatus: 'frozen' }),
    );
    expect(summary).toMatchObject({ corrected: 1, failed: 0 });
  });

  it.each(['frozen', 'cancelled'])(
    'preserves an existing %s denial when Shopify returns 402',
    async (billingStatus) => {
      const { service, integrationsRepo, billing } = setup([
        makeStore({ billingStatus }),
      ]);
      billing.getAppSubscriptionStatus.mockRejectedValue(PAYMENT_REQUIRED);

      const summary = await service.reconcileAll();

      expect(
        integrationsRepo.reconcileShopifySubscriptionStatus,
      ).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ unchanged: 1, corrected: 0, failed: 0 });
    },
  );

  it('ignores a shop freeze if billing changed during the lookup', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockRejectedValue(PAYMENT_REQUIRED);
    integrationsRepo.findByPlatformDomain.mockImplementation(() =>
      makeStore({ billingStatusUpdatedAt: '2026-01-02T00:00:00Z' }),
    );

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ ignored: 1, corrected: 0, failed: 0 });
  });

  it('ignores a freeze rejected by the conditional update', async () => {
    const { service, integrationsRepo, billing, capacityRecovery } = setup([
      makeStore(),
    ]);
    billing.getAppSubscriptionStatus.mockRejectedValue(PAYMENT_REQUIRED);
    integrationsRepo.reconcileShopifySubscriptionStatus.mockResolvedValue(
      false,
    );

    const summary = await service.reconcileAll();

    expect(capacityRecovery.request).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ ignored: 1, corrected: 0, failed: 0 });
  });

  it('restores a frozen store that Shopify reports as active again', async () => {
    const { service, integrationsRepo, billing, capacityRecovery } = setup([
      makeStore({ billingStatus: 'frozen' }),
    ]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'ACTIVE',
    });

    await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
      expect.objectContaining({
        billingStatus: 'active',
        billingCanceledAt: null,
      }),
    );
    expect(capacityRecovery.request).toHaveBeenCalledWith(
      'org-1',
      'subscription_active',
    );
  });

  it('writes nothing when Shopify agrees with the stored status', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'ACTIVE',
    });

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 1, unchanged: 1 });
  });

  it('leaves a store untouched when Shopify cannot be reached and checks the rest', async () => {
    const { service, integrationsRepo, billing } = setup([
      makeStore(),
      makeStore({
        id: 'int-2',
        orgId: 'org-2',
        platformStoreUrl: 'other.myshopify.com',
      }),
    ]);
    billing.getAppSubscriptionStatus
      .mockRejectedValueOnce(new Error('Shopify request timed out'))
      .mockResolvedValueOnce({ id: SUB, status: 'EXPIRED' });

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledTimes(1);
    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-2' }),
      SUB,
      expect.objectContaining({ billingStatus: 'expired' }),
    );
    expect(summary).toMatchObject({ checked: 2, corrected: 1, failed: 1 });
  });

  it('ignores the result when the store adopted another subscription meanwhile', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    integrationsRepo.findByPlatformDomain.mockImplementation(() =>
      makeStore({ shopifySubscriptionId: 'gid://shopify/AppSubscription/NEW' }),
    );

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ corrected: 0, ignored: 1 });
  });

  it('ignores the result when the store was uninstalled meanwhile', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'CANCELLED',
    });
    integrationsRepo.findByPlatformDomain.mockImplementation(() =>
      makeStore({ isActive: false }),
    );

    await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
  });

  it('does not let a pending status stop the current plan', async () => {
    const { service, integrationsRepo, billing } = setup([makeStore()]);
    billing.getAppSubscriptionStatus.mockResolvedValue({
      id: SUB,
      status: 'PENDING',
    });

    const summary = await service.reconcileAll();

    expect(
      integrationsRepo.reconcileShopifySubscriptionStatus,
    ).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ ignored: 1 });
  });
});

describe('isShopifySubscriptionSyncEnabled', () => {
  it('is on unless explicitly switched off', () => {
    expect(isShopifySubscriptionSyncEnabled(undefined)).toBe(true);
    expect(isShopifySubscriptionSyncEnabled('true')).toBe(true);
    expect(isShopifySubscriptionSyncEnabled(' FALSE ')).toBe(false);
  });
});

describe('ShopifySubscriptionSyncService — Shopify App Pricing stores', () => {
  function hostedSetup(result: 'legacy' | 'hosted' | 'unavailable') {
    const store = makeStore();
    const integrationsRepo = {
      findById: jest.fn().mockResolvedValue(store),
      findActiveShopifyHostedSweepCandidates: jest
        .fn()
        .mockResolvedValue([store]),
      reconcileShopifySubscriptionStatus: jest.fn().mockResolvedValue(true),
    };
    const billing = {
      getAppSubscriptionStatus: jest
        .fn()
        .mockResolvedValue({ id: SUB, status: 'ACTIVE' }),
      listActiveAppSubscriptions: jest.fn().mockResolvedValue([]),
    };
    const hostedBilling = {
      shouldRefresh: jest.fn().mockReturnValue(true),
      isSweepDue: jest.fn().mockReturnValue(true),
      refresh: jest.fn().mockResolvedValue(result),
    };
    const service = new ShopifySubscriptionSyncService(
      integrationsRepo as any,
      billing as any,
      {
        applySubscriptionStatus: jest.fn().mockResolvedValue('unchanged'),
      } as any,
      hostedBilling as any,
    );
    return { service, integrationsRepo, billing, hostedBilling };
  }

  it('passes the webhook status to the Partner read and skips the Billing API check', async () => {
    const { service, billing, hostedBilling } = hostedSetup('hosted');
    await service.reconcileWebhook('int-1', 'org-1', 'frozen');
    expect(hostedBilling.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      'frozen',
    );
    expect(billing.getAppSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('falls back to the Billing API check for a store still on the legacy path', async () => {
    const { service, billing } = hostedSetup('legacy');
    await service.reconcileWebhook('int-1', 'org-1');
    expect(billing.getAppSubscriptionStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1' }),
      SUB,
    );
  });

  it('fails the job so BullMQ retries when Shopify cannot be read', async () => {
    const { service } = hostedSetup('unavailable');
    await expect(service.reconcileWebhook('int-1', 'org-1')).rejects.toThrow(
      'Shopify billing reconciliation failed',
    );
  });

  it('ignores a job whose store belongs to another organization', async () => {
    const { service, hostedBilling } = hostedSetup('hosted');
    await service.reconcileWebhook('int-1', 'org-2');
    expect(hostedBilling.refresh).not.toHaveBeenCalled();
  });
});

describe('ShopifySubscriptionSyncService — hosted sweep', () => {
  it('reads only the hosted stores that are due', async () => {
    const due = makeStore({ id: 'due' });
    const fresh = makeStore({ id: 'fresh' });
    const hostedBilling = {
      shouldRefresh: jest.fn().mockReturnValue(true),
      isSweepDue: jest.fn((store: { id: string }) => store.id === 'due'),
      refresh: jest.fn().mockResolvedValue('hosted'),
    };
    const service = new ShopifySubscriptionSyncService(
      {
        findActiveShopifyHostedSweepCandidates: jest
          .fn()
          .mockResolvedValue([due, fresh]),
        findById: jest.fn((id: string) =>
          Promise.resolve(id === 'due' ? due : fresh),
        ),
      } as any,
      { getAppSubscriptionStatus: jest.fn() } as any,
      {} as any,
      hostedBilling as any,
    );

    await service.reconcileHosted();

    expect(hostedBilling.refresh).toHaveBeenCalledTimes(1);
    expect(hostedBilling.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'due' }),
      undefined,
    );
  });

  it('skips a due store that was uninstalled before its full row was read', async () => {
    const gone = makeStore({ id: 'gone', isActive: false });
    const hostedBilling = {
      shouldRefresh: jest.fn().mockReturnValue(true),
      isSweepDue: jest.fn().mockReturnValue(true),
      refresh: jest.fn().mockResolvedValue('hosted'),
    };
    const integrationsRepo = {
      findActiveShopifyHostedSweepCandidates: jest
        .fn()
        .mockResolvedValue([{ id: 'gone' }]),
      findById: jest.fn().mockResolvedValue(gone),
    };
    const service = new ShopifySubscriptionSyncService(
      integrationsRepo as any,
      { getAppSubscriptionStatus: jest.fn() } as any,
      {} as any,
      hostedBilling as any,
    );

    await service.reconcileHosted();

    expect(integrationsRepo.findById).toHaveBeenCalledWith('gone');
    expect(hostedBilling.refresh).not.toHaveBeenCalled();
  });

  it('backs off a store whose sweep read keeps failing, and resets on success', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-11T10:00:00Z') });
    try {
      const stuck = makeStore({ id: 'stuck' });
      const hostedBilling = {
        shouldRefresh: jest.fn().mockReturnValue(true),
        isSweepDue: jest.fn().mockReturnValue(true),
        refresh: jest.fn().mockResolvedValue('unavailable'),
      };
      const service = new ShopifySubscriptionSyncService(
        {
          findActiveShopifyHostedSweepCandidates: jest
            .fn()
            .mockResolvedValue([{ id: 'stuck' }]),
          findById: jest.fn().mockResolvedValue(stuck),
        } as any,
        { getAppSubscriptionStatus: jest.fn() } as any,
        {} as any,
        hostedBilling as any,
      );

      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(1);

      // First failure waits 2 minutes.
      jest.setSystemTime(new Date('2026-12-11T10:01:00Z'));
      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date('2026-12-11T10:02:00Z'));
      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(2);

      // Second failure waits 4 minutes.
      jest.setSystemTime(new Date('2026-12-11T10:05:00Z'));
      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(2);

      hostedBilling.refresh.mockResolvedValue('hosted');
      jest.setSystemTime(new Date('2026-12-11T10:06:00Z'));
      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(3);

      // A success clears the back-off, so the next minute reads again.
      jest.setSystemTime(new Date('2026-12-11T10:07:00Z'));
      await service.reconcileHosted();
      expect(hostedBilling.refresh).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });
});
