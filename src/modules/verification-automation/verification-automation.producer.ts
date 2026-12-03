import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { SenderRecoveryWork } from '../../shared/ports/sender-recovery.port';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  VERIFICATION_AUTOMATION_QUEUE_NAME,
  VerificationAutomationJobPayload,
  VerificationAutomationJobType,
} from './verification-automation.constants';
import { DEFAULT_QUEUE_JOB_OPTIONS } from '../../shared/queue/job-options';
import type { MerchantReplySender } from '../../shared/messaging/merchant-reply-sender';

/** Job id suffixes of the reminder and the no-reply escalation. */
const REMINDER_JOB_SUFFIXES = ['follow-up-1', 'no-reply'] as const;

/** Job states of a job that has run and will not run again. */
const FINISHED_JOB_STATES = new Set<string>(['completed', 'failed']);

/** Job states in which a job has not started and can be removed. */
const CANCELLABLE_JOB_STATES = new Set<string>([
  'delayed',
  'waiting',
  'prioritized',
]);

interface ScheduleParams {
  verificationId: string;
  orgId: string;
  dueAt: Date;
  /** The confirmation cycle the job belongs to. */
  confirmationCycle?: number;
}

interface ReplyFollowUpParams {
  receivingSender?: MerchantReplySender;
  verificationId: string;
  orgId: string;
  /** The provider's time of the customer's message, ISO. */
  repliedAt: string;
  intent?: 'confirmed' | 'canceled';
}

/**
 * Producer for the verification-automation queue.
 *
 * All scheduling helpers compute `delay = max(0, dueAt - now)` and use
 * deterministic job IDs so duplicate scheduling is naturally idempotent
 * (BullMQ ignores `add` calls whose `jobId` already exists, unless the
 * existing job has finished and been removed).
 */
@Injectable()
export class VerificationAutomationProducer implements OnApplicationBootstrap {
  private readonly logger = new Logger(VerificationAutomationProducer.name);

  constructor(
    @InjectQueue(VERIFICATION_AUTOMATION_QUEUE_NAME)
    private readonly queue: Queue<VerificationAutomationJobPayload>,
  ) {}

  async enqueueChangeRequestEffects(params: {
    changeRequestId: string;
    orgId: string;
    dueAt?: Date;
  }): Promise<void> {
    const due = params.dueAt ?? new Date();
    await this.queue.add(
      VerificationAutomationJobType.CHANGE_REQUEST_EFFECTS,
      {
        changeRequestId: params.changeRequestId,
        orgId: params.orgId,
        verificationId: '',
        scheduledAt: due.toISOString(),
      },
      {
        ...DEFAULT_QUEUE_JOB_OPTIONS,
        jobId: `change-request-${params.changeRequestId}-effects${params.dueAt ? `-${due.getTime()}` : ''}`,
        delay: Math.max(0, due.getTime() - Date.now()),
      },
    );
  }

  /**
   * The Shipped message for a pending shipping notification. The job id is
   * fixed per verification, so enqueueing again while the job exists does
   * nothing.
   */
  async enqueueShippingSend(params: {
    verificationId: string;
    orgId: string;
    shippingNotificationId: string;
  }): Promise<void> {
    await this.queue.add(
      VerificationAutomationJobType.SHIPPING_SEND,
      {
        verificationId: params.verificationId,
        orgId: params.orgId,
        shippingNotificationId: params.shippingNotificationId,
        scheduledAt: new Date().toISOString(),
      },
      {
        ...DEFAULT_QUEUE_JOB_OPTIONS,
        jobId: `verification-${params.verificationId}-shipping-shipped`,
      },
    );
  }

  onApplicationBootstrap(): void {
    void this.queue
      .upsertJobScheduler(
        'change-request-acknowledgments',
        { every: 60_000 },
        {
          name: VerificationAutomationJobType.CHANGE_REQUEST_ACKNOWLEDGMENT_SWEEP,
          data: { verificationId: '', orgId: '', scheduledAt: '' },
          opts: DEFAULT_QUEUE_JOB_OPTIONS,
        },
      )
      .catch((error) =>
        this.logger.warn(
          buildBackendLog(VerificationAutomationProducer.name, {
            action: 'change-request-acknowledgment-scheduler',
            outcome: 'retry',
            ...normalizeError(error),
          }),
        ),
      );
    void this.queue
      .upsertJobScheduler(
        'verification-sender-recovery',
        { every: 60_000 },
        {
          name: VerificationAutomationJobType.SENDER_RECOVERY_SWEEP,
          data: { verificationId: '', orgId: '', scheduledAt: '' },
          opts: DEFAULT_QUEUE_JOB_OPTIONS,
        },
      )
      .catch((error) =>
        this.logger.warn(
          buildBackendLog(VerificationAutomationProducer.name, {
            action: 'sender-recovery-scheduler',
            outcome: 'retry',
            ...normalizeError(error),
          }),
        ),
      );
  }

  async enqueueSenderRecovery(work: SenderRecoveryWork): Promise<void> {
    const jobId = `sender-recovery-${work.dispatchId}-${work.version}`;
    const old = await this.queue.getJob(jobId);
    if (old && FINISHED_JOB_STATES.has(await old.getState()))
      await old.remove();
    await this.queue.add(
      work.action === 'retry'
        ? VerificationAutomationJobType.SENDER_RETRY
        : VerificationAutomationJobType.SENDER_FALLBACK,
      {
        verificationId: work.verificationId,
        orgId: work.orgId,
        dispatchId: work.dispatchId,
        scheduledAt: work.dueAt,
      },
      {
        ...DEFAULT_QUEUE_JOB_OPTIONS,
        jobId,
        delay: Math.max(0, new Date(work.dueAt).getTime() - Date.now()),
      },
    );
  }

  async prepareRecoverySchedule(params: {
    orgId: string;
    verificationId: string;
  }): Promise<void> {
    await this.cancelPendingReminders(params);
    const schedule = { ...params, dueAt: new Date() };
    await this.removeFinishedJob(schedule, 'follow-up-1');
    await this.removeFinishedJob(schedule, 'no-reply');
  }

  /**
   * A verification reopened after its delayed send already ran (a capacity
   * block that recovery resumes, a merchant retry) needs a new job, but the
   * finished one keeps its id for days and BullMQ would ignore the add. The
   * finished job is removed first; a job still waiting or running is kept, so
   * a repeated request stays a no-op.
   */
  async enqueueInitialSend(params: ScheduleParams): Promise<void> {
    await this.removeFinishedJob(params, 'initial');
    await this.enqueue(
      params,
      VerificationAutomationJobType.INITIAL_SEND,
      'initial',
    );
  }

  async enqueueFollowUp(params: ScheduleParams): Promise<void> {
    await this.enqueue(
      params,
      VerificationAutomationJobType.FOLLOW_UP,
      'follow-up-1',
    );
  }

  async enqueueNoReplyEscalation(params: ScheduleParams): Promise<void> {
    await this.enqueue(
      params,
      VerificationAutomationJobType.ESCALATE_NO_REPLY,
      'no-reply',
    );
  }

  /**
   * Whether the verification's reminder job may still run: `pending` while it
   * waits, is retried or is running; `will_not_run` when it finished or was
   * never scheduled (follow-ups on with no delay, or long since removed);
   * `lookup_failed` when the queue could not be read.
   */
  async readFollowUpJob(params: {
    verificationId: string;
    orgId: string;
  }): Promise<'pending' | 'will_not_run' | 'lookup_failed'> {
    const jobId = `verification-${params.verificationId}-follow-up-1`;
    try {
      const job = await this.queue.getJob(jobId);
      if (!job) return 'will_not_run';
      const state = await job.getState();
      return FINISHED_JOB_STATES.has(state) || state === 'unknown'
        ? 'will_not_run'
        : 'pending';
    } catch (error) {
      this.logger.warn(
        buildBackendLog('VerificationAutomationProducer', {
          action: 'read-follow-up-job',
          outcome: 'failure',
          orgId: params.orgId,
          verificationId: params.verificationId,
          jobId,
          ...normalizeError(error),
        }),
      );
      return 'lookup_failed';
    }
  }

  private async removeFinishedJob(
    params: { verificationId: string; orgId: string },
    suffix: string,
  ): Promise<void> {
    const jobId = `verification-${params.verificationId}-${suffix}`;
    try {
      const job = await this.queue.getJob(jobId);
      if (!job) return;
      const state = await job.getState();
      if (!FINISHED_JOB_STATES.has(state)) return;
      await job.remove();
      this.logger.log(
        buildBackendLog('VerificationAutomationProducer', {
          action: 'replace-finished-job',
          outcome: 'success',
          orgId: params.orgId,
          verificationId: params.verificationId,
          jobId,
          state,
        }),
      );
    } catch (error) {
      // The add still runs; if the old job is still there it is ignored and
      // the capacity recovery sweep finds the row again.
      this.logger.warn(
        buildBackendLog('VerificationAutomationProducer', {
          action: 'replace-finished-job',
          outcome: 'failure',
          orgId: params.orgId,
          verificationId: params.verificationId,
          jobId,
          ...normalizeError(error),
        }),
      );
    }
  }

  /**
   * Removes the reminder and the no-reply escalation of one verification while
   * they are still waiting to run, and returns how many were removed.
   *
   * Best effort: a job already running or finished is left alone, and a queue
   * error is logged and swallowed. The processor re-checks the verification's
   * status before acting, so a job that survives here still does nothing.
   */
  async cancelPendingReminders(params: {
    verificationId: string;
    orgId: string;
  }): Promise<number> {
    let removed = 0;
    for (const suffix of REMINDER_JOB_SUFFIXES) {
      const jobId = `verification-${params.verificationId}-${suffix}`;
      try {
        const job = await this.queue.getJob(jobId);
        if (!job) continue;
        const state = await job.getState();
        if (!CANCELLABLE_JOB_STATES.has(state)) continue;
        await job.remove();
        removed += 1;
      } catch (error) {
        this.logger.warn(
          buildBackendLog('VerificationAutomationProducer', {
            action: 'cancel-reminder',
            outcome: 'failure',
            orgId: params.orgId,
            verificationId: params.verificationId,
            jobId,
            ...normalizeError(error),
          }),
        );
      }
    }
    this.logger.log(
      buildBackendLog('VerificationAutomationProducer', {
        action: 'cancel-reminder',
        outcome: 'success',
        orgId: params.orgId,
        verificationId: params.verificationId,
        removed,
      }),
    );
    return removed;
  }

  /**
   * The acknowledgment and the nudge: due now, attempted
   * once. A deterministic job id per verification makes a replayed webhook a
   * no-op; the row claimed by the worker is what guarantees one message.
   */
  async enqueueAcknowledgment(params: ReplyFollowUpParams): Promise<void> {
    await this.enqueueReplyFollowUp(
      params,
      VerificationAutomationJobType.ACKNOWLEDGMENT,
      'acknowledgment',
    );
  }

  /** The thank-you after a tap on the Shipped message; one per order. */
  async enqueueShippingAcknowledgment(
    params: Omit<ReplyFollowUpParams, 'intent'>,
  ): Promise<void> {
    await this.enqueueReplyFollowUp(
      params,
      VerificationAutomationJobType.SHIPPING_ACKNOWLEDGMENT,
      'shipping-acknowledgment',
    );
  }

  /**
   * The deposit request after a customer's Confirm: due now, attempted once.
   * The job id names the confirmation cycle, so a replayed webhook or the
   * recovery sweep adds nothing while the job exists, and the claimed
   * service message keeps it to one message even after the job is gone.
   */
  async enqueueDepositRequest(params: {
    verificationId: string;
    orgId: string;
    confirmationCycle: number;
    repliedAt: string;
    receivingSender?: ReplyFollowUpParams['receivingSender'];
  }): Promise<void> {
    const jobId = `verification-${params.verificationId}-deposit-request-${params.confirmationCycle}`;
    const payload: VerificationAutomationJobPayload = {
      verificationId: params.verificationId,
      orgId: params.orgId,
      scheduledAt: new Date().toISOString(),
      confirmationCycle: params.confirmationCycle,
      reply: {
        repliedAt: params.repliedAt,
        intent: 'confirmed',
        ...(params.receivingSender
          ? { receivingSender: params.receivingSender }
          : {}),
      },
    };
    await this.queue.add(
      VerificationAutomationJobType.DEPOSIT_REQUEST,
      payload,
      { ...DEFAULT_QUEUE_JOB_OPTIONS, jobId, attempts: 1 },
    );
    this.logger.log(
      buildBackendLog('VerificationAutomationProducer', {
        action: 'enqueue',
        outcome: 'success',
        jobType: VerificationAutomationJobType.DEPOSIT_REQUEST,
        verificationId: params.verificationId,
        delayMs: 0,
        jobId,
      }),
    );
  }

  async enqueueUnresolvedReplyNudge(
    params: ReplyFollowUpParams,
  ): Promise<void> {
    await this.enqueueReplyFollowUp(
      params,
      VerificationAutomationJobType.UNRESOLVED_REPLY_NUDGE,
      'nudge',
    );
  }

  /**
   * The merchant's updated confirmation for an open change request. One job
   * per attempt and due time: asking again is a new attempt, and a job that
   * waits for quiet hours is a new job of the same attempt. Never retried by
   * the queue; a failure is recorded on the request for the merchant.
   */
  async enqueueReconfirmation(params: {
    verificationId: string;
    orgId: string;
    changeRequestId: string;
    attempt: number;
    dueAt?: Date;
  }): Promise<void> {
    const due = params.dueAt ?? new Date();
    const delay = Math.max(0, due.getTime() - Date.now());
    const jobId = `change-request-${params.changeRequestId}-reconfirm-${params.attempt}${params.dueAt ? `-${due.getTime()}` : ''}`;
    await this.queue.add(
      VerificationAutomationJobType.CHANGE_REQUEST_RECONFIRMATION,
      {
        verificationId: params.verificationId,
        orgId: params.orgId,
        scheduledAt: due.toISOString(),
        reconfirmation: {
          changeRequestId: params.changeRequestId,
          attempt: params.attempt,
        },
      },
      { ...DEFAULT_QUEUE_JOB_OPTIONS, jobId, delay, attempts: 1 },
    );
    this.logger.log(
      buildBackendLog('VerificationAutomationProducer', {
        action: 'enqueue',
        outcome: 'success',
        jobType: VerificationAutomationJobType.CHANGE_REQUEST_RECONFIRMATION,
        verificationId: params.verificationId,
        delayMs: delay,
        jobId,
      }),
    );
  }

  private async enqueueReplyFollowUp(
    params: ReplyFollowUpParams,
    jobType: VerificationAutomationJobType,
    suffix: string,
  ): Promise<void> {
    const jobId = `verification-${params.verificationId}-${suffix}`;
    const payload: VerificationAutomationJobPayload = {
      verificationId: params.verificationId,
      orgId: params.orgId,
      scheduledAt: new Date().toISOString(),
      reply: {
        repliedAt: params.repliedAt,
        ...(params.intent ? { intent: params.intent } : {}),
        ...(params.receivingSender
          ? { receivingSender: params.receivingSender }
          : {}),
      },
    };
    await this.queue.add(jobType, payload, {
      ...DEFAULT_QUEUE_JOB_OPTIONS,
      jobId,
      attempts: 1,
    });
    this.logger.log(
      buildBackendLog('VerificationAutomationProducer', {
        action: 'enqueue',
        outcome: 'success',
        jobType,
        verificationId: params.verificationId,
        delayMs: 0,
        jobId,
      }),
    );
  }

  private async enqueue(
    params: ScheduleParams,
    jobType: VerificationAutomationJobType,
    suffix: string,
  ): Promise<void> {
    const now = Date.now();
    const delay = Math.max(0, params.dueAt.getTime() - now);
    const jobId = `verification-${params.verificationId}-${suffix}`;

    const payload: VerificationAutomationJobPayload = {
      verificationId: params.verificationId,
      orgId: params.orgId,
      scheduledAt: params.dueAt.toISOString(),
      ...(params.confirmationCycle !== undefined
        ? { confirmationCycle: params.confirmationCycle }
        : {}),
    };

    await this.queue.add(jobType, payload, {
      jobId,
      delay,
      ...DEFAULT_QUEUE_JOB_OPTIONS,
    });

    this.logger.log(
      buildBackendLog('VerificationAutomationProducer', {
        action: 'enqueue',
        outcome: 'success',
        jobType,
        verificationId: params.verificationId,
        delayMs: delay,
        jobId,
      }),
    );
  }
}
