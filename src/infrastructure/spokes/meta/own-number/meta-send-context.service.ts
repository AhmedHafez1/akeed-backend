import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readWhatsappTemplateConfig } from '../../../../shared/config/whatsapp-template.config';
import { VerificationMessageDispatchesRepository } from '../../../database/repositories/verification-message-dispatches.repository';
import { WhatsappConnectionsRepository } from '../../../database/repositories/whatsapp-connections.repository';
import { WhatsappConnectionTemplatesRepository } from '../../../database/repositories/whatsapp-connection-templates.repository';
import { readWhatsappOwnNumberConfig } from '../../../../shared/config/whatsapp-own-number.config';
import { readMetaGraphConfig } from '../../../../shared/config/meta-graph.config';
import { readDepositRequestsConfig } from '../../../../shared/config/deposit-requests.config';
import {
  LocalMessageRefusal,
  type MessagingPort,
} from '../../../../shared/ports/messaging.port';
import { resolveSender } from '../../../../modules/whatsapp-sender/sender-resolution.policy';
import { readBusinessToken } from './whatsapp-connection-credentials';
import { MerchantMessageFailure } from '../../../../shared/ports/sender-recovery.port';
import { classifyOwnNumberFailure } from './own-number-send-failure.policy';
import { VerificationServiceMessagesRepository } from '../../../database/repositories/verification-service-messages.repository';
import { merchantReplySenderReady } from '../../../../shared/messaging/merchant-reply-sender';

export interface MetaSendContext {
  url: string;
  token: string;
  timeout?: number;
}

/**
 * The claim records the template the shared number actually attempts: the
 * image-header twin of a branded template, otherwise the text template. A
 * merchant's own number never sends the twin.
 */
function recordsSelectedTemplate(
  dispatch: { templateName: string | null; languageCode: string | null },
  template: Parameters<
    MessagingPort['sendVerificationTemplate']
  >[0]['template'],
  senderKind: string,
): boolean {
  const candidates = [
    template,
    ...(senderKind !== 'merchant_own' && template.imageHeader
      ? [template.imageHeader]
      : []),
  ];
  return candidates.some(
    (candidate) =>
      dispatch.templateName === candidate.templateName &&
      dispatch.languageCode === candidate.languageCode,
  );
}

@Injectable()
export class MetaSendContextService {
  constructor(
    private readonly config: ConfigService,
    private readonly dispatches: VerificationMessageDispatchesRepository,
    private readonly connections: WhatsappConnectionsRepository,
    private readonly templates: WhatsappConnectionTemplatesRepository,
    private readonly serviceMessages?: VerificationServiceMessagesRepository,
  ) {}

  /** Paid replies require their immutable dispatch and a still-claimed message. */
  async resolveFreeForm(
    params: Parameters<NonNullable<MessagingPort['sendFreeFormText']>>[0],
  ): Promise<MetaSendContext> {
    const sender = params.sender;
    const refuse = (): never => {
      throw new LocalMessageRefusal('service_message_sender_unavailable');
    };
    if (params.dispatchContext) {
      const dispatch = await this.dispatches.findForSender(
        params.dispatchContext.orgId,
        params.dispatchContext.dispatchId,
        params.verificationId,
      );
      if (
        !dispatch ||
        dispatch.state !== 'sending' ||
        ![
          'acknowledgment',
          'change_acknowledgment',
          'shipping_acknowledgment',
          'deposit_request',
          'deposit_reply',
          'order_edit_link',
          'merchant_reply',
        ].includes(dispatch.kind)
      )
        return refuse();
      if (
        dispatch.kind === 'deposit_request' &&
        (!readDepositRequestsConfig(this.config).enabled ||
          !(await this.serviceMessages?.isClaimedDepositRequestDispatch({
            orgId: params.dispatchContext.orgId,
            dispatchId: params.dispatchContext.dispatchId,
            verificationId: params.verificationId,
          })))
      )
        return refuse();
      if (
        dispatch.kind === 'deposit_reply' &&
        (!readDepositRequestsConfig(this.config).enabled ||
          !(await this.serviceMessages?.isClaimedDepositReplyDispatch({
            orgId: params.dispatchContext.orgId,
            dispatchId: params.dispatchContext.dispatchId,
            verificationId: params.verificationId,
          })))
      )
        return refuse();
      if (
        (dispatch.kind === 'acknowledgment' ||
          dispatch.kind === 'shipping_acknowledgment') &&
        (!readWhatsappTemplateConfig(this.config).messageImprovements
          .acknowledgment ||
          !(await this.serviceMessages?.isClaimedAcknowledgmentDispatch({
            orgId: params.dispatchContext.orgId,
            dispatchId: params.dispatchContext.dispatchId,
            verificationId: params.verificationId,
          })))
      )
        return refuse();
      if (dispatch.senderKind === 'akeed_system') {
        if (
          sender ||
          !dispatch.senderPhoneNumberId ||
          dispatch.senderPhoneNumberId !==
            this.config.get<string>('WA_PHONE_NUMBER_ID')
        )
          return refuse();
        return {
          url: `${readMetaGraphConfig(this.config).baseUrl}/${dispatch.senderPhoneNumberId}/messages`,
          token: this.config.getOrThrow<string>('WA_ACCESS_TOKEN'),
          timeout: 15_000,
        };
      }
      if (
        !sender ||
        sender.orgId !== dispatch.orgId ||
        sender.phoneNumberId !== dispatch.senderPhoneNumberId ||
        sender.connectionId !== dispatch.senderConnectionId ||
        sender.signupGeneration !== dispatch.senderConnectionGeneration ||
        !readWhatsappOwnNumberConfig(this.config).sendingEnabled
      )
        return refuse();
      const connection = await this.connections.findByOrg(sender.orgId);
      if (!merchantReplySenderReady(connection, sender, sender.orgId))
        return refuse();
      const token = readBusinessToken(
        connection!,
        this.config.get<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY') ?? '',
      );
      if (!token) return refuse();
      return {
        url: `${readMetaGraphConfig(this.config).baseUrl}/${sender.phoneNumberId}/messages`,
        token,
        timeout: 15_000,
      };
    }
    return refuse();
  }

  async resolve(
    params: Parameters<MessagingPort['sendVerificationTemplate']>[0],
  ): Promise<MetaSendContext> {
    const refuse = (code: string): never => {
      if (params.sender?.kind === 'merchant_own')
        throw new MerchantMessageFailure(
          classifyOwnNumberFailure({ localCode: code }),
        );
      throw new LocalMessageRefusal(code);
    };
    const sender = params.sender;
    const context = params.dispatchContext;
    if (!sender || !context) return refuse('sender_dispatch_missing');
    // The kill switch also fences an already-claimed merchant retry, before
    // reading its connection or decrypting anything.
    if (
      sender.kind === 'merchant_own' &&
      !readWhatsappOwnNumberConfig(this.config).sendingEnabled
    )
      return refuse('own_number_sending_disabled');
    const dispatch = await this.dispatches.findForSender(
      context.orgId,
      context.dispatchId,
      params.verificationId,
    );
    if (
      !dispatch ||
      dispatch.state !== 'sending' ||
      dispatch.senderKind !== sender.kind ||
      dispatch.senderConnectionId !== sender.connectionId ||
      (dispatch.senderReason !== null &&
        dispatch.senderReason !== sender.reason) ||
      !recordsSelectedTemplate(dispatch, params.template, sender.kind)
    )
      return refuse('sender_dispatch_mismatch');
    let token = this.config.get<string>('WA_ACCESS_TOKEN') ?? '';
    let phoneNumberId =
      dispatch.senderPhoneNumberId ??
      this.config.get<string>('WA_PHONE_NUMBER_ID');
    if (sender.kind === 'merchant_own') {
      const connection = await this.connections.findByOrg(context.orgId);
      if (
        !connection ||
        connection.id !== sender.connectionId ||
        !dispatch.senderPhoneNumberId ||
        connection.phoneNumberId !== dispatch.senderPhoneNumberId ||
        (dispatch.senderConnectionGeneration != null &&
          connection.signupGeneration !== dispatch.senderConnectionGeneration)
      )
        return refuse('sender_connection_unavailable');
      const template = await this.templates.findForSend(
        context.orgId,
        connection.id,
        params.template,
      );
      if (
        resolveSender({ enabled: true, connection, template }).kind !==
        'merchant_own'
      )
        return refuse('sender_not_ready');
      const businessToken = readBusinessToken(
        connection,
        this.config.get<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY') ?? '',
      );
      if (!businessToken) return refuse('sender_credentials_unavailable');
      token = businessToken;
      phoneNumberId = dispatch.senderPhoneNumberId;
      if (
        !context.merchantAttempt ||
        !(await this.dispatches.authorizeMerchantAttempt(
          context.orgId,
          context.dispatchId,
          context.merchantAttempt,
        ))
      )
        return refuse('sender_attempt_not_authorized');
    }
    return {
      url: `${readMetaGraphConfig(this.config).baseUrl}/${phoneNumberId}/messages`,
      token,
      ...(sender.kind === 'merchant_own' ? { timeout: 15_000 } : {}),
    };
  }
}
