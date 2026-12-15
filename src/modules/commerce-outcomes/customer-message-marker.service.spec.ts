import { CustomerMessageMarkerService } from './customer-message-marker.service';
import type { CommerceOutcomeRegistryService } from './commerce-outcome-registry.service';
import type { CommerceOutcomeSyncTracker } from './commerce-outcome-sync-tracker.service';
import type {
  CustomerInquiriesRepository,
  CustomerMessageMarkerTarget,
} from '../../infrastructure/database/repositories/customer-inquiries.repository';

const target = (
  overrides: Partial<CustomerMessageMarkerTarget> = {},
): CustomerMessageMarkerTarget => ({
  orgId: 'org-1',
  orderId: 'order-1',
  integrationId: 'int-1',
  externalOrderId: '1001',
  platformType: 'shopify',
  integrationActive: true,
  ...overrides,
});

function setup(targets: CustomerMessageMarkerTarget[] = [target()]) {
  const inquiries = {
    markerTargets: jest.fn().mockResolvedValue(targets),
    markerDrift: jest.fn().mockResolvedValue(targets),
    inquiryVerifications: jest.fn().mockResolvedValue([
      { orgId: 'org-1', verificationId: 'ver-1' },
      { orgId: 'org-2', verificationId: 'ver-2' },
    ]),
  };
  const registry = {
    supports: jest.fn((platform: string) => platform === 'shopify'),
    platformsSupporting: jest.fn().mockReturnValue(['shopify']),
  };
  const tracker = { request: jest.fn().mockResolvedValue(true) };
  const service = new CustomerMessageMarkerService(
    inquiries as unknown as CustomerInquiriesRepository,
    registry as unknown as CommerceOutcomeRegistryService,
    tracker as unknown as CommerceOutcomeSyncTracker,
  );
  return { service, inquiries, tracker };
}

describe('CustomerMessageMarkerService', () => {
  it('queues one marker per order, keyed by the order', async () => {
    const { service, inquiries, tracker } = setup();
    await service.request('org-1', ['ver-1', 'ver-1'], 'read');
    expect(inquiries.markerTargets).toHaveBeenCalledWith('org-1', ['ver-1']);
    expect(tracker.request).toHaveBeenCalledWith(
      {
        orgId: 'org-1',
        integrationId: 'int-1',
        externalOrderId: '1001',
        action: 'customer_message_reconciliation',
        correlationId: 'order-1',
        retryInBackground: true,
      },
      'order-1',
    );
  });

  it('skips stores that cannot carry the marker and inactive connections', async () => {
    const { service, tracker } = setup([
      target({ platformType: 'woocommerce' }),
      target({ integrationActive: false }),
    ]);
    await service.request('org-1', ['ver-1'], 'inbound');
    expect(tracker.request).not.toHaveBeenCalled();
  });

  it('never throws to the caller', async () => {
    const { service, inquiries } = setup();
    inquiries.markerTargets.mockRejectedValue(new Error('db down'));
    await expect(
      service.request('org-1', ['ver-1'], 'read'),
    ).resolves.toBeUndefined();
  });

  it('groups stored inbound messages by store', async () => {
    const { service, inquiries } = setup();
    await service.requestForMessages(['wamid.1', 'wamid.2', 'wamid.1']);
    expect(inquiries.inquiryVerifications).toHaveBeenCalledWith([
      'wamid.1',
      'wamid.2',
    ]);
    expect(inquiries.markerTargets).toHaveBeenCalledWith('org-1', ['ver-1']);
    expect(inquiries.markerTargets).toHaveBeenCalledWith('org-2', ['ver-2']);
  });

  it('does nothing for messages that are not stored inquiries', async () => {
    const { service, inquiries } = setup();
    await service.requestForMessages([]);
    expect(inquiries.inquiryVerifications).not.toHaveBeenCalled();
  });

  it('sweeps drifted orders of supporting platforms', async () => {
    const { service, inquiries, tracker } = setup([
      target(),
      target({ orderId: 'order-2' }),
    ]);
    await expect(service.sweep()).resolves.toEqual({ found: 2, queued: 2 });
    expect(inquiries.markerDrift).toHaveBeenCalledWith(['shopify'], 200);
    expect(tracker.request).toHaveBeenCalledTimes(2);
  });
});
