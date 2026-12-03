import { Inject, Injectable } from '@nestjs/common';
import { DepositReceiptsRepository } from '../../infrastructure/database/repositories/deposit-receipts.repository';
import {
  DEPOSIT_RECEIPT_STORAGE,
  type DepositReceiptStorage,
} from '../../shared/ports/deposit-receipt-storage.port';
import { DEPOSIT_RECEIPT_MAX_BYTES } from '../../shared/deposits/deposit-handoff';
import {
  DepositMediaError,
  MESSAGING_PORT,
  type MessagingPort,
} from '../../shared/ports/messaging.port';
import { prepareDepositReceipt } from './deposit-receipt-content';

@Injectable()
export class DepositReceiptService {
  constructor(
    private readonly receipts: DepositReceiptsRepository,
    @Inject(DEPOSIT_RECEIPT_STORAGE)
    private readonly storage: DepositReceiptStorage,
    @Inject(MESSAGING_PORT) private readonly messaging: MessagingPort,
  ) {}

  async fetch(id: string) {
    const receipt = await this.receipts.claim(id);
    if (!receipt) return;
    try {
      if ((receipt.declared_size ?? 0) > DEPOSIT_RECEIPT_MAX_BYTES)
        throw new DepositMediaError('receipt_too_large', false);
      if (!this.messaging.downloadDepositMedia)
        throw new DepositMediaError('media_unavailable', false);
      const raw = await this.messaging.downloadDepositMedia({
        mediaId: receipt.media_id,
        orgId: receipt.org_id,
        phoneNumberId: receipt.sender_phone_number_id,
        connectionId: receipt.sender_connection_id,
        signupGeneration: receipt.sender_connection_generation,
      });
      const clean = await prepareDepositReceipt(raw);
      await this.storage.put(id, clean.bytes, clean.type);
      if (!(await this.receipts.saved(receipt, clean.type)))
        await this.receipts.queueDeletion(id);
    } catch (error) {
      const code =
        error instanceof DepositMediaError ? error.code : 'receipt_save_failed';
      const retry = !(error instanceof DepositMediaError) || error.retryable;
      await this.receipts.failed(
        receipt,
        code,
        retry && receipt.attempts < 4
          ? 15_000 * 2 ** (receipt.attempts - 1)
          : null,
      );
    }
  }

  async cleanup() {
    await this.receipts.expire();
    for (const { receipt_id: id } of await this.receipts.deletions()) {
      try {
        await this.storage.remove(id);
        await this.receipts.finishDeletion(id, true);
      } catch {
        await this.receipts.finishDeletion(id, false);
      }
    }
  }
}
