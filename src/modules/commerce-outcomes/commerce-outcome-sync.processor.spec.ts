import type { Job } from 'bullmq';
import { CommerceOutcomeSyncProcessor } from './commerce-outcome-sync.processor';
import type { CommerceOutcomeSyncsRepository } from '../../infrastructure/database/repositories/commerce-outcome-syncs.repository';
import type { CommerceOutcomeRegistryService } from './commerce-outcome-registry.service';
import type { CustomerMessageMarkerService } from './customer-message-marker.service';
import {
  COMMERCE_OUTCOME_SYNC_JOB,
  CUSTOMER_MESSAGE_MARKER_SWEEP_JOB,
  type CommerceOutcomeSyncJobPayload,
} from './commerce-outcome-sync.constants';

const sync = (action: string, state: string) => ({
  id: 'sync-1',
  orgId: 'org-1',
  integrationId: 'int-1',
  externalOrderId: '1001',
  correlationId: 'order-1',
  action,
  state,
  retryInBackground: true,
});

function setup(row: ReturnType<typeof sync>) {
  const syncs = {
    findByIdForOrg: jest.fn().mockResolvedValue(row),
    failPending: jest.fn().mockResolvedValue(undefined),
  };
  const registry = {
    dispatch: jest.fn().mockResolvedValue({ status: 'applied' }),
  };
  const markers = { sweep: jest.fn().mockResolvedValue({ found: 0 }) };
  const processor = new CommerceOutcomeSyncProcessor(
    syncs as unknown as CommerceOutcomeSyncsRepository,
    registry as unknown as CommerceOutcomeRegistryService,
    markers as unknown as CustomerMessageMarkerService,
  );
  const job = (name: string) =>
    ({
      id: 'job-1',
      name,
      data: { syncId: 'sync-1', orgId: 'org-1' },
    }) as Job<CommerceOutcomeSyncJobPayload>;
  return { processor, registry, markers, job };
}

describe('CommerceOutcomeSyncProcessor', () => {
  it('runs the marker sweep for the sweep job', async () => {
    const { processor, registry, markers, job } = setup(
      sync('customer_confirmation', 'pending'),
    );
    await processor.process(job(CUSTOMER_MESSAGE_MARKER_SWEEP_JOB));
    expect(markers.sweep).toHaveBeenCalled();
    expect(registry.dispatch).not.toHaveBeenCalled();
  });

  it('tries a settled marker row again: the try decides from Akeed state', async () => {
    const { processor, registry, job } = setup(
      sync('customer_message_reconciliation', 'succeeded'),
    );
    await processor.process(job(COMMERCE_OUTCOME_SYNC_JOB));
    expect(registry.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'customer_message_reconciliation' }),
    );
  });

  it('leaves an unsupported marker row alone', async () => {
    const { processor, registry, job } = setup(
      sync('customer_message_reconciliation', 'unsupported'),
    );
    await processor.process(job(COMMERCE_OUTCOME_SYNC_JOB));
    expect(registry.dispatch).not.toHaveBeenCalled();
  });

  it('still skips a settled outcome row', async () => {
    const { processor, registry, job } = setup(
      sync('customer_confirmation', 'succeeded'),
    );
    await processor.process(job(COMMERCE_OUTCOME_SYNC_JOB));
    expect(registry.dispatch).not.toHaveBeenCalled();
  });
});
