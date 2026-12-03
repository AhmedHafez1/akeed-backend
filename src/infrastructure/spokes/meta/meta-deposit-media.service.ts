import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WhatsappConnectionsRepository } from '../../database/repositories/whatsapp-connections.repository';
import { DEPOSIT_RECEIPT_MAX_BYTES } from '../../../shared/deposits/deposit-handoff';
import { readMetaGraphConfig } from '../../../shared/config/meta-graph.config';
import {
  DepositMediaError,
  type DepositMediaRequest,
} from '../../../shared/ports/messaging.port';
import { readBusinessToken } from './own-number/whatsapp-connection-credentials';

@Injectable()
export class MetaDepositMediaService {
  constructor(
    private readonly config: ConfigService,
    private readonly connections: WhatsappConnectionsRepository,
  ) {}

  async download(request: DepositMediaRequest): Promise<Buffer> {
    const token = await this.token(request);
    if (!token || !/^\d{1,30}$/.test(request.mediaId))
      throw new DepositMediaError('media_unavailable', false);

    const graph = readMetaGraphConfig(this.config).baseUrl;
    const lookup = new URL(`${graph}/${request.mediaId}`);
    lookup.searchParams.set('phone_number_id', request.phoneNumberId);
    const signal = AbortSignal.timeout(20_000);
    const options = {
      headers: { Authorization: `Bearer ${token}` },
      signal,
      redirect: 'error' as const,
    };
    const response = await fetch(lookup, options);
    if (!response.ok) throw new DepositMediaError('media_unavailable', true);
    const media = (await response.json()) as {
      url?: string;
      file_size?: number;
    };
    if (Number(media.file_size) > DEPOSIT_RECEIPT_MAX_BYTES)
      throw new DepositMediaError('receipt_too_large', false);
    if (!media.url) throw new DepositMediaError('media_unavailable', true);

    const url = new URL(media.url);
    // Never forward a receiving number's token to arbitrary hosts or redirects.
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !['lookaside.fbsbx.com', 'lookaside.facebook.com'].includes(url.hostname)
    )
      throw new DepositMediaError('media_url_invalid', false);

    const file = await fetch(url, options);
    if (!file.ok || !file.body)
      throw new DepositMediaError('media_unavailable', true);
    if (
      Number(file.headers.get('content-length')) > DEPOSIT_RECEIPT_MAX_BYTES
    ) {
      await file.body.cancel();
      throw new DepositMediaError('receipt_too_large', false);
    }
    const reader = file.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return Buffer.concat(chunks, size);
        size += chunk.value.length;
        if (size > DEPOSIT_RECEIPT_MAX_BYTES)
          throw new DepositMediaError('receipt_too_large', false);
        chunks.push(Buffer.from(chunk.value));
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async prompt(
    receiver: import('../../../shared/deposits/deposit-handoff').DepositReceiptReceiver,
    to: string,
  ) {
    const token = await this.token({
      mediaId: '',
      orgId: receiver.orgId ?? '',
      phoneNumberId: receiver.phoneNumberId,
      connectionId: receiver.connectionId,
      signupGeneration: receiver.signupGeneration ?? null,
    });
    if (!token) return;
    const phone = to.replace(/^\+/, '');
    if (!/^\d{7,16}$/.test(phone)) return;
    const body = phone.startsWith('20')
      ? 'من فضلك ردّ على رسالة طلب العربون الخاصة بالأوردر وابعت الإيصال في الرد.'
      : 'Please reply directly to the deposit request for the right order and attach your receipt.';
    await fetch(
      readMetaGraphConfig(this.config).baseUrl +
        '/' +
        receiver.phoneNumberId +
        '/messages',
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: phone,
          type: 'text',
          text: { body },
        }),
      },
    )
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
  }

  private async token(request: DepositMediaRequest) {
    if (!request.connectionId) {
      return request.phoneNumberId ===
        this.config.get<string>('WA_PHONE_NUMBER_ID')
        ? this.config.get<string>('WA_ACCESS_TOKEN')
        : undefined;
    }
    const connection = await this.connections.findLiveByPhoneNumberId(
      request.phoneNumberId,
    );
    if (
      connection?.id !== request.connectionId ||
      connection.orgId !== request.orgId ||
      connection.signupGeneration !== request.signupGeneration
    )
      return undefined;
    return readBusinessToken(
      connection,
      this.config.get<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY') ?? '',
    );
  }
}
