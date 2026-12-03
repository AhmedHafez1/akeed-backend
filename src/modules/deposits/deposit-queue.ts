import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { buildBackendLog } from '../../shared/logging/backend-log.util';

export const DEPOSIT_MAINTENANCE_QUEUE = 'deposit-maintenance';
export const DEPOSIT_DEADLINE_JOB = 'deposit_deadline';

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
}
