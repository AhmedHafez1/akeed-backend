import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';

type Cursor = { createdAt: string; id: string };
type Counts = {
  count: number;
  unread_count: number;
  latest_received_at: string;
};
const ids = (values: string[]) =>
  sql.join(
    values.map((id) => sql`${id}::uuid`),
    sql`,`,
  );

/** The same disclosure boundary for counts, lists, detail, acknowledgement and store markers. */
const visibleWhere = (scope: SQL) => sql`
 FROM customer_messages m
 JOIN verification_message_dispatches d ON d.org_id=m.org_id AND d.id=m.inquiry_dispatch_id
    AND d.verification_id=m.verification_id
 JOIN verifications v ON v.org_id=m.org_id AND v.id=m.verification_id
 JOIN orders o ON o.org_id=m.org_id AND o.id=v.order_id AND o.integration_id=d.integration_id
 WHERE ${scope} AND m.inquiry_dispatch_id IS NOT NULL
   AND m.redacted_at IS NULL AND m.expires_at > now()
   AND m.message_type='text' AND m.body IS NOT NULL AND m.body <> ''
   AND o.customer_phone <> '' AND NOT o.is_test AND o.external_order_id NOT LIKE 'akeed-test-%'`;
const visible = (orgId: string) => visibleWhere(sql`m.org_id=${orgId}`);

/** The outcome action whose row tracks an order's unread-message marker. */
const MARKER_ACTION = 'customer_message_reconciliation';

/** An order whose store marker for unread customer messages may need writing. */
export type CustomerMessageMarkerTarget = {
  orgId: string;
  orderId: string;
  integrationId: string;
  externalOrderId: string;
  platformType: string;
  integrationActive: boolean;
};

@Injectable()
export class CustomerInquiriesRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async ownsVerification(orgId: string, id: string) {
    const rows = await this.db.execute(
      sql`SELECT 1 FROM verifications WHERE org_id=${orgId} AND id=${id}`,
    );
    return rows.length === 1;
  }

  async summary(orgId: string) {
    const [row] = await this.db.execute<{
      unread_count: number;
      unread_order_count: number;
      latest_received_at: string | null;
    }>(sql`
      SELECT count(*)::int AS unread_count, count(DISTINCT m.verification_id)::int AS unread_order_count,
      max(m.received_at)::text AS latest_received_at ${visible(orgId)} AND m.merchant_read_at IS NULL`);
    return row;
  }

  async forList(orgId: string, verificationIds: string[]) {
    const result = new Map<string, Counts>();
    if (!verificationIds.length) return result;
    const rows = await this.db.execute<
      Counts & { verification_id: string }
    >(sql`
     SELECT m.verification_id, count(*)::int AS count,
       (count(*) FILTER (WHERE m.merchant_read_at IS NULL))::int AS unread_count,
       max(m.received_at)::text AS latest_received_at
     ${visible(orgId)} AND m.verification_id IN (${ids(verificationIds)}) GROUP BY m.verification_id`);
    for (const { verification_id, ...counts } of rows)
      result.set(verification_id, counts);
    return result;
  }

  async page(
    orgId: string,
    mode: 'unread' | 'any',
    limit: number,
    cursor?: Cursor,
    search?: string,
    includeTotal = true,
  ) {
    const rows = await this.db.execute<{
      id: string | null;
      latest: string | null;
      total: number;
    }>(sql`
    WITH grouped AS (
      SELECT m.verification_id AS id,max(m.received_at) AS latest
      ${visible(orgId)}
      ${mode === 'unread' ? sql`AND m.merchant_read_at IS NULL` : sql``}
      ${
        search
          ? sql`AND (regexp_replace(o.order_number,'[^0-9]','','g') LIKE ${'%' + search + '%'}
        OR regexp_replace(o.customer_phone,'[^0-9]','','g') LIKE ${'%' + search + '%'})`
          : sql``
      }
      GROUP BY m.verification_id
    ), page AS (
      SELECT * FROM grouped
      ${cursor ? sql`WHERE (latest,id)<(${cursor.createdAt}::timestamptz,${cursor.id}::uuid)` : sql``}
      ORDER BY latest DESC,id DESC LIMIT ${limit + 1}
    )
    SELECT page.id, page.latest::text AS latest, totals.total FROM
      (SELECT ${includeTotal ? sql`count(*)::int AS total FROM grouped` : sql`0 AS total`}) totals LEFT JOIN page ON true
    ORDER BY page.latest DESC,page.id DESC`);
    return {
      total: rows[0].total,
      items: rows.flatMap((row) =>
        row.id && row.latest ? [{ id: row.id, createdAt: row.latest }] : [],
      ),
    };
  }

  /**
   * An order's conversation, newest first: the customer's messages and the
   * merchant's replies in one list. `latest` describes the customer's last
   * message, which decides where and until when a reply can go.
   */
  async history(
    orgId: string,
    verificationId: string,
    limit: number,
    cursor?: Cursor,
  ) {
    const rows = await this.db.execute<{
      id: string | null;
      direction: 'in' | 'out' | null;
      body: string;
      received_at: string;
      merchant_read_at: string | null;
      dispatch_state: string | null;
      delivered_at: string | null;
      read_at: string | null;
      failed_at: string | null;
      unread_count: number;
      phone: string | null;
      current_phone: string;
      language: string | null;
      shared: boolean;
      connection_id: string | null;
      last_received_at: string;
    }>(sql`
      WITH messages AS (
        SELECT m.id,m.body,m.received_at,m.merchant_read_at,m.customer_phone AS phone,m.connection_id,
          o.customer_phone AS current_phone,d.resolved_language AS language, d.sender_kind='akeed_system' AS shared
        ${visible(orgId)} AND m.verification_id=${verificationId}
      ), latest AS (
        SELECT phone,current_phone,language,shared,connection_id,received_at::text AS last_received_at
        FROM messages ORDER BY received_at DESC,id DESC LIMIT 1
      ), items AS (
        SELECT id,'in'::text AS direction,body,received_at,merchant_read_at,
          NULL::text AS dispatch_state,NULL::timestamptz AS delivered_at,NULL::timestamptz AS read_at,NULL::timestamptz AS failed_at
        FROM messages
        UNION ALL
        SELECT r.id,'out',r.body,r.created_at,NULL,d.state::text,d.delivered_at,d.read_at,d.failed_at
        FROM customer_message_replies r
        LEFT JOIN verification_message_dispatches d ON d.org_id=r.org_id AND d.id=r.dispatch_id
        WHERE r.org_id=${orgId} AND r.verification_id=${verificationId}
          AND r.redacted_at IS NULL AND r.expires_at > now() AND r.body IS NOT NULL
      ), page AS (
        SELECT * FROM items
        ${cursor ? sql`WHERE (received_at,id)<(${cursor.createdAt}::timestamptz,${cursor.id}::uuid)` : sql``}
        ORDER BY received_at DESC,id DESC LIMIT ${limit + 1}
      )
      SELECT page.id,page.direction,page.body,page.received_at::text,page.merchant_read_at::text,
        page.dispatch_state,page.delivered_at::text,page.read_at::text,page.failed_at::text, latest.*,
        (SELECT count(*)::int FROM messages WHERE merchant_read_at IS NULL) AS unread_count
      FROM latest LEFT JOIN page ON true ORDER BY page.received_at DESC,page.id DESC`);
    return {
      latest: rows[0],
      items: rows.flatMap((row) =>
        row.id && row.direction
          ? [
              {
                id: row.id,
                direction: row.direction,
                body: row.body,
                received_at: row.received_at,
                merchant_read_at: row.merchant_read_at,
                dispatch: {
                  state: row.dispatch_state,
                  deliveredAt: row.delivered_at,
                  readAt: row.read_at,
                  failedAt: row.failed_at,
                },
              },
            ]
          : [],
      ),
    };
  }

  /**
   * Where a reply to an order's customer would go: the customer's last
   * visible message, the number that received it and the order's store.
   */
  async replyTarget(orgId: string, verificationId: string) {
    const [row] = await this.db.execute<{
      phone: string | null;
      currentPhone: string;
      connectionId: string | null;
      receivedAt: string;
      language: string | null;
      integrationId: string;
      platformType: string;
      storeName: string | null;
      integrationActive: boolean;
    }>(sql`
      WITH latest AS (
        SELECT m.customer_phone AS phone, o.customer_phone AS current_phone, m.connection_id,
          m.received_at, d.resolved_language AS language, o.integration_id
        ${visible(orgId)} AND m.verification_id=${verificationId}
        ORDER BY m.received_at DESC, m.id DESC LIMIT 1
      )
      SELECT l.phone, l.current_phone AS "currentPhone", l.connection_id AS "connectionId",
        l.received_at::text AS "receivedAt", l.language, l.integration_id AS "integrationId",
        i.platform_type AS "platformType", i.store_name AS "storeName",
        coalesce(i.is_active, false) AS "integrationActive"
      FROM latest l JOIN integrations i ON i.org_id=${orgId} AND i.id=l.integration_id`);
    return row ?? null;
  }

  /** Whether the order has an unread message the merchant can see: the marker's source of truth. */
  async orderHasUnread(orgId: string, orderId: string): Promise<boolean> {
    const rows = await this.db.execute(sql`
      SELECT 1 ${visible(orgId)} AND o.id=${orderId} AND m.merchant_read_at IS NULL LIMIT 1`);
    return rows.length > 0;
  }

  /** The orders behind these verifications, with their store connection. */
  async markerTargets(
    orgId: string,
    verificationIds: string[],
  ): Promise<CustomerMessageMarkerTarget[]> {
    if (!verificationIds.length) return [];
    return this.db.execute<CustomerMessageMarkerTarget>(sql`
      SELECT DISTINCT o.org_id AS "orgId", o.id AS "orderId", o.integration_id AS "integrationId",
        o.external_order_id AS "externalOrderId", i.platform_type AS "platformType",
        coalesce(i.is_active, false) AS "integrationActive"
      FROM verifications v
      JOIN orders o ON o.org_id=v.org_id AND o.id=v.order_id
      JOIN integrations i ON i.org_id=o.org_id AND i.id=o.integration_id
      WHERE v.org_id=${orgId} AND v.id IN (${ids(verificationIds)})
        AND NOT o.is_test AND o.external_order_id NOT LIKE 'akeed-test-%'`);
  }

  /** Which stores' verifications received these stored inquiries (by provider message ID). */
  async inquiryVerifications(
    providerMessageIds: string[],
  ): Promise<{ orgId: string; verificationId: string }[]> {
    if (!providerMessageIds.length) return [];
    return this.db.execute<{ orgId: string; verificationId: string }>(sql`
      SELECT DISTINCT org_id AS "orgId", verification_id AS "verificationId"
      FROM customer_messages
      WHERE provider_message_id IN (${sql.join(
        providerMessageIds.map((id) => sql`${id}`),
        sql`,`,
      )})
        AND inquiry_dispatch_id IS NOT NULL AND verification_id IS NOT NULL`);
  }

  /**
   * Orders, across all stores, whose unread-message marker may not match
   * Akeed: unread orders never synced (the backfill), marked orders whose
   * messages were read, expired or redacted, rows left waiting by a lost job,
   * and old failures worth another try. In-flight work is left alone.
   */
  async markerDrift(
    platformTypes: readonly string[],
    limit: number,
  ): Promise<CustomerMessageMarkerTarget[]> {
    if (!platformTypes.length) return [];
    return this.db.execute<CustomerMessageMarkerTarget>(sql`
      WITH unread AS (
        SELECT DISTINCT o.org_id, o.id AS order_id ${visibleWhere(sql`true`)} AND m.merchant_read_at IS NULL
      ), candidates AS (
        SELECT org_id, order_id, true AS unread FROM unread
        UNION ALL
        SELECT s.org_id, s.order_id, false FROM commerce_outcome_syncs s
        WHERE s.action=${MARKER_ACTION} AND s.desired_revision='unread'
          AND NOT EXISTS (SELECT 1 FROM unread u WHERE u.org_id=s.org_id AND u.order_id=s.order_id)
      )
      SELECT o.org_id AS "orgId", o.id AS "orderId", o.integration_id AS "integrationId",
        o.external_order_id AS "externalOrderId", i.platform_type AS "platformType",
        true AS "integrationActive"
      FROM candidates c
      JOIN orders o ON o.org_id=c.org_id AND o.id=c.order_id
      JOIN integrations i ON i.org_id=o.org_id AND i.id=o.integration_id
      LEFT JOIN commerce_outcome_syncs s ON s.org_id=o.org_id AND s.integration_id=o.integration_id
        AND s.order_id=o.id AND s.action=${MARKER_ACTION}
      WHERE i.is_active IS TRUE
        AND i.platform_type IN (${sql.join(
          platformTypes.map((type) => sql`${type}`),
          sql`,`,
        )})
        AND (s.lease_until IS NULL OR s.lease_until < now())
        AND (
          s.id IS NULL
          OR (s.state <> 'unsupported'
            AND s.desired_revision IS DISTINCT FROM (CASE WHEN c.unread THEN 'unread' ELSE 'read' END)
            AND s.updated_at < now() - interval '2 minutes')
          OR (s.state='pending' AND s.updated_at < now() - interval '1 hour')
          OR (s.state='failed' AND NOT s.requires_assistance
            AND s.error_code IS DISTINCT FROM 'order_not_found'
            AND s.updated_at < now() - interval '6 hours')
        )
      ORDER BY s.updated_at NULLS FIRST, o.id
      LIMIT ${limit}`);
  }

  /** Marks every visible unread message of an order read: a reply answers them all. */
  async acknowledgeAll(orgId: string, verificationId: string) {
    await this.db.execute(sql`
     UPDATE customer_messages SET merchant_read_at=now()
     WHERE org_id=${orgId} AND verification_id=${verificationId} AND merchant_read_at IS NULL
       AND redacted_at IS NULL AND expires_at>now()
       AND id IN (SELECT m.id ${visible(orgId)} AND m.verification_id=${verificationId})`);
  }

  async acknowledge(
    orgId: string,
    verificationId: string,
    messageIds: string[],
  ) {
    if (!messageIds.length) return;
    await this.db.execute(sql`
     UPDATE customer_messages SET merchant_read_at=now()
     WHERE org_id=${orgId} AND verification_id=${verificationId} AND merchant_read_at IS NULL
       AND redacted_at IS NULL AND expires_at>now()
       AND id IN (SELECT m.id ${visible(orgId)} AND m.verification_id=${verificationId}
         AND m.id IN (${ids(messageIds)}))`);
  }
}
