import { CommerceOutcomeRegistryService } from './commerce-outcome-registry.service';
import type { CommerceOutcomeSyncTracker } from './commerce-outcome-sync-tracker.service';
import type { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import type { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import type {
  CommerceOutcomeAdapter,
  CommerceOutcomeAdapterRequest,
  CommerceOutcomeDispatchCommand,
  CommerceOutcomeOperationResult,
} from '../../shared/commerce/commerce-outcome';

const command: CommerceOutcomeDispatchCommand = {
  orgId: 'org-1',
  integrationId: 'integration-1',
  externalOrderId: 'order-1',
  action: 'customer_message_reconciliation',
  correlationId: 'local-order-1',
  retryInBackground: true,
};

const order = {
  id: 'local-order-1',
  orgId: command.orgId,
  integrationId: command.integrationId,
  externalOrderId: command.externalOrderId,
  isTest: false,
  integration: {
    id: command.integrationId,
    orgId: command.orgId,
    platformType: 'shopify',
    platformStoreUrl: 'merchant.myshopify.com',
    accessToken: 'encrypted-token',
    isActive: true,
    metadata: {},
  },
};

const row = { id: 'sync-1', orgId: 'org-1', revision: 2, claimToken: 'c' };

function setup(unread: boolean[]) {
  const reads = [...unread];
  const orderHasUnread = jest.fn(() =>
    Promise.resolve(reads.length > 1 ? reads.shift()! : reads[0]),
  );
  const execute = jest.fn<
    Promise<CommerceOutcomeOperationResult>,
    [CommerceOutcomeAdapterRequest]
  >(() => Promise.resolve({ status: 'applied' }));
  const adapter: CommerceOutcomeAdapter = {
    platformType: 'shopify',
    requiresActiveConnection: true,
    tracksSynchronization: true,
    capabilities: new Set(['customer_message_reconciliation']),
    execute,
  };
  const tracker = {
    claimReconciliation: jest.fn().mockResolvedValue({ kind: 'claimed', row }),
    settle: jest.fn().mockResolvedValue(undefined),
    scheduleNow: jest.fn().mockResolvedValue(undefined),
  };
  const registry = new CommerceOutcomeRegistryService(
    {
      findForOutcomeDispatch: jest.fn().mockResolvedValue(order),
    } as unknown as OrdersRepository,
    [adapter],
    tracker as unknown as CommerceOutcomeSyncTracker,
    undefined,
    { orderHasUnread } as unknown as CustomerInquiriesRepository,
  );
  return { registry, execute, tracker, orderHasUnread };
}

describe('CommerceOutcomeRegistryService customer message marker', () => {
  it.each([true, false])(
    'writes the state read from Akeed (unread=%s) under the order lease',
    async (unread) => {
      const { registry, execute, tracker, orderHasUnread } = setup([unread]);
      await expect(registry.dispatch(command)).resolves.toMatchObject({
        status: 'applied',
      });
      expect(orderHasUnread).toHaveBeenCalledWith('org-1', 'local-order-1');
      expect(tracker.claimReconciliation).toHaveBeenCalledWith(
        command,
        'local-order-1',
        unread ? 'unread' : 'read',
      );
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ customerMessageState: { unread } }),
      );
      expect(tracker.settle).toHaveBeenCalledWith(
        row,
        { ...command, retryInBackground: true },
        { status: 'applied' },
      );
    },
  );

  it('tries again at once when a message arrives during the write', async () => {
    // Read before the claim, before the write, then after it.
    const { registry, tracker } = setup([false, false, true]);
    await expect(registry.dispatch(command)).resolves.toMatchObject({
      status: 'retryable_failure',
      errorCode: 'sync_revision_changed',
      retryAfterMs: 0,
    });
    expect(tracker.settle).toHaveBeenCalledWith(
      row,
      expect.anything(),
      expect.objectContaining({ errorCode: 'sync_revision_changed' }),
    );
  });

  it('does not write when the state changed between claim and write', async () => {
    const { registry, execute } = setup([true, false]);
    await expect(registry.dispatch(command)).resolves.toMatchObject({
      errorCode: 'sync_revision_changed',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('leaves the store alone when the row already settled this state', async () => {
    const { registry, execute, tracker } = setup([true]);
    tracker.claimReconciliation.mockResolvedValue({ kind: 'settled' });
    await expect(registry.dispatch(command)).resolves.toMatchObject({
      status: 'applied',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('queues a follow-up when another worker holds the marker', async () => {
    const { registry, execute, tracker } = setup([true]);
    tracker.claimReconciliation.mockResolvedValue({ kind: 'busy', row });
    await expect(registry.dispatch(command)).resolves.toMatchObject({
      status: 'retryable_failure',
      errorCode: 'sync_in_progress',
    });
    expect(execute).not.toHaveBeenCalled();
    expect(tracker.scheduleNow).toHaveBeenCalledWith(row, 3_000);
  });

  it('turns an adapter exception into a scheduled retry', async () => {
    const { registry, execute, tracker } = setup([true]);
    execute.mockRejectedValue(new Error('socket hang up'));
    await expect(registry.dispatch(command)).resolves.toMatchObject({
      status: 'retryable_failure',
      errorCode: 'source_unavailable',
    });
    expect(tracker.settle).toHaveBeenCalled();
  });

  it('lists only platforms whose adapter supports the marker', () => {
    const { registry } = setup([true]);
    expect(
      registry.platformsSupporting('customer_message_reconciliation'),
    ).toEqual(['shopify']);
    expect(registry.platformsSupporting('customer_confirmation')).toEqual([]);
  });
});
