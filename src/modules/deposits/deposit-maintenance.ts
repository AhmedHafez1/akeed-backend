import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { VerificationDepositsRepository } from '../../infrastructure/database/repositories/verification-deposits.repository';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { DepositRequestService } from './deposit-request.service';

export const DEPOSIT_MAINTENANCE_QUEUE = 'deposit-maintenance';
const SWEEP = 'send-stale-deposit-requests';
/** A request job runs within seconds; older pending records lost theirs. */
const STALE_PENDING_MS = 15 * 60 * 1000;

@Injectable()
export class DepositMaintenanceScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(DepositMaintenanceScheduler.name);

  constructor(
    @InjectQueue(DEPOSIT_MAINTENANCE_QUEUE) private readonly queue: Queue,
  ) {}

  onApplicationBootstrap(): void {
    void this.ensure();
  }

  async ensure(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SWEEP,
        { every: 5 * 60_000 },
        {
          name: SWEEP,
          data: {},
          opts: {
            attempts: 1,
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 100 },
          },
        },
      );
    } catch (error) {
      this.logger.error(
        buildBackendLog(DepositMaintenanceScheduler.name, {
          action: 'deposit-maintenance-schedule',
          outcome: 'failure',
          ...normalizeError(error),
        }),
      );
    }
  }
}

/**
 * Recovers deposit requests whose job was lost (a queue outage between the
 * Confirm and the job). The request is sent once at most: the claimed
 * service message stops a second send whoever runs it.
 */
@Processor(DEPOSIT_MAINTENANCE_QUEUE, { concurrency: 1 })
@Injectable()
export class DepositMaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger(DepositMaintenanceProcessor.name);

  constructor(
    private readonly deposits: VerificationDepositsRepository,
    private readonly requests: DepositRequestService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== SWEEP) return;
    const stale = await this.deposits.findStalePending(
      new Date(Date.now() - STALE_PENDING_MS).toISOString(),
    );
    for (const row of stale) {
      try {
        // The receiving number is not stored: the request goes from the
        // default sender and its outcome is recorded either way.
        await this.requests.send({
          verificationId: row.verificationId,
          orgId: row.orgId,
          confirmationCycle: row.confirmationCycle,
          repliedAt: row.customerConfirmedAt,
        });
      } catch (error) {
        this.logger.error(
          buildBackendLog(DepositMaintenanceProcessor.name, {
            action: 'deposit-request-recovery',
            outcome: 'failure',
            orgId: row.orgId,
            verificationId: row.verificationId,
            ...normalizeError(error),
          }),
        );
      }
    }
  }
}
