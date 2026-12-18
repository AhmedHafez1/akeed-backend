import { Inject, Injectable } from '@nestjs/common';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  deletePhoneArchiveRows,
  PHONE_HISTORY_BATCH_MAX,
  PHONE_HISTORY_COUNTER_NAMES,
  phoneHistorySql,
  type PhoneHistoryCounts,
} from './customer-phone-archive.sql';

/**
 * Hashed per-phone counts kept after a store is deleted. Written only by the
 * store deletions (`archiveStoreCustomerHistory`). No merchant request reads
 * it yet.
 */
@Injectable()
export class CustomerPhoneArchiveRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** A customer's erasure request: their archive rows go entirely. */
  deleteByPhoneHashes(phoneHashes: string[]): Promise<number> {
    return deletePhoneArchiveRows(this.db, phoneHashes);
  }

  /**
   * Each phone's history across installed and deleted stores, keyed by hash;
   * every hash asked for is in the result, with zeros when nothing is known.
   * `excludeOrgId` leaves out that org's own orders, for "other stores" only.
   * Test orders never count. Live rows for orders younger than
   * `CUSTOMER_OUTCOME_REFRESH_DAYS` can still change on the next refresh, and
   * orders the five-minute sync has not reached are not counted yet; archived
   * counts are frozen when the store is deleted.
   */
  async findPhoneHistory(
    phoneHashes: string[],
    options: { excludeOrgId?: string } = {},
  ): Promise<Map<string, PhoneHistoryCounts>> {
    const unique = [...new Set(phoneHashes)];
    if (unique.length === 0) return new Map();
    if (unique.length > PHONE_HISTORY_BATCH_MAX)
      throw new RangeError(
        `findPhoneHistory takes at most ${PHONE_HISTORY_BATCH_MAX} phones`,
      );
    const rows = await this.db.execute<
      { phone_hash: string } & Record<keyof PhoneHistoryCounts, number>
    >(phoneHistorySql(unique, options.excludeOrgId));
    return new Map(
      Array.from(rows, (row) => [
        row.phone_hash,
        Object.fromEntries(
          PHONE_HISTORY_COUNTER_NAMES.map((name) => [name, Number(row[name])]),
        ) as PhoneHistoryCounts,
      ]),
    );
  }
}
