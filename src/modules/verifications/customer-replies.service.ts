import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import {
  CustomerMessageRepliesRepository,
  type CustomerMessageReplyView,
} from '../../infrastructure/database/repositories/customer-message-replies.repository';
import { VerificationMessageDispatchesRepository } from '../../infrastructure/database/repositories/verification-message-dispatches.repository';
import { UsageAccountingRouter } from '../../infrastructure/database/repositories/usage-accounting.router';
import { WhatsappConnectionsRepository } from '../../infrastructure/database/repositories/whatsapp-connections.repository';
import {
  MESSAGING_PORT,
  type FreeFormTextOutcome,
  type MessagingPort,
} from '../../shared/ports/messaging.port';
import { readWhatsappOwnNumberConfig } from '../../shared/config/whatsapp-own-number.config';
import { merchantReplySenderReady } from '../../shared/messaging/merchant-reply-sender';
import {
  MERCHANT_REPLY_DAILY_LIMIT,
  MERCHANT_REPLY_RETENTION_MS,
  merchantReplyStatus,
  merchantReplyWindow,
  normalizeMerchantReply,
  outgoingMerchantReply,
  type MerchantReplyStatus,
} from '../../shared/messaging/merchant-reply.policy';
import {
  AKEED_SEND_DISPLAYED_COST,
  OWN_NUMBER_SEND_DISPLAYED_COST,
} from '../../shared/billing/own-number-billing.policy';
import { withSerializableRetry } from '../../shared/database/serializable-retry';
import { PhoneService } from '../../shared/services/phone.service';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { CustomerMessageMarkerService } from '../commerce-outcomes/customer-message-marker.service';
import {
  assertOrganizationWriteAllowed,
  canWriteOrganization,
  type OrganizationRole,
} from '../auth/organization-role';

export interface ReplyUser {
  userId: string;
  orgId: string;
  role: OrganizationRole;
}

/** One reply as the conversation shows it. */
export interface MerchantReplyItem {
  id: string;
  direction: 'out';
  body: string;
  received_at: string;
  merchant_read_at: null;
  status: MerchantReplyStatus;
}

/** Whether and how a reply can go from the panel. */
export interface ReplyAvailability {
  window_open: boolean;
  window_closes_at: string | null;
  can_send: boolean;
  /** `credit`: displayed credits (standalone). `message`: one plan message. */
  cost: { unit: 'credit' | 'message'; amount: number } | null;
}

type Sender =
  | { kind: 'akeed_system' }
  | {
      kind: 'merchant_own';
      connectionId: string;
      phoneNumberId: string;
      signupGeneration: number;
    };

type Target = NonNullable<
  Awaited<ReturnType<CustomerInquiriesRepository['replyTarget']>>
>;

const LEASE_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function replyError(
  status: HttpStatus,
  code: string,
  message: string,
): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

const unavailable = () =>
  replyError(
    HttpStatus.CONFLICT,
    'CUSTOMER_REPLY_UNAVAILABLE',
    'This order cannot be replied to from Akeed',
  );
const windowClosed = () =>
  replyError(
    HttpStatus.CONFLICT,
    'CUSTOMER_REPLY_WINDOW_CLOSED',
    "More than 24 hours have passed since the customer's last message",
  );
const senderUnavailable = () =>
  replyError(
    HttpStatus.CONFLICT,
    'CUSTOMER_REPLY_SENDER_UNAVAILABLE',
    'The WhatsApp number the customer wrote to cannot send right now',
  );

/**
 * Sends a merchant's reply to a customer message from the number the customer
 * wrote to, charged like a thank-you message. A reply goes once and is never
 * retried by Akeed: a send whose outcome is unclear stays unconfirmed.
 */
@Injectable()
export class CustomerRepliesService {
  private readonly logger = new Logger(CustomerRepliesService.name);

  constructor(
    private readonly inquiries: CustomerInquiriesRepository,
    private readonly replies: CustomerMessageRepliesRepository,
    private readonly dispatches: VerificationMessageDispatchesRepository,
    private readonly accounting: UsageAccountingRouter,
    private readonly connections: WhatsappConnectionsRepository,
    private readonly phones: PhoneService,
    private readonly config: ConfigService,
    @Inject(MESSAGING_PORT) private readonly messaging: MessagingPort,
    @Optional() private readonly markers?: CustomerMessageMarkerService,
  ) {}

  /** What the reply box shows for an order. */
  async availability(
    user: ReplyUser,
    verificationId: string,
  ): Promise<ReplyAvailability | null> {
    const target = await this.inquiries.replyTarget(user.orgId, verificationId);
    if (!target || !this.customerPhone(target)) return null;
    const window = merchantReplyWindow(target.receivedAt, Date.now());
    const sender = await this.resolveSender(user.orgId, target);
    const prepaid =
      this.accounting.mode(target.platformType) === 'prepaid_credit';
    return {
      window_open: window.open,
      window_closes_at: window.closesAt,
      can_send:
        canWriteOrganization(user.role) &&
        window.open &&
        target.integrationActive &&
        sender !== null,
      cost: sender
        ? prepaid
          ? {
              unit: 'credit',
              amount:
                sender.kind === 'merchant_own'
                  ? OWN_NUMBER_SEND_DISPLAYED_COST
                  : AKEED_SEND_DISPLAYED_COST,
            }
          : { unit: 'message', amount: 1 }
        : null,
    };
  }

  async send(
    user: ReplyUser,
    verificationId: string,
    input: { body: unknown; idempotencyKey: string },
  ): Promise<MerchantReplyItem> {
    assertOrganizationWriteAllowed(user.role, {
      code: 'CUSTOMER_REPLY_FORBIDDEN',
      message: 'Viewers cannot reply to customers',
    });
    const body = normalizeMerchantReply(input.body);
    if (!body)
      throw new BadRequestException({
        code: 'CUSTOMER_REPLY_INVALID',
        message: 'Write a reply of up to 1,000 characters',
      });

    const existing = await this.replies.findByKey(
      user.orgId,
      input.idempotencyKey,
    );
    if (existing) return this.replayed(existing, verificationId, body);

    const target = await this.inquiries.replyTarget(user.orgId, verificationId);
    const phone = target ? this.customerPhone(target) : null;
    if (!target || !phone || !target.integrationActive) throw unavailable();
    if (!merchantReplyWindow(target.receivedAt, Date.now()).open)
      throw windowClosed();
    const sender = await this.resolveSender(user.orgId, target);
    if (!sender) throw senderUnavailable();
    const sentToday = await this.replies.countSince(
      user.orgId,
      verificationId,
      new Date(Date.now() - DAY_MS).toISOString(),
    );
    if (sentToday >= MERCHANT_REPLY_DAILY_LIMIT)
      throw replyError(
        HttpStatus.TOO_MANY_REQUESTS,
        'CUSTOMER_REPLY_RATE_LIMITED',
        'This order has reached its replies for today',
      );

    const reply = await this.replies.create({
      orgId: user.orgId,
      verificationId,
      authorUserId: user.userId,
      idempotencyKey: input.idempotencyKey,
      connectionId: sender.kind === 'merchant_own' ? sender.connectionId : null,
      customerPhone: phone.slice(1),
      body,
      expiresAt: new Date(
        Date.now() + MERCHANT_REPLY_RETENTION_MS,
      ).toISOString(),
    });
    if (!reply) {
      // A second request with the same key won the insert.
      const raced = await this.replies.findByKey(
        user.orgId,
        input.idempotencyKey,
      );
      if (!raced) throw unavailable();
      return this.replayed(raced, verificationId, body);
    }

    return this.deliver({
      user,
      verificationId,
      replyId: reply.id,
      createdAt: reply.createdAt,
      body,
      phone,
      target,
      sender,
    });
  }

  private async deliver(params: {
    user: ReplyUser;
    verificationId: string;
    replyId: string;
    createdAt: string;
    body: string;
    phone: string;
    target: Target;
    sender: Sender;
  }): Promise<MerchantReplyItem> {
    const { user, verificationId, replyId, sender, target } = params;
    const item = (status: MerchantReplyStatus): MerchantReplyItem => ({
      id: replyId,
      direction: 'out',
      body: params.body,
      received_at: new Date(params.createdAt).toISOString(),
      merchant_read_at: null,
      status,
    });
    const refuse = async (error: HttpException): Promise<never> => {
      await this.replies.discard(user.orgId, replyId);
      throw error;
    };

    let claim: Awaited<
      ReturnType<VerificationMessageDispatchesRepository['claim']>
    >;
    try {
      claim = await withSerializableRetry(() =>
        this.dispatches.claim({
          orgId: user.orgId,
          integrationId: target.integrationId,
          verificationId,
          kind: 'merchant_reply',
          serviceMessageId: replyId,
          templateName: null,
          languageCode: target.language ?? 'ar',
          leaseUntil: new Date(Date.now() + LEASE_MS).toISOString(),
          sender: {
            kind: sender.kind,
            connectionId:
              sender.kind === 'merchant_own' ? sender.connectionId : null,
            reason: 'merchant_reply',
            units: 1,
          },
        }),
      );
    } catch (error) {
      this.log('failure', user.orgId, verificationId, 'claim_failed', error);
      return refuse(senderUnavailable());
    }

    if (claim.outcome === 'blocked') {
      this.log('skipped', user.orgId, verificationId, claim.reason);
      return refuse(
        claim.reason === 'integration_inactive'
          ? unavailable()
          : replyError(
              HttpStatus.CONFLICT,
              'CUSTOMER_REPLY_BILLING_UNAVAILABLE',
              'There is no balance or plan message left for this reply',
            ),
      );
    }
    if (claim.outcome !== 'claimed') {
      // A fresh reply always claims a new dispatch; anything else is left
      // for staff and shown as unconfirmed.
      this.log('skipped', user.orgId, verificationId, claim.outcome);
      return item('unknown');
    }
    const dispatch = claim.dispatch;
    await this.replies.attachDispatch(user.orgId, replyId, dispatch.id);

    let result: FreeFormTextOutcome;
    try {
      result = this.messaging.sendFreeFormText
        ? await this.messaging.sendFreeFormText({
            to: params.phone,
            body: outgoingMerchantReply(
              params.body,
              sender.kind,
              target.storeName,
            ),
            verificationId,
            dispatchContext: { orgId: user.orgId, dispatchId: dispatch.id },
            ...(sender.kind === 'merchant_own'
              ? {
                  sender: {
                    kind: 'merchant_own' as const,
                    orgId: user.orgId,
                    serviceMessageId: dispatch.id,
                    connectionId: sender.connectionId,
                    phoneNumberId: sender.phoneNumberId,
                    signupGeneration: sender.signupGeneration,
                  },
                }
              : {}),
          })
        : { outcome: 'rejected', code: 'service_reply_unavailable' };
    } catch {
      result = { outcome: 'failed', code: 'provider_error' };
    }

    if (result.outcome === 'accepted') {
      const providerMessageId = result.providerMessageId;
      const sentAt = new Date().toISOString();
      try {
        await withSerializableRetry(() =>
          this.dispatches.markAccepted({
            dispatchId: dispatch.id,
            verificationId,
            kind: 'merchant_reply',
            generation: dispatch.generation,
            providerMessageId,
            sentAt,
          }),
        );
      } catch (error) {
        await this.dispatches.markOutcomeUnknown(
          dispatch.id,
          'acceptance_persistence_failed',
          providerMessageId,
        );
        this.log('failure', user.orgId, verificationId, 'accept_failed', error);
        return item('unknown');
      }
      await this.replies.markSent(user.orgId, replyId, sentAt);
      // Replying answers the customer: their messages are read.
      try {
        await this.inquiries.acknowledgeAll(user.orgId, verificationId);
        await this.markers?.request(user.orgId, [verificationId], 'read');
      } catch (error) {
        this.log('retry', user.orgId, verificationId, 'mark_read', error);
      }
      this.log('success', user.orgId, verificationId);
      return item('sent');
    }
    if (result.outcome === 'failed') {
      await withSerializableRetry(() =>
        this.dispatches.markFailedProviderOutcome(dispatch.id, result.code),
      );
      this.log('failure', user.orgId, verificationId, result.code);
      return item('unknown');
    }
    await withSerializableRetry(() =>
      this.dispatches.resolveNotAccepted(dispatch.id, undefined, true),
    );
    this.log(
      'skipped',
      user.orgId,
      verificationId,
      result.outcome === 'window_closed' ? 'window_closed' : result.code,
    );
    return refuse(
      result.outcome === 'window_closed'
        ? windowClosed()
        : result.code === 'service_message_sender_unavailable'
          ? senderUnavailable()
          : replyError(
              HttpStatus.CONFLICT,
              'CUSTOMER_REPLY_NOT_SENT',
              'WhatsApp did not accept this reply',
            ),
    );
  }

  /** A repeated request answers with the reply it already made. */
  private replayed(
    reply: CustomerMessageReplyView,
    verificationId: string,
    body: string,
  ): MerchantReplyItem {
    if (reply.verificationId !== verificationId || reply.body !== body)
      throw new ConflictException({
        code: 'CUSTOMER_REPLY_IDEMPOTENCY_CONFLICT',
        message: 'This request key was used for another reply',
      });
    return {
      id: reply.id,
      direction: 'out',
      body: reply.body,
      received_at: new Date(reply.createdAt).toISOString(),
      merchant_read_at: null,
      status:
        reply.state === 'sent' && !reply.dispatchState
          ? 'sent'
          : merchantReplyStatus({
              state: reply.dispatchState,
              deliveredAt: reply.deliveredAt,
              readAt: reply.readAt,
              failedAt: reply.failedAt,
            }),
    };
  }

  /** The customer's number in E.164, when it is still the order's number. */
  private customerPhone(target: Target): string | null {
    if (!target.phone || !target.currentPhone) return null;
    const sender = this.phones.parse('+' + target.phone);
    const current = this.phones.parse(
      target.currentPhone.startsWith('+')
        ? target.currentPhone
        : '+' + target.currentPhone,
    );
    return sender.ok &&
      current.ok &&
      sender.e164 === current.e164 &&
      sender.e164 === '+' + target.phone
      ? sender.e164
      : null;
  }

  /** The number the customer wrote to, while it can still send. */
  private async resolveSender(
    orgId: string,
    target: Target,
  ): Promise<Sender | null> {
    if (!target.connectionId)
      return this.config.get<string>('WA_PHONE_NUMBER_ID')
        ? { kind: 'akeed_system' }
        : null;
    if (!readWhatsappOwnNumberConfig(this.config).sendingEnabled) return null;
    const connection = await this.connections.findByOrg(orgId);
    if (!connection || connection.id !== target.connectionId) return null;
    const sender = {
      connectionId: connection.id,
      phoneNumberId: connection.phoneNumberId,
      signupGeneration: connection.signupGeneration,
    };
    return merchantReplySenderReady(connection, sender, orgId)
      ? { kind: 'merchant_own', ...sender }
      : null;
  }

  private log(
    outcome: 'success' | 'skipped' | 'failure' | 'retry',
    orgId: string,
    verificationId: string,
    reason?: string,
    error?: unknown,
  ) {
    const fields = {
      action: 'customer-reply-send',
      outcome,
      orgId,
      verificationId,
      ...(reason ? { reason } : {}),
      ...(error ? normalizeError(error) : {}),
    };
    if (outcome === 'failure')
      this.logger.error(buildBackendLog(CustomerRepliesService.name, fields));
    else if (outcome === 'success')
      this.logger.log(buildBackendLog(CustomerRepliesService.name, fields));
    else this.logger.warn(buildBackendLog(CustomerRepliesService.name, fields));
  }
}
