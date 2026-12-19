import { Inject, Injectable } from '@nestjs/common';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  deletePhoneArchiveRows,
  orderHistorySql,
  type HistoryOrder,
  PHONE_HISTORY_BATCH_MAX,
  PHONE_HISTORY_COUNTER_NAMES,
  phoneHistorySql,
  type PhoneHistoryCounts,
} from './customer-phone-archive.sql';

import {
  addOtherStores,
  type CustomerHistory,
} from '../../../shared/verification/customer-history';

@Injectable()
export class CustomerPhoneArchiveRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findOrderHistory(
    orgId: string,
    orders: HistoryOrder[],
  ): Promise<Map<string, CustomerHistory>> {
    if (!orders.length) return new Map();
    if (orders.length > PHONE_HISTORY_BATCH_MAX)
      throw new RangeError('History page too large');
    const rows = await this.db.execute<{
      order_id: string;
      confirmed: number;
      refused: number;
      no_reply: number;
      other_confirmed: number;
      other_refused: number;
      other_no_reply: number;
      other_stores: number;
    }>(orderHistorySql(orgId, orders));
    return new Map(
      Array.from(rows, (row) => [
        row.order_id,
        addOtherStores(
          {
            confirmed: row.confirmed,
            refused: row.refused,
            no_reply: row.no_reply,
          },
          {
            confirmed: row.other_confirmed,
            refused: row.other_refused,
            no_reply: row.other_no_reply,
            other_stores: row.other_stores,
          },
        ),
      ]),
    );
  }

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
