import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Module } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';

export const DEPOSIT_MAINTENANCE_QUEUE = 'deposit-maintenance';
export const DEPOSIT_DEADLINE_JOB = 'deposit_deadline';
export const DEPOSIT_SYNC_JOB = 'deposit_sync';
export const DEPOSIT_REPLIES_JOB = 'deposit_replies';

/** Why a deposit sync job was queued; logged with its timings. */
export type DepositSyncTrigger =
  | 'decision'
  | 'order_changed'
  | 'follow_up'
  | 'sweep'
  | 'deadline';

export interface DepositSyncJobData {
  id: string;
  orgId: string;
  trigger?: DepositSyncTrigger;
  /** Follow-up passes chained after this one; the sweep takes over past the cap. */
  followUps?: number;
}

/**
 * Shopify sends a burst of order updates for each of Akeed's own writes; a
 * pass queued a few seconds later reads the order once they have settled.
 */
export const DEPOSIT_ECHO_SETTLE_MS = 3_000;
export const DEPOSIT_MAX_FOLLOW_UPS = 3;

@Injectable()
export class DepositDeadlineQueue {
  private readonly logger = new Logger(DepositDeadlineQueue.name);

  constructor(
    @InjectQueue(DEPOSIT_MAINTENANCE_QUEUE) private readonly queue: Queue,
  ) {}

  async schedule(orgId: string, depositId: string, dueAt: string) {
    const deadline = Date.parse(dueAt);
    try {
      await this.queue.add(
        DEPOSIT_DEADLINE_JOB,
        { orgId, id: depositId },
        {
          jobId: 'deposit-deadline-' + depositId + '-' + deadline,
          delay: Math.max(0, deadline - Date.now()),
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch {
      // The deadline stays in Postgres for the sweep to recover.
      this.logger.warn(
        buildBackendLog(DepositDeadlineQueue.name, {
          action: 'deposit-deadline-enqueue',
          outcome: 'failure',
          orgId,
          depositId,
        }),
      );
    }
  }

  /**
   * Queues a store sync for one deposit now instead of at the next sweep.
   * Repeated calls within the delay collapse into one job (debounce), and the
   * sync's own lease keeps two workers off one deposit. A failure is only
   * logged: the row stays pending in Postgres for the minute sweep.
   */
  async kickSync(
    orgId: string,
    depositId: string,
    trigger: DepositSyncTrigger,
    delayMs = 0,
    followUps = 0,
  ): Promise<void> {
    const data: DepositSyncJobData = {
      id: depositId,
      orgId,
      trigger,
      followUps,
    };
    try {
      await this.queue.add(DEPOSIT_SYNC_JOB, data, {
        delay: delayMs,
        deduplication: {
          id: 'deposit-kick-' + depositId,
          ttl: Math.max(delayMs, 1_000),
          extend: true,
          replace: true,
        },
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
    } catch (error) {
      this.logger.warn(
        buildBackendLog(DepositDeadlineQueue.name, {
          action: 'deposit-sync-enqueue',
          outcome: 'failure',
          orgId,
          depositId,
          trigger,
          ...normalizeError(error),
        }),
      );
    }
  }

  /**
   * Sends due deposit replies now. One job id for every caller: two reply
   * sweeps never run at once, so a reply cannot go out twice.
   */
  async kickReplies(): Promise<void> {
    try {
      await this.queue.add(
        DEPOSIT_REPLIES_JOB,
        {},
        {
          jobId: DEPOSIT_REPLIES_JOB,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (error) {
      this.logger.warn(
        buildBackendLog(DepositDeadlineQueue.name, {
          action: 'deposit-replies-enqueue',
          outcome: 'failure',
          ...normalizeError(error),
        }),
      );
    }
  }
}

/** The deposit queue alone, for callers outside the deposits module. */
@Module({
  imports: [BullModule.registerQueue({ name: DEPOSIT_MAINTENANCE_QUEUE })],
  providers: [DepositDeadlineQueue],
  exports: [DepositDeadlineQueue],
})
export class DepositQueueModule {}
