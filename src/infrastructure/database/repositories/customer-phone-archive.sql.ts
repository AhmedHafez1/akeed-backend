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
export const OUTCOME_BUCKET = sql`CASE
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
function eachCounter(
  each: (name: SQL, counter: PhoneHistoryCounter) => SQL,
): SQL {
  return sql.join(
    PHONE_HISTORY_COUNTER_NAMES.map((name) => each(sql.raw(name), name)),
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
      c.order_id, c.order_created_at,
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

/** Real orders a store needs before it counts in other stores' history. */
export const NETWORK_MIN_STORE_ORDERS = 20;

/** Latest outcomes per phone that one store adds to other stores' history. */
export const NETWORK_OUTCOMES_PER_STORE = 3;

/**
 * The archive's network counters, and the history counter each one stands
 * for. Other stores only see confirmed, refused and no-reply outcomes.
 */
const NETWORK_COUNTERS = [
  ['net_orders', 'orders'],
  ['net_confirmed', 'confirmed'],
  ['net_refused', 'canceled_by_customer'],
  ['net_no_reply', 'no_reply'],
  ['net_stores', 'stores'],
] as const satisfies ReadonlyArray<readonly [string, PhoneHistoryCounter]>;

/** One value per network counter over `networkContributions` rows `n`. */
const NETWORK_COUNTER_VALUES = sql`
  count(*)::int AS net_orders,
  (count(*) FILTER (WHERE n.bucket = 'confirmed'))::int AS net_confirmed,
  (count(*) FILTER (WHERE n.bucket = 'canceled_by_customer'))::int AS net_refused,
  (count(*) FILTER (WHERE n.bucket = 'no_reply'))::int AS net_no_reply,
  count(DISTINCT n.integration_id)::int AS net_stores`;

/** True when the phone `hash` is a merchant's own number. */
function excludedPhone(hash: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM customer_phone_exclusions e WHERE e.phone_hash = ${hash})`;
}

/**
 * What other stores may see, the one rule live history and the archive fold
 * share. `rows` selects `partition_key, phone_hash, integration_id, order_id,
 * order_created_at, bucket`, already cut off where the read needs it. Kept:
 * outcomes that are not a merchant's own number, from stores staff have not
 * excluded that have at least `NETWORK_MIN_STORE_ORDERS` real orders, and of
 * those only each store's latest `NETWORK_OUTCOMES_PER_STORE` confirmed,
 * refused or no-reply outcomes per `partition_key`. Order id breaks ties.
 */
function networkContributions(rows: SQL): SQL {
  return sql`(
    WITH net_rows AS (
      SELECT r.partition_key, r.phone_hash, r.integration_id, r.order_id,
        r.order_created_at, r.bucket
      FROM (${rows}) r
      WHERE r.bucket IN ('confirmed', 'canceled_by_customer', 'no_reply')
        AND NOT ${excludedPhone(sql`r.phone_hash`)}
    ),
    net_eligible_stores AS (
      SELECT i.id
      FROM integrations i
      WHERE i.id IN (SELECT DISTINCT integration_id FROM net_rows)
        AND i.network_excluded = false
        AND (
          SELECT count(*) FROM (
            SELECT 1 FROM orders ro
            WHERE ro.integration_id = i.id
              AND ro.is_test = false
              AND ro.external_order_id NOT LIKE 'akeed-test-%'
            LIMIT ${NETWORK_MIN_STORE_ORDERS}
          ) enough
        ) >= ${NETWORK_MIN_STORE_ORDERS}
    ),
    net_ranked AS (
      SELECT q.*, row_number() OVER (
        PARTITION BY q.partition_key, q.integration_id
        ORDER BY q.order_created_at DESC, q.order_id DESC
      ) AS net_rank
      FROM net_rows q
      JOIN net_eligible_stores s ON s.id = q.integration_id
    )
    SELECT * FROM net_ranked WHERE net_rank <= ${NETWORK_OUTCOMES_PER_STORE}
  ) n`;
}

/** Network counters per phone over counted outcome rows matching `where`. */
function networkByPhone(where: SQL): SQL {
  return sql`
    SELECT n.partition_key AS phone_hash, ${NETWORK_COUNTER_VALUES}
    FROM ${networkContributions(
      sql`SELECT x.phone_hash AS partition_key, x.phone_hash, x.integration_id,
        x.order_id, x.order_created_at, x.bucket
      FROM ${countedOutcomeRows(where)}`,
    )}
    GROUP BY n.partition_key`;
}

/**
 * Adds a store's customer history to the phone archive, one row per phone,
 * adding to what is already there (`stores` goes up by the stores that
 * contributed). The full counters keep everything; the `net_*` counters add
 * only what `networkContributions` lets other stores see, decided while the
 * store's orders still exist. Test orders never count. `storeOrders` selects
 * the store's order ids. One statement writes both sets, and a store with no
 * history writes nothing, so a rerun of a finished deletion adds to neither.
 * Run inside the deleting transaction, before the orders, confirmations and
 * integration go.
 */
export function foldStoreIntoPhoneArchive(storeOrders: SQL): SQL {
  const where = sql`c.order_id IN (${storeOrders})`;
  const netNames = NETWORK_COUNTERS.map(([net]) => sql.raw(net));
  return sql`
    INSERT INTO customer_phone_archive AS a (
      phone_hash, phone_country, ${eachCounter((name) => name)},
      ${sql.join(netNames, sql`, `)},
      first_seen_month, last_seen_month
    )
    SELECT f.phone_hash, f.phone_country,
      ${eachCounter((name) => sql`f.${name}`)},
      ${sql.join(
        netNames.map((name) => sql`COALESCE(n.${name}, 0)`),
        sql`, `,
      )},
      f.first_seen_month, f.last_seen_month
    FROM (
      SELECT x.phone_hash,
        (array_agg(x.phone_country ORDER BY x.order_created_at DESC)
          FILTER (WHERE x.phone_country IS NOT NULL))[1] AS phone_country,
        ${PHONE_HISTORY_COUNTERS},
        min(x.month) AS first_seen_month,
        max(x.month) AS last_seen_month
      FROM ${countedOutcomeRows(where)}
      GROUP BY x.phone_hash
    ) f
    LEFT JOIN (${networkByPhone(where)}) n ON n.phone_hash = f.phone_hash
    ON CONFLICT (phone_hash) DO UPDATE SET
      phone_country = COALESCE(a.phone_country, EXCLUDED.phone_country),
      ${eachCounter((name) => sql`${name} = a.${name} + EXCLUDED.${name}`)},
      ${sql.join(
        netNames.map((name) => sql`${name} = a.${name} + EXCLUDED.${name}`),
        sql`, `,
      )},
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
 * that archives them, so nothing is counted twice.
 *
 * With `excludeOrgId`, this is what another store sees: that org's live rows
 * are left out, and everything else is what `networkContributions` allows,
 * live and archived (`net_*`), so `canceled_other`, `no_whatsapp` and
 * `shipped` are zero. A merchant's own number reads as zeros. The archive
 * never holds a live org's rows.
 */
export function phoneHistorySql(
  phoneHashes: string[],
  excludeOrgId?: string,
): SQL {
  const hashes = sql.join(
    phoneHashes.map((hash) => sql`${hash}`),
    sql`, `,
  );
  if (excludeOrgId) {
    const network = new Map<PhoneHistoryCounter, string>(
      NETWORK_COUNTERS.map(([net, name]) => [name, net]),
    );
    return sql`
      WITH input AS (
        SELECT DISTINCT unnest(ARRAY[${hashes}]::text[]) AS phone_hash
      ),
      live AS (${networkByPhone(
        sql`c.phone_hash IN (${hashes}) AND c.org_id <> ${excludeOrgId}::uuid`,
      )})
      SELECT i.phone_hash,
        ${eachCounter((name, counter) => {
          const net = network.get(counter);
          if (!net) return sql`0 AS ${name}`;
          const column = sql.raw(net);
          return sql`(COALESCE(l.${column}, 0) + COALESCE(a.${column}, 0))::int AS ${name}`;
        })}
      FROM input i
      LEFT JOIN live l ON l.phone_hash = i.phone_hash
      LEFT JOIN customer_phone_archive a ON a.phone_hash = i.phone_hash
        AND NOT ${excludedPhone(sql`i.phone_hash`)}`;
  }
  const liveWhere = sql`c.phone_hash IN (${hashes})`;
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
 * Own history counts every earlier outcome; other stores count only what
 * `networkContributions` allows of the outcomes before the cutoff, plus the
 * archive's `net_*` counters. Aggregate before joining the archive so its
 * timeless totals are added once.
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
    prior AS (
      SELECT a.order_id AS partition_key, a.phone_hash,
        c.org_id = a.org_id AS own, c.integration_id, c.order_id,
        c.order_created_at, ${OUTCOME_BUCKET} AS bucket
      FROM anchors a
      JOIN customer_order_outcomes c ON c.phone_hash = a.phone_hash
        AND c.order_created_at <= a.cutoff AND c.order_id <> a.order_id
      JOIN orders o ON o.id = c.order_id AND o.org_id = c.org_id
      WHERE o.is_test = false AND o.external_order_id NOT LIKE 'akeed-test-%'
    ),
    own_history AS (
      SELECT partition_key AS order_id,
        count(*) FILTER (WHERE bucket = 'confirmed')::int AS confirmed,
        count(*) FILTER (WHERE bucket = 'canceled_by_customer')::int AS refused,
        count(*) FILTER (WHERE bucket = 'no_reply')::int AS no_reply
      FROM prior
      WHERE own
      GROUP BY partition_key
    ),
    network AS (
      SELECT n.partition_key AS order_id, ${NETWORK_COUNTER_VALUES}
      FROM ${networkContributions(sql`SELECT * FROM prior WHERE NOT own`)}
      GROUP BY n.partition_key
    )
    SELECT a.order_id, coalesce(l.confirmed, 0) AS confirmed,
      coalesce(l.refused, 0) AS refused, coalesce(l.no_reply, 0) AS no_reply,
      coalesce(n.net_confirmed, 0) + coalesce(h.net_confirmed, 0) AS other_confirmed,
      coalesce(n.net_refused, 0) + coalesce(h.net_refused, 0) AS other_refused,
      coalesce(n.net_no_reply, 0) + coalesce(h.net_no_reply, 0) AS other_no_reply,
      coalesce(n.net_stores, 0) + coalesce(h.net_stores, 0) AS other_stores
    FROM anchors a
    LEFT JOIN own_history l ON l.order_id = a.order_id
    LEFT JOIN network n ON n.order_id = a.order_id
    LEFT JOIN customer_phone_archive h ON h.phone_hash = a.phone_hash
      AND NOT ${excludedPhone(sql`a.phone_hash`)}`;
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
