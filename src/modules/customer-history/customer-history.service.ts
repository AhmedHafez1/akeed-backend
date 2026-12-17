import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CustomerOrderOutcomesRepository } from '../../infrastructure/database/repositories/customer-order-outcomes.repository';
import { CUSTOMER_PHONE_HASH_KEY_VAR } from '../../shared/config/env-validation';
import {
  hashCustomerPhone,
  LOCAL_CUSTOMER_PHONE_HASH_KEY,
} from '../../shared/customers/customer-phone-hash';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { phoneRegion } from '../../shared/services/phone.service';
import {
  CUSTOMER_HISTORY_BATCH,
  CUSTOMER_HISTORY_BATCHES_PER_RUN,
} from './customer-history.constants';

export interface CustomerHistorySyncResult {
  recorded: number;
  refreshed: number;
  caughtUp: boolean;
}

/**
 * Keeps customer history current. Each run is safe to repeat: a row is added
 * once per confirmation and a refresh only rewrites what changed.
 */
@Injectable()
export class CustomerHistoryService {
  private readonly logger = new Logger(CustomerHistoryService.name);
  private readonly key: string;

  constructor(
    private readonly outcomes: CustomerOrderOutcomesRepository,
    config: ConfigService,
  ) {
    this.key =
      config.get<string>(CUSTOMER_PHONE_HASH_KEY_VAR)?.trim() ||
      LOCAL_CUSTOMER_PHONE_HASH_KEY;
  }

  async sync(): Promise<CustomerHistorySyncResult> {
    let recorded = 0;
    let caughtUp = false;
    for (let batch = 0; batch < CUSTOMER_HISTORY_BATCHES_PER_RUN; batch++) {
      const pending = await this.outcomes.findUnrecorded(
        CUSTOMER_HISTORY_BATCH,
      );
      const identities = pending.flatMap((row) => {
        const phoneHash = hashCustomerPhone(row.customerPhone, this.key);
        if (!phoneHash) return [];
        return [
          {
            verificationId: row.verificationId,
            phoneHash,
            phoneCountry: phoneRegion(row.customerPhone),
          },
        ];
      });
      recorded += await this.outcomes.insertMany(identities);
      if (pending.length < CUSTOMER_HISTORY_BATCH) {
        caughtUp = true;
        break;
      }
    }
    const refreshed = await this.outcomes.refreshRecent();
    this.logger.log(
      buildBackendLog(CustomerHistoryService.name, {
        action: 'customer-history-sync',
        outcome: 'success',
        recorded,
        refreshed,
        caughtUp,
      }),
    );
    return { recorded, refreshed, caughtUp };
  }
}
