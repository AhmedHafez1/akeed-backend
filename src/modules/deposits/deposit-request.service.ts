import { Injectable, Logger, Optional } from '@nestjs/common';
import { DepositSettingsRepository } from '../../infrastructure/database/repositories/deposit-settings.repository';
import { VerificationDepositsRepository } from '../../infrastructure/database/repositories/verification-deposits.repository';
import { VerificationServiceMessagesRepository } from '../../infrastructure/database/repositories/verification-service-messages.repository';
import { DepositDeadlineQueue } from './deposit-queue';
import type { DepositRequestFailure } from '../../shared/deposits/deposit.types';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import type { ServiceMessageSkipReason } from '../../shared/messaging/message-texts.types';
import type { MerchantReplySender } from '../../shared/messaging/merchant-reply-sender';
import {
  CustomerReplyFollowUpService,
  type CustomerReplyFollowUpOutcome,
} from '../verification-replies/customer-reply-follow-up.service';

/** A claimed request older than this with no answer is treated as unclear. */
const UNANSWERED_CLAIM_MS = 10 * 60 * 1000;

export interface DepositRequestJob {
  verificationId: string;
  orgId: string;
  confirmationCycle: number;
  /** The provider's time of the customer's Confirm, ISO. */
  repliedAt: string;
  receivingSender?: MerchantReplySender;
}

/** How a request that was not sent shows on the deposit record. */
export function depositFailureFor(
  reason: ServiceMessageSkipReason,
): DepositRequestFailure {
  switch (reason) {
    case 'billing_unavailable':
      return 'no_allowance';
    case 'outside_window':
    case 'window_closed':
      return 'window_closed';
    case 'text_unavailable':
      return 'text_unavailable';
    default:
      return 'send_failed';
  }
}

/**
 * The deposit asked for after a customer confirms (D9: in place of the
 * thank-you). Sends the one request message of a confirmation cycle through
 * the reply follow-up path, which owns the claim, the 24-hour window, the
 * sender and the billing, and records what became of it.
 */
@Injectable()
export class DepositRequestService {
  private readonly logger = new Logger(DepositRequestService.name);

  constructor(
    private readonly deposits: VerificationDepositsRepository,
    private readonly settings: DepositSettingsRepository,
    private readonly serviceMessages: VerificationServiceMessagesRepository,
    private readonly followUps: CustomerReplyFollowUpService,
    @Optional() private readonly deadlines?: DepositDeadlineQueue,
  ) {}

  /**
   * Sends the cycle's request once and records what became of it. Safe to
   * run again: a record that moved on, or a message already claimed, sends
   * nothing.
   */
  async send(job: DepositRequestJob): Promise<void> {
    const deposit = await this.deposits.findForCycle(
      job.orgId,
      job.verificationId,
      job.confirmationCycle,
    );
    if (!deposit || deposit.state !== 'pending') {
      this.log(job, 'skipped', { reason: 'not_pending' });
      return;
    }
    const settings = await this.settings.find(
      deposit.orgId,
      deposit.integrationId,
    );
    const holder = settings.accountHolderName;
    let result: CustomerReplyFollowUpOutcome;
    if (!holder || (!settings.instapayUrl && !settings.walletNumber)) {
      // The merchant cleared the payment details after the Confirm.
      result = { outcome: 'skipped', reason: 'text_unavailable' };
    } else {
      result = await this.followUps.handle({
        kind: 'deposit_request',
        verificationId: job.verificationId,
        orgId: job.orgId,
        repliedAt: job.repliedAt,
        intent: 'confirmed',
        confirmationCycle: job.confirmationCycle,
        ...(job.receivingSender
          ? { receivingSender: job.receivingSender }
          : {}),
        deposit: {
          amountMinor: deposit.amountMinor,
          currency: deposit.currency,
          holder,
          wallet: settings.walletNumber,
          note: settings.note,
          overdueHours:
            settings.autoCancelUnpaid && deposit.autoCancelRevision != null
              ? deposit.overdueHours
              : null,
          instapayUrl: settings.instapayUrl,
        },
      });
    }
    await this.record(job, deposit.id, deposit.overdueHours, result);
  }

  private async record(
    job: DepositRequestJob,
    depositId: string,
    overdueHours: number,
    result: CustomerReplyFollowUpOutcome,
  ): Promise<void> {
    const ref = { orgId: job.orgId, depositId };
    if (result.outcome === 'sent') {
      const claimed = await this.findClaimed(job);
      const requestedAt = claimed?.sentAt ?? new Date().toISOString();
      const moved = await this.markRequested(
        ref,
        claimed?.dispatchId ?? null,
        requestedAt,
        overdueHours,
      );
      this.log(job, 'success', { recorded: moved });
      return;
    }
    if (result.outcome === 'skipped' || result.outcome === 'failed') {
      const claimed = await this.findClaimed(job);
      await this.deposits.markRequestFailed({
        ...ref,
        reason: depositFailureFor(result.reason),
        dispatchId: claimed?.dispatchId ?? null,
      });
      this.log(job, 'failure', { reason: result.reason });
      return;
    }
    if (result.reason === 'already_handled') {
      await this.reconcileClaimed(job, depositId, overdueHours);
      return;
    }
    // Nothing was attempted. While the order still waits for this cycle's
    // deposit the merchant must see that no request went out.
    if (
      result.reason === 'switch_off' ||
      result.reason === 'merchant_disabled' ||
      result.reason === 'integration_inactive'
    )
      await this.deposits.markRequestFailed({ ...ref, reason: 'send_failed' });
    this.log(job, 'skipped', { reason: result.reason });
  }

  /** The message was claimed by an earlier run: copy what became of it. */
  private async reconcileClaimed(
    job: DepositRequestJob,
    depositId: string,
    overdueHours: number,
  ): Promise<void> {
    const claimed = await this.findClaimed(job);
    const ref = { orgId: job.orgId, depositId };
    if (claimed?.state === 'sent') {
      await this.markRequested(
        ref,
        claimed.dispatchId,
        claimed.sentAt ?? claimed.createdAt,
        overdueHours,
      );
    } else if (claimed?.state === 'skipped' || claimed?.state === 'failed') {
      await this.deposits.markRequestFailed({
        ...ref,
        reason: claimed.skipReason
          ? depositFailureFor(claimed.skipReason)
          : 'send_failed',
        dispatchId: claimed.dispatchId,
      });
    } else if (
      claimed &&
      Date.now() - Date.parse(claimed.createdAt) > UNANSWERED_CLAIM_MS
    ) {
      // Claimed, never answered: the send's outcome is unclear and it is
      // never retried, so the merchant follows up.
      await this.deposits.markRequestFailed({
        ...ref,
        reason: 'send_failed',
        dispatchId: claimed.dispatchId,
      });
    }
    this.log(job, 'skipped', {
      reason: 'already_handled',
      claimState: claimed?.state ?? 'missing',
    });
  }

  private async markRequested(
    ref: { orgId: string; depositId: string },
    dispatchId: string | null,
    requestedAt: string,
    overdueHours: number,
  ) {
    const moved = await this.deposits.markRequested({
      ...ref,
      dispatchId,
      requestedAt,
    });
    if (moved && this.deadlines)
      await this.deadlines.schedule(
        ref.orgId,
        ref.depositId,
        new Date(
          Date.parse(requestedAt) + overdueHours * 3_600_000,
        ).toISOString(),
      );
    return moved;
  }

  private findClaimed(job: DepositRequestJob) {
    return this.serviceMessages.findClaimed({
      orgId: job.orgId,
      verificationId: job.verificationId,
      kind: 'deposit_request',
      confirmationCycle: job.confirmationCycle,
    });
  }

  private log(
    job: DepositRequestJob,
    outcome: 'success' | 'failure' | 'skipped',
    fields: Record<string, unknown>,
  ): void {
    this.logger.log(
      buildBackendLog(DepositRequestService.name, {
        action: 'deposit-request',
        outcome,
        orgId: job.orgId,
        verificationId: job.verificationId,
        confirmationCycle: job.confirmationCycle,
        ...fields,
      }),
    );
  }
}
