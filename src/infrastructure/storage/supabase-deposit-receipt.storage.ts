import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DepositReceiptStorage } from '../../shared/ports/deposit-receipt-storage.port';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const DEPOSIT_RECEIPT_BUCKET = 'deposit-receipts';

@Injectable()
export class SupabaseDepositReceiptStorage implements DepositReceiptStorage {
  private client?: SupabaseClient;

  constructor(private readonly config: ConfigService) {}

  async put(id: string, bytes: Buffer, contentType: string) {
    const { error } = await (
      await this.bucket()
    ).upload(id, bytes, {
      contentType,
      upsert: true,
      cacheControl: '0',
    });
    if (error) throw new Error('receipt_storage_upload_failed');
  }

  async sign(id: string, contentType: string, expiresIn: number) {
    const { data, error } = await (
      await this.bucket()
    ).createSignedUrl(
      id,
      expiresIn,
      contentType === 'application/pdf'
        ? { download: 'receipt.pdf' }
        : undefined,
    );
    if (error || !data?.signedUrl)
      throw new Error('receipt_storage_sign_failed');
    return data.signedUrl;
  }

  async remove(id: string) {
    const { error } = await (await this.bucket()).remove([id]);
    if (error) throw new Error('receipt_storage_delete_failed');
  }

  private async bucket() {
    this.client ??= createClient(
      this.config.getOrThrow<string>('SUPABASE_URL'),
      this.config.getOrThrow<string>('SUPABASE_SERVICE_ROLE_KEY'),
      {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            fetch(input, { ...init, signal: AbortSignal.timeout(15_000) }),
        },
      },
    );
    const storage = this.client.storage;
    const { data, error } = await storage.getBucket(DEPOSIT_RECEIPT_BUCKET);
    if (error || data?.public !== false)
      throw new Error('receipt_storage_private_bucket_required');
    return storage.from(DEPOSIT_RECEIPT_BUCKET);
  }
}
