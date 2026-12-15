import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  COMMERCE_OUTCOME_SYNC_QUEUE_NAME,
  CUSTOMER_MESSAGE_MARKER_SWEEP_EVERY_MS,
  CUSTOMER_MESSAGE_MARKER_SWEEP_JOB,
  CUSTOMER_MESSAGE_MARKER_SWEEP_SCHEDULER,
} from './commerce-outcome-sync.constants';

/**
 * Owns the repeating marker sweep. Its first runs after a release are the
 * backfill; later runs repair markers that drifted (expiry, redaction, a lost
 * job). It is not retried: the next run is due soon.
 */
@Injectable()
export class CustomerMessageMarkerScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(CustomerMessageMarkerScheduler.name);

  constructor(
    @InjectQueue(COMMERCE_OUTCOME_SYNC_QUEUE_NAME)
    private readonly queue: Queue,
  ) {}

  onApplicationBootstrap(): void {
    void this.ensure();
  }

  async ensure(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        CUSTOMER_MESSAGE_MARKER_SWEEP_SCHEDULER,
        { every: CUSTOMER_MESSAGE_MARKER_SWEEP_EVERY_MS },
        {
          name: CUSTOMER_MESSAGE_MARKER_SWEEP_JOB,
          data: {},
          opts: {
            attempts: 1,
            removeOnComplete: { age: 24 * 60 * 60, count: 200 },
            removeOnFail: { age: 7 * 24 * 60 * 60, count: 1_000 },
          },
        },
      );
      this.logger.log(
        buildBackendLog(CustomerMessageMarkerScheduler.name, {
          action: 'customer-message-marker-scheduler-ensure',
          outcome: 'success',
        }),
      );
    } catch (error) {
      this.logger.error(
        buildBackendLog(CustomerMessageMarkerScheduler.name, {
          action: 'customer-message-marker-scheduler-ensure',
          outcome: 'failure',
          errorCode: 'queue_unavailable',
          ...normalizeError(error),
        }),
      );
    }
  }
}
