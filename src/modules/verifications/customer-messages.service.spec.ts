import { CustomerMessagesService } from './customer-messages.service';
import type { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import type { CustomerMessageMarkerService } from '../commerce-outcomes/customer-message-marker.service';

describe('CustomerMessagesService', () => {
  it('marks messages read, then lets the store marker follow', async () => {
    const order: string[] = [];
    const inquiries = {
      acknowledge: jest.fn(() => {
        order.push('acknowledge');
        return Promise.resolve();
      }),
    };
    const markers = {
      request: jest.fn(() => {
        order.push('marker');
        return Promise.resolve();
      }),
    };
    await new CustomerMessagesService(
      inquiries as unknown as CustomerInquiriesRepository,
      markers as unknown as CustomerMessageMarkerService,
    ).markRead('org-1', 'ver-1', ['m-1']);
    expect(inquiries.acknowledge).toHaveBeenCalledWith('org-1', 'ver-1', [
      'm-1',
    ]);
    expect(markers.request).toHaveBeenCalledWith('org-1', ['ver-1'], 'read');
    expect(order).toEqual(['acknowledge', 'marker']);
  });

  it('still marks messages read where no marker service is loaded', async () => {
    const acknowledge = jest.fn().mockResolvedValue(undefined);
    await new CustomerMessagesService({
      acknowledge,
    } as unknown as CustomerInquiriesRepository).markRead('org-1', 'ver-1', [
      'm-1',
    ]);
    expect(acknowledge).toHaveBeenCalled();
  });
});
