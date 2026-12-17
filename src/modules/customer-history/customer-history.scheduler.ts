import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  CUSTOMER_HISTORY_QUEUE,
  CUSTOMER_HISTORY_SYNC_EVERY_MS,
  CUSTOMER_HISTORY_SYNC_JOB,
  CUSTOMER_HISTORY_SYNC_SCHEDULER,
} from './customer-history.constants';

/** A sync is not retried: the next one is five minutes away. */
const SYNC_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 24 * 60 * 60, count: 200 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 1_000 },
};

/** Owns the repeating sync. */
@Injectable()
export class CustomerHistoryScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(CustomerHistoryScheduler.name);

  constructor(
    @InjectQueue(CUSTOMER_HISTORY_QUEUE) private readonly queue: Queue,
  ) {}

  onApplicationBootstrap(): void {
    void this.ensure();
  }

  async ensure(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        CUSTOMER_HISTORY_SYNC_SCHEDULER,
        { every: CUSTOMER_HISTORY_SYNC_EVERY_MS },
        { name: CUSTOMER_HISTORY_SYNC_JOB, data: {}, opts: SYNC_JOB_OPTIONS },
      );
      this.logger.log(
        buildBackendLog(CustomerHistoryScheduler.name, {
          action: 'customer-history-scheduler-ensure',
          outcome: 'success',
        }),
      );
    } catch (error) {
      this.logger.error(
        buildBackendLog(CustomerHistoryScheduler.name, {
          action: 'customer-history-scheduler-ensure',
          outcome: 'failure',
          errorCode: 'queue_unavailable',
          ...normalizeError(error),
        }),
      );
    }
  }
}
