import { Injectable } from '@nestjs/common';
import { DepositWorkflowRepository } from '../../infrastructure/database/repositories/deposit-workflow.repository';
import { CustomerReplyFollowUpService } from '../verification-replies/customer-reply-follow-up.service';
import { VerificationServiceMessagesRepository } from '../../infrastructure/database/repositories/verification-service-messages.repository';

@Injectable()
export class DepositReplyService {
  constructor(
    private readonly deposits: DepositWorkflowRepository,
    private readonly followUps: CustomerReplyFollowUpService,
    private readonly serviceMessages: VerificationServiceMessagesRepository,
  ) {}

  async sweep() {
    for (const event of await this.deposits.repliesDue()) {
      const context = await this.deposits.context(
        event.org_id,
        event.deposit_id,
      );
      if (!context?.active) continue;
      const { deposit, senderConnection, senderGeneration, senderPhone } =
        context;
      const eligible =
        (deposit.confirmationCycle === context.cycle ||
          deposit.state === 'received') &&
        deposit.state !== 'voided' &&
        !deposit.canceledAt &&
        senderPhone &&
        (event.purpose === 'deposit_receipt_rejected'
          ? deposit.state === 'receipt_rejected'
          : event.purpose === 'deposit_confirmed'
            ? deposit.state === 'received' && context.options.sendReplies
            : context.options.sendReplies);
      if (!eligible) {
        await this.deposits.finishReply(event, 'disabled');
        continue;
      }
      const result = await this.followUps.handle({
        kind: 'deposit_reply',
        verificationId: deposit.verificationId,
        orgId: deposit.orgId,
        depositReply: { purpose: event.purpose, eventKey: event.id },
        repliedAt: new Date(event.replied_at).toISOString(),
        ...(senderConnection && senderGeneration !== null
          ? {
              receivingSender: {
                connectionId: senderConnection,
                signupGeneration: senderGeneration,
                phoneNumberId: senderPhone,
              },
            }
          : {}),
      });
      const outcome = result.outcome === 'sent' ? 'sent' : result.reason;
      if (outcome === 'already_handled') {
        const claim = await this.serviceMessages.findDepositReply(
          deposit.orgId,
          deposit.verificationId,
          event.id,
        );
        if (
          claim?.state === 'claimed' &&
          Date.now() - Date.parse(claim.createdAt) < 600_000
        )
          continue;
        await this.deposits.finishReply(
          event,
          claim?.state === 'sent'
            ? 'sent'
            : (claim?.skipReason ?? 'provider_error'),
        );
      } else {
        await this.deposits.finishReply(event, outcome);
      }
    }
  }
}
