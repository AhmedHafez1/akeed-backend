import { DepositReplyService } from './deposit-reply.service';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { VerificationDepositsRepository } from '../../infrastructure/database/repositories/verification-deposits.repository';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { DepositReceiptsRepository } from '../../infrastructure/database/repositories/deposit-receipts.repository';
import { DepositWorkflowRepository } from '../../infrastructure/database/repositories/deposit-workflow.repository';
import { DepositReceiptService } from './deposit-receipt.service';
import { DepositWorkflowService } from './deposit-workflow.service';
import { DepositRequestService } from './deposit-request.service';

import {
  DEPOSIT_MAINTENANCE_QUEUE,
  DEPOSIT_DEADLINE_JOB,
  DEPOSIT_REPLIES_JOB,
  DEPOSIT_SYNC_JOB,
  type DepositSyncJobData,
} from './deposit-queue';
const SWEEP = 'send-stale-deposit-requests';
const SWEEP_WORK = 'sweep-deposit-work';
const FETCH_RECEIPT = 'deposit_receipt_fetch';
const SYNC_DEPOSIT = DEPOSIT_SYNC_JOB;
const CLEANUP_RECEIPTS = 'deposit_receipt_cleanup';
const SEND_REPLIES = DEPOSIT_REPLIES_JOB;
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
      await this.queue.upsertJobScheduler(
        SWEEP_WORK,
        // A deposit reply or receipt check waits at most a minute.
        { every: 60_000 },
        {
          name: SWEEP_WORK,
          data: {},
          opts: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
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
@Processor(DEPOSIT_MAINTENANCE_QUEUE, { concurrency: 4 })
@Injectable()
export class DepositMaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger(DepositMaintenanceProcessor.name);

  constructor(
    private readonly deposits: VerificationDepositsRepository,
    private readonly requests: DepositRequestService,
    @InjectQueue(DEPOSIT_MAINTENANCE_QUEUE) private readonly queue: Queue,
    private readonly receiptRows: DepositReceiptsRepository,
    private readonly receipts: DepositReceiptService,
    private readonly workflowRows: DepositWorkflowRepository,
    private readonly workflow: DepositWorkflowService,
    private readonly replies: DepositReplyService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === FETCH_RECEIPT) {
      await this.receipts.fetch((job.data as { id: string }).id);
      return;
    }
    if (job.name === SYNC_DEPOSIT || job.name === DEPOSIT_DEADLINE_JOB) {
      const data = job.data as DepositSyncJobData;
      await this.workflow.sync(data.orgId, data.id, {
        trigger:
          job.name === DEPOSIT_DEADLINE_JOB
            ? 'deadline'
            : (data.trigger ?? 'sweep'),
        followUps: data.followUps ?? 0,
        queueWaitMs: Math.max(
          0,
          (job.processedOn ?? Date.now()) -
            job.timestamp -
            (job.opts.delay ?? 0),
        ),
      });
      return;
    }
    if (job.name === CLEANUP_RECEIPTS) {
      await this.receipts.cleanup();
      return;
    }
    if (job.name === SEND_REPLIES) {
      await this.replies.sweep();
      return;
    }
    if (job.name === SWEEP_WORK) {
      await this.workflowRows.reconcileRequestDelivery();
      const [receipts, deposits] = await Promise.all([
        this.receiptRows.due(),
        this.workflowRows.dueWork(),
      ]);
      await this.queue.addBulk([
        ...[CLEANUP_RECEIPTS, SEND_REPLIES].map((name) => ({
          name,
          data: {},
          opts: {
            jobId: name,
            attempts: 1,
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
        ...receipts.map(({ id }) => ({
          name: FETCH_RECEIPT,
          data: { id },
          opts: {
            jobId: 'deposit-receipt-' + id,
            attempts: 1,
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
        ...deposits.map(({ id, org_id: orgId }) => ({
          name: SYNC_DEPOSIT,
          data: { id, orgId },
          opts: {
            jobId: 'deposit-sync-' + id,
            attempts: 1,
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
      ]);
      const counts = await this.workflowRows.deadlineHealth();
      if (counts.awaiting)
        this.logger[counts.stuck ? 'error' : 'log'](
          buildBackendLog(DepositMaintenanceProcessor.name, {
            action: 'deposit-deadlines',
            outcome: counts.stuck ? 'failure' : 'success',
            ...counts,
            ...(counts.stuck
              ? { errorCode: 'DEPOSIT_OVERDUE_UNRESOLVED' }
              : {}),
          }),
        );
      return;
    }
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
