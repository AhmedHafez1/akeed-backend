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
 * and the other pending states). `delivered` only means the WhatsApp message
 * arrived. Only `confirmed` records customer confirmation.
 */
const OUTCOME_BUCKET = sql`CASE
  WHEN c.status = 'confirmed' THEN 'confirmed'
  WHEN c.status = 'no_reply' THEN 'no_reply'
  WHEN c.status = 'no_whatsapp' THEN 'no_whatsapp'
  WHEN c.status = 'canceled' THEN CASE
    WHEN c.cancellation_source = 'customer' THEN 'canceled_by_customer'
    WHEN c.cancellation_source IN ('automatic_no_reply', 'merchant_no_reply', 'automatic_deposit_overdue') THEN 'no_reply'
    WHEN c.cancellation_source = 'merchant_no_whatsapp' THEN 'no_whatsapp'
    ELSE 'canceled_other'
  END
END`;

/**
 * The counters a phone's history has, in the archive's column order. The
 * archive fold and the history read both build their columns from this list.
 */
export const PHONE_HISTORY_COUNTER_NAMES = [
  'orders',
  'confirmed',
  'canceled_by_customer',
  'canceled_other',
  'no_reply',
  'no_whatsapp',
  'shipped',
  'stores',
] as const;

export type PhoneHistoryCounter = (typeof PHONE_HISTORY_COUNTER_NAMES)[number];
export type PhoneHistoryCounts = Record<PhoneHistoryCounter, number>;

/** Applies `each` to every counter name and joins the results with commas. */
function eachCounter(each: (name: SQL) => SQL): SQL {
  return sql.join(
    PHONE_HISTORY_COUNTER_NAMES.map((name) => each(sql.raw(name))),
    sql`, `,
  );
}

/**
 * Live customer history rows that count, aliased `x` with their `bucket`:
 * real orders only (an order marked as a test after it was recorded drops out)
 * and only outcomes that say something about the customer. `where` filters
 * `customer_order_outcomes c`. The archive fold and the history read both
 * read through this, so live and archived counts are always the same mapping.
 */
function countedOutcomeRows(where: SQL): SQL {
  return sql`(
    SELECT c.phone_hash, c.phone_country, c.integration_id, c.shipped_at,
      c.order_created_at,
      date_trunc('month', c.order_created_at AT TIME ZONE 'UTC')::date AS month,
      ${OUTCOME_BUCKET} AS bucket
    FROM customer_order_outcomes c
    JOIN orders o ON o.id = c.order_id AND o.org_id = c.org_id
    WHERE ${where}
      AND o.is_test = false
      AND o.external_order_id NOT LIKE 'akeed-test-%'
  ) x
  WHERE x.bucket IS NOT NULL`;
}

/**
 * One value per counter over `countedOutcomeRows`, in
 * `PHONE_HISTORY_COUNTER_NAMES` order. `stores` counts distinct stores.
 */
const PHONE_HISTORY_COUNTERS = sql`
  count(*)::int AS orders,
  (count(*) FILTER (WHERE x.bucket = 'confirmed'))::int AS confirmed,
  (count(*) FILTER (WHERE x.bucket = 'canceled_by_customer'))::int AS canceled_by_customer,
  (count(*) FILTER (WHERE x.bucket = 'canceled_other'))::int AS canceled_other,
  (count(*) FILTER (WHERE x.bucket = 'no_reply'))::int AS no_reply,
  (count(*) FILTER (WHERE x.bucket = 'no_whatsapp'))::int AS no_whatsapp,
  (count(*) FILTER (WHERE x.shipped_at IS NOT NULL))::int AS shipped,
  count(DISTINCT x.integration_id)::int AS stores`;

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
      phone_hash, phone_country, ${eachCounter((name) => name)},
      first_seen_month, last_seen_month
    )
    SELECT x.phone_hash,
      (array_agg(x.phone_country ORDER BY x.order_created_at DESC)
        FILTER (WHERE x.phone_country IS NOT NULL))[1],
      ${PHONE_HISTORY_COUNTERS},
      min(x.month),
      max(x.month)
    FROM ${countedOutcomeRows(sql`c.order_id IN (${storeOrders})`)}
    GROUP BY x.phone_hash
    ON CONFLICT (phone_hash) DO UPDATE SET
      phone_country = COALESCE(a.phone_country, EXCLUDED.phone_country),
      ${eachCounter((name) => sql`${name} = a.${name} + EXCLUDED.${name}`)},
      first_seen_month = LEAST(a.first_seen_month, EXCLUDED.first_seen_month),
      last_seen_month = GREATEST(a.last_seen_month, EXCLUDED.last_seen_month),
      updated_at = now()`;
}

/** The most phones one history read takes: an orders-list page and margin. */
export const PHONE_HISTORY_BATCH_MAX = 200;

/**
 * Each phone's counts across installed stores (`customer_order_outcomes`) and
 * deleted ones (`customer_phone_archive`), one row per distinct hash, zeros
 * when nothing is known. A deleted store's live rows go in the transaction
 * that archives them, so nothing is counted twice. `excludeOrgId` leaves out
 * that org's live rows; the archive never holds a live org's rows.
 */
export function phoneHistorySql(
  phoneHashes: string[],
  excludeOrgId?: string,
): SQL {
  const hashes = sql.join(
    phoneHashes.map((hash) => sql`${hash}`),
    sql`, `,
  );
  const liveWhere = excludeOrgId
    ? sql`c.phone_hash IN (${hashes}) AND c.org_id <> ${excludeOrgId}::uuid`
    : sql`c.phone_hash IN (${hashes})`;
  return sql`
    WITH input AS (
      SELECT DISTINCT unnest(ARRAY[${hashes}]::text[]) AS phone_hash
    ),
    live AS (
      SELECT x.phone_hash, ${PHONE_HISTORY_COUNTERS}
      FROM ${countedOutcomeRows(liveWhere)}
      GROUP BY x.phone_hash
    )
    SELECT i.phone_hash,
      ${eachCounter((name) => sql`(COALESCE(l.${name}, 0) + COALESCE(a.${name}, 0))::int AS ${name}`)}
    FROM input i
    LEFT JOIN live l ON l.phone_hash = i.phone_hash
    LEFT JOIN customer_phone_archive a ON a.phone_hash = i.phone_hash`;
}

export interface HistoryOrder {
  orderId: string;
  phoneHash: string;
}

/**
 * Anchor each cutoff to the requesting org's order, including held orders.
 * Aggregate before joining the archive so its timeless totals are added once.
 */
export function orderHistorySql(orgId: string, orders: HistoryOrder[]): SQL {
  const values = orders.map(
    ({ orderId, phoneHash }) => sql`(${orderId}::uuid, ${phoneHash}::text)`,
  );
  return sql`
    WITH input(order_id, phone_hash) AS (VALUES ${sql.join(values, sql`, `)}),
    anchors AS (
      SELECT i.order_id, i.phone_hash, o.org_id, o.created_at - interval '24 hours' AS cutoff
      FROM input i
      JOIN orders o ON o.id = i.order_id AND o.org_id = ${orgId}::uuid
      WHERE o.is_test = false AND o.external_order_id NOT LIKE 'akeed-test-%'
    ),
    eligible AS (
      SELECT a.order_id, c.org_id = a.org_id AS own, c.integration_id,
        ${OUTCOME_BUCKET} AS bucket
      FROM anchors a
      JOIN customer_order_outcomes c ON c.phone_hash = a.phone_hash
        AND c.order_created_at <= a.cutoff AND c.order_id <> a.order_id
      JOIN orders o ON o.id = c.order_id AND o.org_id = c.org_id
      WHERE o.is_test = false AND o.external_order_id NOT LIKE 'akeed-test-%'
    ),
    live AS (
      SELECT order_id,
        count(*) FILTER (WHERE own AND bucket = 'confirmed')::int AS confirmed,
        count(*) FILTER (WHERE own AND bucket = 'canceled_by_customer')::int AS refused,
        count(*) FILTER (WHERE own AND bucket = 'no_reply')::int AS no_reply,
        count(*) FILTER (WHERE NOT own AND bucket = 'confirmed')::int AS other_confirmed,
        count(*) FILTER (WHERE NOT own AND bucket = 'canceled_by_customer')::int AS other_refused,
        count(*) FILTER (WHERE NOT own AND bucket = 'no_reply')::int AS other_no_reply,
        count(DISTINCT integration_id) FILTER (WHERE NOT own)::int AS other_stores
      FROM eligible
      WHERE bucket IN ('confirmed', 'canceled_by_customer', 'no_reply')
      GROUP BY order_id
    )
    SELECT a.order_id, coalesce(l.confirmed, 0) AS confirmed,
      coalesce(l.refused, 0) AS refused, coalesce(l.no_reply, 0) AS no_reply,
      coalesce(l.other_confirmed, 0) + coalesce(h.confirmed, 0) AS other_confirmed,
      coalesce(l.other_refused, 0) + coalesce(h.canceled_by_customer, 0) AS other_refused,
      coalesce(l.other_no_reply, 0) + coalesce(h.no_reply, 0) AS other_no_reply,
      coalesce(l.other_stores, 0) + coalesce(h.stores, 0) AS other_stores
    FROM anchors a
    LEFT JOIN live l ON l.order_id = a.order_id
    LEFT JOIN customer_phone_archive h ON h.phone_hash = a.phone_hash`;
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
