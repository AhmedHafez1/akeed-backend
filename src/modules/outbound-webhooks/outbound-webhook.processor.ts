import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import {
  OUTBOUND_WEBHOOK_PURGE_JOB,
  OUTBOUND_WEBHOOK_QUEUE,
} from './outbound-webhooks.constants';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';

/**
 * Runs delivery and purge jobs. A delivery job carries nothing: it claims
 * what is due in the database, so jobs may be lost, repeated or run at once
 * on several instances without sending an event twice in parallel.
 */
@Processor(OUTBOUND_WEBHOOK_QUEUE, { concurrency: 2 })
export class OutboundWebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(OutboundWebhookProcessor.name);

  constructor(private readonly delivery: OutboundWebhookDeliveryService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === OUTBOUND_WEBHOOK_PURGE_JOB) {
      const deleted = await this.delivery.purge();
      this.logger.log(
        buildBackendLog(OutboundWebhookProcessor.name, {
          action: 'outbound-webhook-purge',
          outcome: 'success',
          deleted,
        }),
      );
      return;
    }
    await this.delivery.deliverDue();
  }
}
