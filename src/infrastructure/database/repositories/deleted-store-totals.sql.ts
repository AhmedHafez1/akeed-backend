import { sql, type SQL } from 'drizzle-orm';
import { SYNTHETIC_TEST_ORDER_ID_PREFIX } from '../../../shared/commerce/synthetic-order';

/**
 * Records the real orders (and customer confirmations) of a store about to be
 * deleted, so the public totals keep them. Run inside the deleting
 * transaction, before verifications and orders go. `storeOrders` selects the
 * store's order ids. Writes nothing when the store has no real orders, so a
 * rerun of a finished deletion adds nothing.
 */
export function recordDeletedStoreOrderTotals(storeOrders: SQL): SQL {
  return sql`
    INSERT INTO deleted_store_order_totals (orders_count, confirmed_count)
    SELECT
      count(*)::int,
      (count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM verifications counted_v
        WHERE counted_v.order_id = counted.id
          AND counted_v.confirmed_at IS NOT NULL
          AND counted_v.confirmation_source IS DISTINCT FROM 'merchant_manual'
      )))::int
    FROM orders counted
    WHERE counted.id IN (${storeOrders})
      AND counted.is_test = false
      AND counted.external_order_id NOT LIKE ${`${SYNTHETIC_TEST_ORDER_ID_PREFIX}%`}
    HAVING count(*) > 0`;
}

/** Orders of deleted stores, to add to a live count. */
export const deletedStoreOrdersSum = sql`COALESCE((SELECT sum(orders_count) FROM deleted_store_order_totals), 0)`;

/** Customer confirmations of deleted stores, to add to a live count. */
export const deletedStoreConfirmationsSum = sql`COALESCE((SELECT sum(confirmed_count) FROM deleted_store_order_totals), 0)`;
