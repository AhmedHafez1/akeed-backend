import { sql, type SQL } from 'drizzle-orm';
import { phoneRegion } from '../../../shared/services/phone.service';
import type { CustomerPhoneHasher } from '../../../shared/customers/customer-phone-hasher';
import type { DrizzleDB } from '../database.provider';
import {
  insertOutcomesSql,
  RECORDED_ORDER,
} from './customer-order-outcomes.repository';

type Executor = Pick<DrizzleDB, 'execute'>;

/** Rows inserted per statement when recording what the sync had not reached. */
const RECORD_CHUNK = 500;

/**
 * The counter an outcome row adds to, or null when it says nothing about the
 * customer (failed, blocked, on hold, sent, read, awaiting deposit, expired
 * and the other pending states). `delivered` counts as confirmed as well.
 */
const OUTCOME_BUCKET = sql`CASE
  WHEN c.status IN ('confirmed', 'delivered') THEN 'confirmed'
  WHEN c.status = 'no_reply' THEN 'no_reply'
  WHEN c.status = 'no_whatsapp' THEN 'no_whatsapp'
  WHEN c.status = 'canceled' THEN CASE
    WHEN c.cancellation_source = 'customer' THEN 'canceled_by_customer'
    WHEN c.cancellation_source IN ('automatic_no_reply', 'merchant_no_reply') THEN 'no_reply'
    WHEN c.cancellation_source = 'merchant_no_whatsapp' THEN 'no_whatsapp'
    ELSE 'canceled_other'
  END
END`;

/**
 * Adds a store's customer history to the phone archive, one row per phone,
 * adding to what is already there (`stores` goes up by the stores that
 * contributed). Test orders never count. `storeOrders` selects the store's
 * order ids. A store with no history writes nothing, so a rerun of a finished
 * deletion adds nothing. Run inside the deleting transaction, before the
 * orders and confirmations go.
 */
export function foldStoreIntoPhoneArchive(storeOrders: SQL): SQL {
  return sql`
    INSERT INTO customer_phone_archive AS a (
      phone_hash, phone_country, orders, confirmed, canceled_by_customer,
      canceled_other, no_reply, no_whatsapp, delivered, stores,
      first_seen_month, last_seen_month
    )
    SELECT x.phone_hash,
      (array_agg(x.phone_country ORDER BY x.order_created_at DESC)
        FILTER (WHERE x.phone_country IS NOT NULL))[1],
      count(*)::int,
      (count(*) FILTER (WHERE x.bucket = 'confirmed'))::int,
      (count(*) FILTER (WHERE x.bucket = 'canceled_by_customer'))::int,
      (count(*) FILTER (WHERE x.bucket = 'canceled_other'))::int,
      (count(*) FILTER (WHERE x.bucket = 'no_reply'))::int,
      (count(*) FILTER (WHERE x.bucket = 'no_whatsapp'))::int,
      (count(*) FILTER (WHERE x.status = 'delivered'))::int,
      count(DISTINCT x.integration_id)::int,
      min(x.month),
      max(x.month)
    FROM (
      SELECT c.phone_hash, c.phone_country, c.integration_id, c.status,
        c.order_created_at,
        date_trunc('month', c.order_created_at AT TIME ZONE 'UTC')::date AS month,
        ${OUTCOME_BUCKET} AS bucket
      FROM customer_order_outcomes c
      JOIN orders o ON o.id = c.order_id AND o.org_id = c.org_id
      WHERE c.order_id IN (${storeOrders})
        AND o.is_test = false
        AND o.external_order_id NOT LIKE 'akeed-test-%'
    ) x
    WHERE x.bucket IS NOT NULL
    GROUP BY x.phone_hash
    ON CONFLICT (phone_hash) DO UPDATE SET
      phone_country = COALESCE(a.phone_country, EXCLUDED.phone_country),
      orders = a.orders + EXCLUDED.orders,
      confirmed = a.confirmed + EXCLUDED.confirmed,
      canceled_by_customer = a.canceled_by_customer + EXCLUDED.canceled_by_customer,
      canceled_other = a.canceled_other + EXCLUDED.canceled_other,
      no_reply = a.no_reply + EXCLUDED.no_reply,
      no_whatsapp = a.no_whatsapp + EXCLUDED.no_whatsapp,
      delivered = a.delivered + EXCLUDED.delivered,
      stores = a.stores + EXCLUDED.stores,
      first_seen_month = LEAST(a.first_seen_month, EXCLUDED.first_seen_month),
      last_seen_month = GREATEST(a.last_seen_month, EXCLUDED.last_seen_month),
      updated_at = now()`;
}

/**
 * Records the store's real orders the five-minute sync has not reached yet,
 * so the fold sees every order. Hashing needs the app key, so it happens here
 * and not in SQL.
 */
async function recordUnreachedOutcomes(
  tx: Executor,
  storeOrders: SQL,
  hasher: CustomerPhoneHasher,
): Promise<void> {
  const pending = Array.from(
    await tx.execute<{ verification_id: string; customer_phone: string }>(sql`
      SELECT v.id AS verification_id, o.customer_phone
      FROM verifications v
      JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
      WHERE o.id IN (${storeOrders})
        AND ${RECORDED_ORDER}
        AND NOT EXISTS (
          SELECT 1 FROM customer_order_outcomes c WHERE c.verification_id = v.id
        )`),
  );
  const identities = pending.flatMap((row) => {
    const phoneHash = hasher.hash(row.customer_phone);
    return phoneHash
      ? [
          {
            verificationId: row.verification_id,
            phoneHash,
            phoneCountry: phoneRegion(row.customer_phone),
          },
        ]
      : [];
  });
  for (let start = 0; start < identities.length; start += RECORD_CHUNK)
    await tx.execute(
      insertOutcomesSql(identities.slice(start, start + RECORD_CHUNK)),
    );
}

/**
 * What both store deletions call: record what the sync has not reached, then
 * fold the store into the archive. Same transaction as the delete, so an
 * aborted delete leaves the archive unchanged.
 */
export async function archiveStoreCustomerHistory(
  tx: Executor,
  storeOrders: SQL,
  hasher: CustomerPhoneHasher,
): Promise<void> {
  await recordUnreachedOutcomes(tx, storeOrders, hasher);
  await tx.execute(foldStoreIntoPhoneArchive(storeOrders));
}

/** Removes these phones' archive rows entirely, across all stores. */
export async function deletePhoneArchiveRows(
  tx: Executor,
  phoneHashes: string[],
): Promise<number> {
  if (phoneHashes.length === 0) return 0;
  const rows = await tx.execute(sql`
    DELETE FROM customer_phone_archive
    WHERE phone_hash IN (${sql.join(
      phoneHashes.map((hash) => sql`${hash}`),
      sql`, `,
    )})
    RETURNING 1`);
  return rows.length;
}
