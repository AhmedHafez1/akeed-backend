import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  OUTBOUND_WEBHOOK_DELIVER_JOB,
  OUTBOUND_WEBHOOK_QUEUE,
} from './outbound-webhooks.constants';

@Injectable()
export class OutboundWebhookProducer {
  private readonly logger = new Logger(OutboundWebhookProducer.name);

  constructor(
    @InjectQueue(OUTBOUND_WEBHOOK_QUEUE) private readonly queue: Queue,
  ) {}

  /**
   * Asks for a delivery run now. Never throws: the repeating sweep delivers
   * the event anyway, so a queue outage only delays it. A run that finds
   * nothing due is one indexed query, so kicks are not deduplicated: a kick
   * folded into a run that already claimed would leave the new row waiting.
   */
  async kickDue(): Promise<void> {
    try {
      await this.queue.add(
        OUTBOUND_WEBHOOK_DELIVER_JOB,
        {},
        {
          attempts: 1,
          removeOnComplete: { age: 60 * 60, count: 200 },
          removeOnFail: { age: 24 * 60 * 60, count: 200 },
        },
      );
    } catch (error) {
      this.logger.warn(
        buildBackendLog(OutboundWebhookProducer.name, {
          action: 'outbound-webhook-kick',
          outcome: 'failure',
          errorCode: 'queue_unavailable',
          ...normalizeError(error),
        }),
      );
    }
  }
}
