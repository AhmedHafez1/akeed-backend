import { Injectable, Logger } from '@nestjs/common';
import {
  type CustomerPhoneExclusion,
  CustomerPhoneExclusionsRepository,
} from '../../infrastructure/database/repositories/customer-phone-exclusions.repository';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { CUSTOMER_PHONE_EXCLUSIONS_BATCH } from './customer-history.constants';

export interface CustomerPhoneExclusionsResult {
  stores: number;
  phones: number;
}

/** The only error a failed refresh reports: it never carries a phone. */
export class CustomerPhoneExclusionsRefreshError extends Error {
  constructor() {
    super('Customer phone exclusions refresh failed');
    this.name = 'CustomerPhoneExclusionsRefreshError';
  }
}

/**
 * Adds every store's WhatsApp and shop phone, as a hash, to the numbers that
 * never count in another store's customer history. Safe to repeat: a known
 * hash is only marked as seen again, and none is ever removed, so a number a
 * merchant changed away from stays excluded.
 */
@Injectable()
export class CustomerPhoneExclusionsService {
  private readonly logger = new Logger(CustomerPhoneExclusionsService.name);

  constructor(
    private readonly exclusions: CustomerPhoneExclusionsRepository,
    private readonly hasher: CustomerPhoneHasher,
  ) {}

  async refresh(): Promise<CustomerPhoneExclusionsResult> {
    const seen = new Set<string>();
    let stores = 0;
    let afterId: string | null = null;
    try {
      for (;;) {
        const page = await this.exclusions.listIntegrationPhones(
          afterId,
          CUSTOMER_PHONE_EXCLUSIONS_BATCH,
        );
        if (page.length === 0) break;
        stores += page.length;
        afterId = page[page.length - 1].id;
        const rows: CustomerPhoneExclusion[] = [];
        for (const store of page)
          for (const [phone, source] of [
            [store.merchantWhatsappPhone, 'merchant_whatsapp_phone'],
            [store.shopPhone, 'shop_phone'],
          ] as const) {
            const phoneHash = this.hasher.hash(phone);
            if (!phoneHash || seen.has(phoneHash)) continue;
            seen.add(phoneHash);
            rows.push({ phoneHash, source });
          }
        await this.exclusions.upsert(rows);
        if (page.length < CUSTOMER_PHONE_EXCLUSIONS_BATCH) break;
      }
    } catch (error) {
      // Only the error's class: a driver message could quote a value.
      this.logger.error(
        buildBackendLog(CustomerPhoneExclusionsService.name, {
          action: 'customer-phone-exclusions-refresh',
          outcome: 'failure',
          errorCode: 'refresh_failed',
          errorName: error instanceof Error ? error.name : 'Unknown',
          stores,
        }),
      );
      throw new CustomerPhoneExclusionsRefreshError();
    }
    this.logger.log(
      buildBackendLog(CustomerPhoneExclusionsService.name, {
        action: 'customer-phone-exclusions-refresh',
        outcome: 'success',
        stores,
        phones: seen.size,
      }),
    );
    return { stores, phones: seen.size };
  }
}
