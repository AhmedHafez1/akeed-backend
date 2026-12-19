import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  CUSTOMER_HISTORY_QUEUE,
  CUSTOMER_PHONE_EXCLUSIONS_EVERY_MS,
  CUSTOMER_PHONE_EXCLUSIONS_JOB,
  CUSTOMER_PHONE_EXCLUSIONS_SCHEDULER,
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

/**
 * A failed exclusions refresh retries a few times; the next is a day away.
 * Its job data is empty and its error never carries a phone.
 */
const EXCLUSIONS_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 7 * 24 * 60 * 60, count: 30 },
  removeOnFail: { age: 30 * 24 * 60 * 60, count: 100 },
};

/** Owns the repeating sync and the daily exclusions refresh. */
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
      await this.queue.upsertJobScheduler(
        CUSTOMER_PHONE_EXCLUSIONS_SCHEDULER,
        { every: CUSTOMER_PHONE_EXCLUSIONS_EVERY_MS },
        {
          name: CUSTOMER_PHONE_EXCLUSIONS_JOB,
          data: {},
          opts: EXCLUSIONS_JOB_OPTIONS,
        },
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
