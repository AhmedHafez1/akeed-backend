import { ChangeRequestReconfirmationService } from '../verification-core/change-request-reconfirmation.service';
import { isPlanFeatureAvailable } from '../../shared/billing/plan-features.policy';
import { isExplicitInitialSend } from '../../shared/verification/explicit-initial-send';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import {
  VERIFICATION_AUTOMATION_QUEUE_NAME,
  VerificationAutomationJobPayload,
  VerificationAutomationJobType,
} from './verification-automation.constants';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import { VerificationSendService } from '../verification-core/verification-send.service';
import { VerificationHubService } from '../verification-core/verification-hub.service';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { integrations } from '../../infrastructure/database/schema';
import {
  adjustForQuietHours,
  isInsideQuietHours,
} from '../../shared/utils/quiet-hours.util';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import { AUTOMATION_FINAL_STATUSES } from '../../shared/verification/verification-lifecycle';
import { NO_WHATSAPP_SEND_REASON } from '../../shared/verification/delivery-failure.policy';
import { CustomerReplyFollowUpService } from '../verification-replies/customer-reply-follow-up.service';
import { DepositRequestService } from '../deposits/deposit-request.service';
import { AutoCancellationService } from '../auto-cancellation/auto-cancellation.service';
import { VerificationAutomationProducer } from './verification-automation.producer';
import { VerificationChangeRequestsRepository } from '../../infrastructure/database/repositories/verification-change-requests.repository';
import { ChangeRequestAcknowledgmentService } from '../change-requests/change-request-acknowledgment.service';
import { ChangeRequestEffectsService } from '../change-requests/change-request-effects.service';
import { CustomerOrderEditorService } from '../change-requests/customer-order-editor.service';
import { ORDER_EDIT_AWAITING_REPLY } from '../change-requests/customer-order-edit-access';
import {
  CHANGE_REQUEST_OPEN_REASON,
  LEGACY_CONFIRMATION_CYCLE,
} from '../../shared/verification/change-request.policy';

import { ConfigService } from '@nestjs/config';
import type { ServiceMessageKind } from '../../shared/messaging/message-texts.types';
import { ShippingNotificationsRepository } from '../../infrastructure/database/repositories/shipping-notifications.repository';
import { readShippingNotificationsConfig } from '../../shared/config/shipping-notifications.config';
import { evaluateShippingEligibility } from '../shipping-notifications/shipping-eligibility.policy';
import {
  shippingFailureForOutcome,
  type ShippingSendResult,
} from '../../shared/shipping/shipping-send-outcome';

const TERMINAL_OR_FINAL_STATUSES = AUTOMATION_FINAL_STATUSES;

/** The service message each reply follow-up job sends. */
const REPLY_FOLLOW_UP_KINDS: Partial<
  Record<VerificationAutomationJobType, ServiceMessageKind>
> = {
  [VerificationAutomationJobType.ACKNOWLEDGMENT]: 'acknowledgment',
  [VerificationAutomationJobType.SHIPPING_ACKNOWLEDGMENT]:
    'shipping_acknowledgment',
  [VerificationAutomationJobType.UNRESOLVED_REPLY_NUDGE]: 'nudge',
};

@Processor(VERIFICATION_AUTOMATION_QUEUE_NAME, { concurrency: 5 })
@Injectable()
export class VerificationAutomationProcessor extends WorkerHost {
  private readonly logger = new Logger(VerificationAutomationProcessor.name);

  constructor(
    private readonly verificationsRepo: VerificationsRepository,
    private readonly ordersRepo: OrdersRepository,
    private readonly verificationSendService: VerificationSendService,
    private readonly verificationHub: VerificationHubService,
    private readonly commerceOutcomes: CommerceOutcomeRegistryService,
    private readonly billingEntitlements: BillingEntitlementService,
    private readonly automationProducer: VerificationAutomationProducer,
    @Optional()
    private readonly replyFollowUps?: CustomerReplyFollowUpService,
    @Optional()
    private readonly autoCancellation?: AutoCancellationService,
    @Optional()
    private readonly changeRequests?: VerificationChangeRequestsRepository,
    @Optional()
    private readonly changeAcknowledgments?: ChangeRequestAcknowledgmentService,
    @Optional()
    private readonly reconfirmations?: ChangeRequestReconfirmationService,
    @Optional() private readonly changeEffects?: ChangeRequestEffectsService,
    @Optional()
    private readonly shippingNotifications?: ShippingNotificationsRepository,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly depositRequests?: DepositRequestService,
    @Optional() private readonly orderEditor?: CustomerOrderEditorService,
  ) {
    super();
  }

  async process(
    job: Job<VerificationAutomationJobPayload>,
    token?: string,
  ): Promise<void> {
    const { data, name } = job;
    this.logger.log(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action: 'verification-automation-job-process',
        outcome: 'success',
        jobId: String(job.id),
        jobType: name,
        verificationId: data.verificationId,
        orgId: data.orgId,
      }),
    );

    if (
      ((name as VerificationAutomationJobType) ===
        VerificationAutomationJobType.FOLLOW_UP ||
        (name as VerificationAutomationJobType) ===
          VerificationAutomationJobType.ESCALATE_NO_REPLY) &&
      (await this.verificationSendService.hasSenderRecovery?.(
        data.verificationId,
        data.orgId,
      ))
    )
      return;
    switch (name as VerificationAutomationJobType) {
      case VerificationAutomationJobType.CHANGE_REQUEST_ACKNOWLEDGMENT_SWEEP:
        // One cheap check instead of a claim per effect kind when idle.
        if (this.changeEffects && !(await this.changeEffects.hasDueWork()))
          return;
        // Notification recovery is independent even if customer messaging is unavailable.
        await this.orderEditor?.recover();
        await this.changeEffects?.drain();
        await this.changeAcknowledgments?.drain();
        return;
      case VerificationAutomationJobType.CHANGE_REQUEST_EFFECTS:
        if (data.changeRequestId)
          await this.changeEffects?.drain(data.changeRequestId, data.orgId);
        return;
      case VerificationAutomationJobType.SENDER_RECOVERY_SWEEP:
        await this.verificationSendService.sweepSenderRecovery();
        return;
      case VerificationAutomationJobType.CHANGE_REQUEST_RECONFIRMATION:
        if (data.reconfirmation)
          await this.reconfirmations?.run({
            verificationId: data.verificationId,
            orgId: data.orgId,
            changeRequestId: data.reconfirmation.changeRequestId,
            attempt: data.reconfirmation.attempt,
          });
        return;
      case VerificationAutomationJobType.SENDER_RETRY:
      case VerificationAutomationJobType.SENDER_FALLBACK: {
        if (!data.dispatchId) return;
        const outcome = await this.verificationSendService.resumeSenderRecovery(
          data.orgId,
          data.dispatchId,
        );
        if (outcome.recoveryKind === 'shipping_shipped') {
          // A shipping retry or fallback never schedules confirmation work.
          await this.recordShippingOutcome(data, outcome);
          if (outcome.status === 'sent')
            await this.verificationSendService.acknowledgeRecoveryAutomation(
              data.orgId,
              data.dispatchId,
            );
          return;
        }
        await this.reconfirmations?.afterSenderRecovery(
          data.orgId,
          data.verificationId,
          outcome,
        );
        if (outcome.status === 'sent') {
          const ctx = await this.loadContext(data.verificationId, data.orgId);
          if (ctx && !this.isStatusTerminal(ctx.verification.status)) {
            await this.automationProducer.prepareRecoverySchedule(data);
            await this.verificationHub.scheduleFollowUpAndEscalation({
              verificationId: data.verificationId,
              orgId: data.orgId,
              integration: ctx.integration,
              baselineSentAt: outcome.sentAt
                ? new Date(outcome.sentAt)
                : new Date(),
              reminderAlreadySent: outcome.recoveryKind === 'follow_up',
            });
            await this.verificationSendService.acknowledgeRecoveryAutomation(
              data.orgId,
              data.dispatchId,
            );
          }
        }
        return;
      }
      case VerificationAutomationJobType.INITIAL_SEND:
        await this.handleInitialSend(job, token);
        return;
      case VerificationAutomationJobType.FOLLOW_UP:
        await this.handleFollowUp(job, token);
        return;
      case VerificationAutomationJobType.ESCALATE_NO_REPLY:
        await this.handleEscalateNoReply(job, token);
        return;
      case VerificationAutomationJobType.ACKNOWLEDGMENT:
      case VerificationAutomationJobType.SHIPPING_ACKNOWLEDGMENT:
      case VerificationAutomationJobType.UNRESOLVED_REPLY_NUDGE:
        await this.handleReplyFollowUp(job);
        return;
      case VerificationAutomationJobType.SHIPPING_SEND:
        await this.handleShippingSend(job, token);
        return;
      case VerificationAutomationJobType.DEPOSIT_REQUEST:
        await this.handleDepositRequest(job);
        return;
      default:
        this.logger.warn(
          buildBackendLog(VerificationAutomationProcessor.name, {
            action: 'verification-automation-job-process',
            outcome: 'skipped',
            jobId: String(job.id),
            jobType: name,
            verificationId: data.verificationId,
            orgId: data.orgId,
            reason: 'unhandled_job_type',
          }),
        );
        return;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // INITIAL SEND
  // ───────────────────────────────────────────────────────────────────────

  private async handleInitialSend(
    job: Job<VerificationAutomationJobPayload>,
    token?: string,
  ): Promise<void> {
    const ctx = await this.loadContext(job.data.verificationId, job.data.orgId);
    if (!ctx) return;

    if (
      !ctx.integration.isAutoVerifyEnabled &&
      !isExplicitInitialSend(ctx.verification.metadata)
    ) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-initial-send',
          outcome: 'skipped',
          verificationId: ctx.verification.id,
          orgId: ctx.verification.orgId,
          reason: 'auto_verify_disabled',
        }),
      );
      await this.verificationsRepo.mergeMetadata(ctx.verification.id, {
        initial_send_skipped: 'auto_verify_disabled',
      });
      return;
    }

    if (ctx.verification.status !== 'pending') {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-initial-send',
          outcome: 'skipped',
          verificationId: ctx.verification.id,
          orgId: ctx.verification.orgId,
          status: ctx.verification.status,
          reason: 'status_not_pending',
        }),
      );
      return;
    }

    if (await this.skipUnavailableIntegration(ctx, 'initial')) return;

    // The row keeps the new send time, so the dashboard still says
    // "Scheduled" instead of dropping to "Pending" once the old time passes.
    const delayed = await this.delayIfQuietHours(
      job,
      ctx.integration,
      token,
      (dueAt) =>
        this.verificationsRepo.updateByIdForOrg(
          ctx.verification.id,
          ctx.verification.orgId,
          { nextRetryAt: dueAt.toISOString() },
        ),
    );
    if (delayed) return;

    const outcome = await this.verificationSendService.sendInitial(
      ctx.verification.id,
    );

    if (outcome.status === 'sent') {
      await this.verificationHub.scheduleFollowUpAndEscalation({
        verificationId: ctx.verification.id,
        orgId: ctx.verification.orgId,
        integration: ctx.integration,
        baselineSentAt: outcome.sentAt ? new Date(outcome.sentAt) : new Date(),
      });
      return;
    }
    if (outcome.status === 'sent_untracked') return;

    await this.verificationHub.applyInitialSendFailure(
      ctx.verification.id,
      ctx.verification.orgId,
      outcome,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // FOLLOW-UP
  // ───────────────────────────────────────────────────────────────────────

  private async handleFollowUp(
    job: Job<VerificationAutomationJobPayload>,
    token?: string,
  ): Promise<void> {
    const ctx = await this.loadContext(job.data.verificationId, job.data.orgId);
    if (!ctx) return;

    const { verification, integration } = ctx;

    if (!integration.followUpEnabled) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          reason: 'follow_up_disabled',
        }),
      );
      return;
    }

    // A store that moved to a plan without the reminder stops sending it,
    // including reminders scheduled before the move.
    if (!isPlanFeatureAvailable(integration, 'reminder')) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          reason: 'plan_locked',
        }),
      );
      return;
    }

    if (this.isStatusTerminal(verification.status)) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          status: verification.status,
          reason: 'status_terminal',
        }),
      );
      return;
    }

    if (verification.merchantCanceledAt) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          reason: 'merchant_canceled',
        }),
      );
      return;
    }

    if (
      await this.isHeldByChangeRequest(
        job,
        verification,
        'verification-automation-follow-up',
      )
    )
      return;

    if ((verification.followUpAttempts ?? 0) > 0) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          followUpAttempts: verification.followUpAttempts ?? 0,
          reason: 'already_attempted',
        }),
      );
      return;
    }

    if (await this.skipUnavailableIntegration(ctx, 'follow_up')) return;

    const delayed = await this.delayIfQuietHours(
      job,
      integration,
      token,
      (dueAt) =>
        this.verificationHub.recordFollowUpDueAt(
          verification.id,
          verification.orgId,
          dueAt,
        ),
    );
    if (delayed) return;

    const outcome = await this.verificationSendService.sendFollowUp(
      verification.id,
    );

    if (outcome.status === 'sent') {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-follow-up',
          outcome: 'success',
          verificationId: verification.id,
          orgId: verification.orgId,
          wamid: outcome.waMessageId,
        }),
      );
    } else if (outcome.status === 'plan_limit_reached') {
      await this.verificationsRepo.mergeMetadata(verification.id, {
        follow_up_skipped: 'plan_limit_reached',
        follow_up_skipped_at: new Date().toISOString(),
      });
    } else if (outcome.status === 'failed') {
      await this.verificationsRepo.mergeMetadata(verification.id, {
        follow_up_failed: outcome.reason ?? 'unknown',
        follow_up_failed_at: new Date().toISOString(),
      });
      // The reminder found the number cannot receive WhatsApp. The send path
      // moved the row to `no_whatsapp` unless an earlier message was
      // delivered; markNoWhatsApp re-reads the row and acts only then.
      if (outcome.reason === NO_WHATSAPP_SEND_REASON) {
        await this.verificationHub.markNoWhatsApp(
          verification.id,
          'send_rejection',
        );
      }
    } else if (outcome.status === 'skipped') {
      await this.verificationsRepo.mergeMetadata(verification.id, {
        follow_up_skipped: outcome.reason ?? 'unknown',
        follow_up_skipped_at: new Date().toISOString(),
      });
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // NO-REPLY ESCALATION
  // ───────────────────────────────────────────────────────────────────────

  private async handleEscalateNoReply(
    job: Job<VerificationAutomationJobPayload>,
    token?: string,
  ): Promise<void> {
    const ctx = await this.loadContext(job.data.verificationId, job.data.orgId);
    if (!ctx) return;

    const { verification, order, integration } = ctx;

    if (this.isStatusTerminal(verification.status)) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-no-reply-escalate',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          status: verification.status,
          reason: 'status_terminal',
        }),
      );
      return;
    }

    if (verification.merchantCanceledAt) {
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-no-reply-escalate',
          outcome: 'skipped',
          verificationId: verification.id,
          orgId: verification.orgId,
          reason: 'merchant_canceled',
        }),
      );
      return;
    }

    if (
      await this.isHeldByChangeRequest(
        job,
        verification,
        'verification-automation-no-reply-escalate',
      )
    )
      return;

    if (await this.skipUnavailableIntegration(ctx, 'escalation')) return;

    if (await this.delayIfQuietHours(job, integration, token)) return;

    // A reminder that may still go out keeps the escalation behind it.
    if (await this.isReminderStillDue(verification, integration)) {
      const reschedule = new Date(Date.now() + 60_000);
      this.logger.log(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-no-reply-escalate',
          outcome: 'retry',
          verificationId: verification.id,
          orgId: verification.orgId,
          reason: 'follow_up_pending',
          rescheduleAt: reschedule.toISOString(),
        }),
      );
      if (!token) {
        this.logger.warn(
          buildBackendLog(VerificationAutomationProcessor.name, {
            action: 'verification-automation-no-reply-escalate',
            outcome: 'failure',
            verificationId: verification.id,
            orgId: verification.orgId,
            reason: 'missing_bullmq_token',
          }),
        );
        throw new Error('cannot_delay_without_token');
      }
      await job.moveToDelayed(reschedule.getTime(), token);
      throw new DelayedError();
    }

    const escalated = await this.verificationsRepo.updateStatus(
      verification.id,
      'no_reply',
      undefined,
      undefined,
    );
    if (escalated.length === 0) {
      const current = await this.verificationsRepo.findById(verification.id);
      if (
        current &&
        !current.merchantCanceledAt &&
        current.confirmationCycle === verification.confirmationCycle &&
        ORDER_EDIT_AWAITING_REPLY.some((status) => current.status === status) &&
        !(await this.isHeldByChangeRequest(
          job,
          current,
          'verification-automation-no-reply-escalate',
        ))
      ) {
        if (!token) throw new Error('cannot_delay_without_token');
        await job.moveToDelayed(Date.now() + 60_000, token);
        throw new DelayedError();
      }
      return;
    }

    try {
      await this.commerceOutcomes.dispatch({
        orgId: verification.orgId,
        integrationId: integration.id,
        externalOrderId: order.externalOrderId,
        action: 'automatic_no_reply_tagging',
        correlationId: verification.id,
      });
    } catch (error) {
      this.logger.error(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-outcome-dispatch',
          outcome: 'failure',
          orgId: verification.orgId,
          verificationId: verification.id,
          ...normalizeError(error),
        }),
      );
    }

    // Only the write that made the order `no_reply` decides its automatic
    // cancellation; a retried or late job finds no row to change.
    if (this.autoCancellation) {
      await this.autoCancellation.scheduleAfterNoReply(verification.id);
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // ACKNOWLEDGMENT AND NUDGE
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Best effort and never retried: nothing here throws back to BullMQ, and
   * quiet hours do not apply because the message answers the customer.
   */
  private async handleReplyFollowUp(
    job: Job<VerificationAutomationJobPayload>,
  ): Promise<void> {
    const { data } = job;
    if (!this.replyFollowUps || !data.reply) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-reply-follow-up',
          outcome: 'skipped',
          jobId: String(job.id),
          verificationId: data.verificationId,
          reason: this.replyFollowUps ? 'missing_reply' : 'not_configured',
        }),
      );
      return;
    }
    try {
      await this.replyFollowUps.handle({
        kind:
          REPLY_FOLLOW_UP_KINDS[job.name as VerificationAutomationJobType] ??
          'nudge',
        verificationId: data.verificationId,
        orgId: data.orgId,
        repliedAt: data.reply.repliedAt,
        intent: data.reply.intent,
        ...(data.reply.receivingSender
          ? { receivingSender: data.reply.receivingSender }
          : {}),
      });
    } catch (error) {
      this.logger.error(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-reply-follow-up',
          outcome: 'failure',
          jobId: String(job.id),
          verificationId: data.verificationId,
          ...normalizeError(error),
        }),
      );
    }
  }

  /** One attempt; the deposit record shows the merchant what became of it. */
  private async handleDepositRequest(
    job: Job<VerificationAutomationJobPayload>,
  ): Promise<void> {
    const { data } = job;
    if (
      !this.depositRequests ||
      !data.reply ||
      data.confirmationCycle === undefined
    ) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-deposit-request',
          outcome: 'skipped',
          jobId: String(job.id),
          verificationId: data.verificationId,
          reason: this.depositRequests ? 'missing_reply' : 'not_configured',
        }),
      );
      return;
    }
    try {
      await this.depositRequests.send({
        verificationId: data.verificationId,
        orgId: data.orgId,
        confirmationCycle: data.confirmationCycle,
        repliedAt: data.reply.repliedAt,
        ...(data.reply.receivingSender
          ? { receivingSender: data.reply.receivingSender }
          : {}),
      });
    } catch (error) {
      this.logger.error(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-deposit-request',
          outcome: 'failure',
          jobId: String(job.id),
          verificationId: data.verificationId,
          ...normalizeError(error),
        }),
      );
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // Helpers
  // ───────────────────────────────────────────────────────────────────────

  private async skipUnavailableIntegration(
    ctx: {
      verification: NonNullable<
        Awaited<ReturnType<VerificationsRepository['findById']>>
      >;
      integration: typeof integrations.$inferSelect;
    },
    kind: 'initial' | 'follow_up' | 'escalation',
  ): Promise<boolean> {
    const { reason } = await this.billingEntitlements.readEntitlement({
      id: ctx.integration.id,
      orgId: ctx.verification.orgId,
    });

    if (!reason) return false;

    const skippedAt = new Date().toISOString();
    this.logger.warn(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action: 'verification-automation-integration-eligibility',
        outcome: 'skipped',
        verificationId: ctx.verification.id,
        orgId: ctx.verification.orgId,
        integrationId: ctx.integration.id,
        billingStatus: ctx.integration.billingStatus ?? 'unknown',
        jobType: kind,
        reason,
      }),
    );

    if (kind === 'initial') {
      await this.verificationsRepo.updateByIdForOrg(
        ctx.verification.id,
        ctx.verification.orgId,
        {
          status: 'failed',
          metadata: {
            reason,
            kind: 'initial',
            skippedAt,
          },
        },
      );
      return true;
    }

    const metadataKey =
      kind === 'follow_up' ? 'follow_up_skipped' : 'escalation_skipped';
    const timestampKey =
      kind === 'follow_up' ? 'follow_up_skipped_at' : 'escalation_skipped_at';
    await this.verificationsRepo.mergeMetadata(ctx.verification.id, {
      [metadataKey]: reason,
      [timestampKey]: skippedAt,
    });
    return true;
  }

  /**
   * Whether the reminder may still go out. A refused or failed reminder leaves
   * `followUpAttempts` at 0 and records `follow_up_skipped` / `follow_up_failed`
   * instead, and a reminder that was never scheduled leaves nothing, so the
   * queue decides: only a reminder job still waiting, retrying or running
   * holds the escalation. When the queue cannot be read, a recorded refusal
   * or failure still lets it through; otherwise it waits and looks again.
   */
  private async isReminderStillDue(
    verification: NonNullable<
      Awaited<ReturnType<VerificationsRepository['findById']>>
    >,
    integration: typeof integrations.$inferSelect,
  ): Promise<boolean> {
    if (!integration.followUpEnabled) return false;
    if ((verification.followUpAttempts ?? 0) > 0) return false;

    const reminder = await this.automationProducer.readFollowUpJob({
      verificationId: verification.id,
      orgId: verification.orgId,
    });
    if (reminder !== 'lookup_failed') return reminder === 'pending';

    const metadata =
      verification.metadata && typeof verification.metadata === 'object'
        ? (verification.metadata as Record<string, unknown>)
        : {};
    return !(metadata.follow_up_skipped || metadata.follow_up_failed);
  }

  /**
   * A reminder or an escalation that must not act: it belongs to a cycle an
   * updated confirmation retired, or the customer asked for a change and the
   * merchant has not settled it. Checked when the job runs, so a job queued
   * before the request does nothing; the no-reply write and the reminder
   * claim check the request again atomically.
   */
  private async isHeldByChangeRequest(
    job: Job<VerificationAutomationJobPayload>,
    verification: NonNullable<
      Awaited<ReturnType<VerificationsRepository['findById']>>
    >,
    action: string,
  ): Promise<boolean> {
    const jobCycle = job.data.confirmationCycle ?? LEGACY_CONFIRMATION_CYCLE;
    const currentCycle =
      verification.confirmationCycle ?? LEGACY_CONFIRMATION_CYCLE;
    const reason =
      jobCycle !== currentCycle
        ? 'stale_confirmation_cycle'
        : (await this.changeRequests?.findOpenForVerification(
              verification.id,
              verification.orgId,
            ))
          ? CHANGE_REQUEST_OPEN_REASON
          : null;
    if (!reason) return false;
    this.logger.log(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action,
        outcome: 'skipped',
        jobId: String(job.id),
        verificationId: verification.id,
        orgId: verification.orgId,
        reason,
      }),
    );
    return true;
  }

  private async loadContext(
    verificationId: string,
    orgId: string,
  ): Promise<{
    verification: NonNullable<
      Awaited<ReturnType<VerificationsRepository['findById']>>
    >;
    order: NonNullable<Awaited<ReturnType<OrdersRepository['findById']>>>;
    integration: typeof integrations.$inferSelect;
  } | null> {
    const verification = await this.verificationsRepo.findById(verificationId);
    if (!verification || verification.orgId !== orgId) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-context-load',
          outcome: 'skipped',
          verificationId,
          reason: 'verification_not_found',
        }),
      );
      return null;
    }

    const order = await this.ordersRepo.findById(verification.orderId);
    if (!order) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-context-load',
          outcome: 'skipped',
          verificationId,
          orgId: verification.orgId,
          orderId: verification.orderId,
          reason: 'order_not_found',
        }),
      );
      return null;
    }

    const integration =
      (order.integration as typeof integrations.$inferSelect | null) ?? null;
    if (
      !integration ||
      order.orgId !== orgId ||
      order.integrationId !== integration.id ||
      integration.orgId !== orgId
    ) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-context-load',
          outcome: 'skipped',
          verificationId,
          orgId: verification.orgId,
          orderId: order.id,
          reason: 'integration_not_loaded',
        }),
      );
      return null;
    }

    return { verification, order, integration };
  }

  /**
   * Sends the order's one Shipped message. The record and the order are read
   * again first: a message held over quiet hours goes out only if the order
   * is still eligible when they end. A refusal fails the record and is never
   * retried.
   */
  private async handleShippingSend(
    job: Job<VerificationAutomationJobPayload>,
    token?: string,
  ): Promise<void> {
    const { data } = job;
    if (!data.shippingNotificationId || !this.shippingNotifications) return;
    if (!this.config || !readShippingNotificationsConfig(this.config).enabled)
      return this.skipShipping(data, 'feature_disabled');
    const context = await this.shippingNotifications.findSendContext({
      orgId: data.orgId,
      shippingNotificationId: data.shippingNotificationId,
    });
    if (
      !context ||
      context.notification.verificationId !== data.verificationId ||
      context.notification.status !== 'pending'
    )
      return this.skipShipping(data, 'not_pending');
    if (!context.shippingNotificationsEnabled)
      return this.skipShipping(data, 'store_disabled');
    const eligibility = evaluateShippingEligibility({
      isTest: context.orderIsTest,
      verificationStatus: context.verificationStatus,
      verificationCanceledAt: context.verificationCanceledAt,
      merchantCanceledAt: context.merchantCanceledAt,
      sourceCancelledAt: null,
      sourceCreatedAt: null,
      orderCreatedAt: context.orderCreatedAt,
      now: new Date(),
    });
    if (!eligibility.write) return this.skipShipping(data, 'test_order');
    if (eligibility.status === 'failed') {
      await this.shippingNotifications.markFailed({
        orgId: data.orgId,
        shippingNotificationId: data.shippingNotificationId,
        reason: eligibility.reason,
        at: new Date().toISOString(),
      });
      return;
    }
    const ctx = await this.loadContext(data.verificationId, data.orgId);
    if (!ctx) return;
    await this.delayIfQuietHours(job, ctx.integration, token);
    const outcome = await this.verificationSendService.sendShipped(
      data.verificationId,
    );
    if (outcome.reason === 'deposit_cod_handoff_required' && token) {
      await job.moveToDelayed(Date.now() + 5 * 60_000, token);
      throw new DelayedError();
    }
    await this.recordShippingOutcome(data, outcome);
  }

  private async recordShippingOutcome(
    data: VerificationAutomationJobPayload,
    outcome: ShippingSendResult,
  ): Promise<void> {
    const reason = shippingFailureForOutcome(outcome);
    this.logger.log(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action: 'shipping-send',
        outcome: reason ? 'failure' : 'success',
        verificationId: data.verificationId,
        orgId: data.orgId,
        sendStatus: outcome.status,
        reason: reason ?? outcome.reason,
      }),
    );
    if (!reason || !this.shippingNotifications) return;
    const record = data.shippingNotificationId
      ? { id: data.shippingNotificationId }
      : await this.shippingNotifications.findByVerification({
          orgId: data.orgId,
          verificationId: data.verificationId,
          stage: 'shipped',
        });
    if (!record) return;
    await this.shippingNotifications.markFailed({
      orgId: data.orgId,
      shippingNotificationId: record.id,
      reason,
      at: new Date().toISOString(),
    });
  }

  private skipShipping(
    data: VerificationAutomationJobPayload,
    reason: string,
  ): void {
    this.logger.log(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action: 'shipping-send',
        outcome: 'skipped',
        verificationId: data.verificationId,
        orgId: data.orgId,
        reason,
      }),
    );
  }

  private isStatusTerminal(status: string | null | undefined): boolean {
    if (!status) return false;
    return TERMINAL_OR_FINAL_STATUSES.includes(
      status as (typeof TERMINAL_OR_FINAL_STATUSES)[number],
    );
  }

  /**
   * If quiet hours are currently active, move the BullMQ job to the next valid
   * timestamp and throw `DelayedError` so the worker treats the job as delayed
   * rather than completed. Returns `true` when the job was delayed.
   * `onDelay` records the new due time on the row before the job moves.
   */
  private async delayIfQuietHours(
    job: Job<VerificationAutomationJobPayload>,
    integration: typeof integrations.$inferSelect,
    token?: string,
    onDelay?: (dueAt: Date) => Promise<unknown>,
  ): Promise<boolean> {
    const now = new Date();
    const config = {
      enabled: integration.quietHoursEnabled,
      start: integration.quietHoursStart,
      end: integration.quietHoursEnd,
      timezone: integration.timezone,
    };

    if (!isInsideQuietHours(now, config)) return false;

    const nextDue = adjustForQuietHours(now, config);
    if (nextDue.getTime() <= now.getTime()) return false;

    this.logger.log(
      buildBackendLog(VerificationAutomationProcessor.name, {
        action: 'verification-automation-job-delay-quiet-hours',
        outcome: 'retry',
        jobId: String(job.id),
        verificationId: job.data.verificationId,
        orgId: job.data.orgId,
        dueAt: nextDue.toISOString(),
      }),
    );

    if (!token) {
      this.logger.warn(
        buildBackendLog(VerificationAutomationProcessor.name, {
          action: 'verification-automation-job-delay-quiet-hours',
          outcome: 'failure',
          jobId: String(job.id),
          verificationId: job.data.verificationId,
          orgId: job.data.orgId,
          reason: 'missing_bullmq_token',
        }),
      );
      return false;
    }

    await onDelay?.(nextDue);
    await job.moveToDelayed(nextDue.getTime(), token);
    throw new DelayedError();
  }
}
