import { Injectable, Optional } from '@nestjs/common';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import { CustomerMessageMarkerService } from '../commerce-outcomes/customer-message-marker.service';

@Injectable()
export class CustomerMessagesService {
  constructor(
    private readonly inquiries: CustomerInquiriesRepository,
    @Optional() private readonly markers?: CustomerMessageMarkerService,
  ) {}

  /** Marks displayed messages read, then lets the store marker follow the new count. */
  async markRead(
    orgId: string,
    verificationId: string,
    messageIds: string[],
  ): Promise<void> {
    await this.inquiries.acknowledge(orgId, verificationId, messageIds);
    await this.markers?.request(orgId, [verificationId], 'read');
  }
}
