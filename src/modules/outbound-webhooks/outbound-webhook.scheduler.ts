import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  OUTBOUND_WEBHOOK_DELIVER_JOB,
  OUTBOUND_WEBHOOK_PURGE_EVERY_MS,
  OUTBOUND_WEBHOOK_PURGE_JOB,
  OUTBOUND_WEBHOOK_PURGE_SCHEDULER,
  OUTBOUND_WEBHOOK_QUEUE,
  OUTBOUND_WEBHOOK_SWEEP_EVERY_MS,
  OUTBOUND_WEBHOOK_SWEEP_SCHEDULER,
} from './outbound-webhooks.constants';

/** Neither is retried: the next one is due soon. */
const REPEATING_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 24 * 60 * 60, count: 200 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 1_000 },
};

/**
 * Owns the repeating sweep, which is what guarantees delivery and recovery
 * after a restart, and the daily purge.
 */
@Injectable()
export class OutboundWebhookScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(OutboundWebhookScheduler.name);

  constructor(
    @InjectQueue(OUTBOUND_WEBHOOK_QUEUE) private readonly queue: Queue,
  ) {}

  onApplicationBootstrap(): void {
    void this.ensure();
  }

  async ensure(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        OUTBOUND_WEBHOOK_SWEEP_SCHEDULER,
        { every: OUTBOUND_WEBHOOK_SWEEP_EVERY_MS },
        {
          name: OUTBOUND_WEBHOOK_DELIVER_JOB,
          data: {},
          opts: REPEATING_JOB_OPTIONS,
        },
      );
      await this.queue.upsertJobScheduler(
        OUTBOUND_WEBHOOK_PURGE_SCHEDULER,
        { every: OUTBOUND_WEBHOOK_PURGE_EVERY_MS },
        {
          name: OUTBOUND_WEBHOOK_PURGE_JOB,
          data: {},
          opts: REPEATING_JOB_OPTIONS,
        },
      );
      this.logger.log(
        buildBackendLog(OutboundWebhookScheduler.name, {
          action: 'outbound-webhook-scheduler-ensure',
          outcome: 'success',
        }),
      );
    } catch (error) {
      this.logger.error(
        buildBackendLog(OutboundWebhookScheduler.name, {
          action: 'outbound-webhook-scheduler-ensure',
          outcome: 'failure',
          errorCode: 'queue_unavailable',
          ...normalizeError(error),
        }),
      );
    }
  }
}
