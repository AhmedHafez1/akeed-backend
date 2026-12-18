import { Inject, Injectable } from '@nestjs/common';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { deletePhoneArchiveRows } from './customer-phone-archive.sql';

/**
 * Hashed per-phone counts kept after a store is deleted. Written only by the
 * store deletions (`archiveStoreCustomerHistory`); read by nothing yet.
 */
@Injectable()
export class CustomerPhoneArchiveRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** A customer's erasure request: their archive rows go entirely. */
  deleteByPhoneHashes(phoneHashes: string[]): Promise<number> {
    return deletePhoneArchiveRows(this.db, phoneHashes);
  }
}
