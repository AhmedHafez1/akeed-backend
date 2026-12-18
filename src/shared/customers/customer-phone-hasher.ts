import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CUSTOMER_PHONE_HASH_KEY_VAR } from '../config/env-validation';
import {
  hashCustomerPhone,
  LOCAL_CUSTOMER_PHONE_HASH_KEY,
} from './customer-phone-hash';

/**
 * Hashes phones with the deployment's `CUSTOMER_PHONE_HASH_KEY`, resolved the
 * same way the customer history sync resolves it. The key must never change.
 */
@Injectable()
export class CustomerPhoneHasher {
  private readonly key: string;

  constructor(config: ConfigService) {
    this.key =
      config.get<string>(CUSTOMER_PHONE_HASH_KEY_VAR)?.trim() ||
      LOCAL_CUSTOMER_PHONE_HASH_KEY;
  }

  hash(phone: string | null | undefined): string | null {
    return hashCustomerPhone(phone, this.key);
  }

  /** Each distinct hash of the phones that have digits. */
  hashAll(phones: ReadonlyArray<string | null | undefined>): string[] {
    return [
      ...new Set(
        phones.flatMap((phone) => {
          const hashed = this.hash(phone);
          return hashed ? [hashed] : [];
        }),
      ),
    ];
  }
}
