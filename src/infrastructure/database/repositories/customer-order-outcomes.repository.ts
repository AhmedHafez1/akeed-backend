import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';

/** A confirmation that customer history has not recorded yet. */
export interface UnrecordedOutcome {
  verificationId: string;
  customerPhone: string;
}

/** What the sync adds for one confirmation: the phone, already hashed. */
export interface OutcomeIdentity {
  verificationId: string;
  phoneHash: string;
  phoneCountry: string | null;
}

/**
 * How long after an order its row is still refreshed. Shipping, a late cancel
 * or a deposit can change the outcome for weeks; older rows keep what they
 * had.
 */
export const CUSTOMER_OUTCOME_REFRESH_DAYS = 60;

/**
 * Each confirmation's current outcome, from the confirmation, its shipping
 * notification and its latest deposit. Both the insert and the refresh read
 * it, so a row always holds the same thing whichever wrote it.
 */
const CURRENT_OUTCOMES = sql`
  SELECT
    v.id AS verification_id,
    v.org_id,
    o.integration_id,
    o.id AS order_id,
    o.total_price AS order_total,
    o.currency AS order_currency,
    COALESCE(o.created_at, v.created_at) AS order_created_at,
    v.created_at AS verification_created_at,
    v.status::text AS status,
    v.confirmation_source,
    v.cancellation_source,
    v.confirmed_at,
    v.canceled_at,
    v.no_reply_at,
    v.no_whatsapp_at,
    (SELECT n.created_at FROM verification_shipping_notifications n
      WHERE n.verification_id = v.id AND n.org_id = v.org_id
        AND n.stage = 'shipped'
        AND n.reason_code IS DISTINCT FROM 'order_cancelled') AS shipped_at,
    (SELECT n.created_at FROM verification_shipping_notifications n
      WHERE n.verification_id = v.id AND n.org_id = v.org_id
        AND n.stage = 'shipped'
        AND n.reason_code = 'order_cancelled') AS store_canceled_at,
    (SELECT d.state FROM verification_deposits d
      WHERE d.verification_id = v.id AND d.org_id = v.org_id
      ORDER BY d.confirmation_cycle DESC
      LIMIT 1) AS deposit_state
  FROM verifications v
  JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id`;

/** Real orders with a phone, as `recordsCustomerOutcome` decides. */
export const RECORDED_ORDER = sql`o.is_test = false
  AND o.external_order_id NOT LIKE 'akeed-test-%'
  AND o.customer_phone ~ '[0-9]'`;

/**
 * The statement that adds rows with their current outcome. A confirmation
 * recorded meanwhile, or one whose order no longer qualifies, is skipped.
 * The sync and a store delete (which records what the sync has not reached)
 * run the same one.
 */
export function insertOutcomesSql(identities: OutcomeIdentity[]) {
  const values = sql.join(
    identities.map(
      (row) =>
        sql`(${row.verificationId}::uuid, ${row.phoneHash}, ${row.phoneCountry}::char(2))`,
    ),
    sql`, `,
  );
  return sql`
    WITH identity (verification_id, phone_hash, phone_country) AS (
      VALUES ${values}
    ),
    current AS (${CURRENT_OUTCOMES}
      JOIN identity i ON i.verification_id = v.id
      WHERE ${RECORDED_ORDER}
    )
    INSERT INTO customer_order_outcomes (
      org_id, integration_id, order_id, verification_id, phone_hash,
      phone_country, order_total, order_currency, order_created_at,
      verification_created_at, status, confirmation_source,
      cancellation_source, confirmed_at, canceled_at, no_reply_at,
      no_whatsapp_at, shipped_at, store_canceled_at, deposit_state
    )
    SELECT c.org_id, c.integration_id, c.order_id, c.verification_id,
      i.phone_hash, i.phone_country, c.order_total, c.order_currency,
      c.order_created_at, c.verification_created_at, c.status,
      c.confirmation_source, c.cancellation_source, c.confirmed_at,
      c.canceled_at, c.no_reply_at, c.no_whatsapp_at, c.shipped_at,
      c.store_canceled_at, c.deposit_state
    FROM current c
    JOIN identity i ON i.verification_id = c.verification_id
    ON CONFLICT DO NOTHING
    RETURNING 1`;
}

/**
 * Customer history: one row per real order. Written only by the background
 * sync and removed with the order, the confirmation or a customer redact
 * (`OrdersRepository.redactShopifyCustomer`).
 * Nothing here is read in a merchant request yet.
 */
@Injectable()
export class CustomerOrderOutcomesRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /**
   * The next confirmations with no row, oldest first. Reading starts a day
   * before the newest recorded confirmation, so each run reads only new ones;
   * the overlap covers confirmations written while the last run was reading.
   */
  async findUnrecorded(limit: number): Promise<UnrecordedOutcome[]> {
    const rows = await this.db.execute<{
      verification_id: string;
      customer_phone: string;
    }>(sql`
      SELECT v.id AS verification_id, o.customer_phone
      FROM verifications v
      JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
      WHERE v.created_at >= COALESCE(
          (SELECT max(verification_created_at) FROM customer_order_outcomes),
          '-infinity'::timestamptz
        ) - interval '1 day'
        AND ${RECORDED_ORDER}
        AND NOT EXISTS (
          SELECT 1 FROM customer_order_outcomes c WHERE c.verification_id = v.id
        )
      ORDER BY v.created_at, v.id
      LIMIT ${limit}`);
    return rows.map((row) => ({
      verificationId: row.verification_id,
      customerPhone: row.customer_phone,
    }));
  }

  /**
   * Adds rows with their current outcome. A confirmation recorded meanwhile,
   * or one whose order no longer qualifies, is skipped. Returns the count.
   */
  async insertMany(identities: OutcomeIdentity[]): Promise<number> {
    if (identities.length === 0) return 0;
    const inserted = await this.db.execute(insertOutcomesSql(identities));
    return inserted.length;
  }

  /**
   * Brings recent rows up to date in the database, touching only rows whose
   * outcome changed. Returns how many changed.
   */
  async refreshRecent(
    days: number = CUSTOMER_OUTCOME_REFRESH_DAYS,
  ): Promise<number> {
    const changed = await this.db.execute(sql`
      UPDATE customer_order_outcomes t SET
        status = c.status,
        confirmation_source = c.confirmation_source,
        cancellation_source = c.cancellation_source,
        confirmed_at = c.confirmed_at,
        canceled_at = c.canceled_at,
        no_reply_at = c.no_reply_at,
        no_whatsapp_at = c.no_whatsapp_at,
        shipped_at = c.shipped_at,
        store_canceled_at = c.store_canceled_at,
        deposit_state = c.deposit_state,
        order_total = c.order_total,
        order_currency = c.order_currency,
        synced_at = now()
      FROM (${CURRENT_OUTCOMES}
        WHERE COALESCE(o.created_at, v.created_at)
          >= now() - make_interval(days => ${days})
      ) c
      WHERE t.verification_id = c.verification_id
        AND t.order_created_at >= now() - make_interval(days => ${days})
        AND (t.status, t.confirmation_source, t.cancellation_source,
             t.confirmed_at, t.canceled_at, t.no_reply_at, t.no_whatsapp_at,
             t.shipped_at, t.store_canceled_at, t.deposit_state,
             t.order_total, t.order_currency)
          IS DISTINCT FROM
            (c.status, c.confirmation_source, c.cancellation_source,
             c.confirmed_at, c.canceled_at, c.no_reply_at, c.no_whatsapp_at,
             c.shipped_at, c.store_canceled_at, c.deposit_state,
             c.order_total, c.order_currency)
      RETURNING 1`);
    return changed.length;
  }
}
