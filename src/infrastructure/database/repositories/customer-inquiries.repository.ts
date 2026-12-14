import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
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

/** The same disclosure boundary for counts, lists, detail and acknowledgement. */
const visible = (orgId: string) => sql`
 FROM customer_messages m
 JOIN verification_message_dispatches d ON d.org_id=m.org_id AND d.id=m.inquiry_dispatch_id
    AND d.verification_id=m.verification_id
 JOIN verifications v ON v.org_id=m.org_id AND v.id=m.verification_id
 JOIN orders o ON o.org_id=m.org_id AND o.id=v.order_id AND o.integration_id=d.integration_id
 WHERE m.org_id=${orgId} AND m.inquiry_dispatch_id IS NOT NULL
   AND m.redacted_at IS NULL AND m.expires_at > now()
   AND m.message_type='text' AND m.body IS NOT NULL AND m.body <> ''
   AND o.customer_phone <> '' AND NOT o.is_test AND o.external_order_id NOT LIKE 'akeed-test-%'`;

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
      (SELECT count(*)::int AS total FROM grouped) totals LEFT JOIN page ON true
    ORDER BY page.latest DESC,page.id DESC`);
    return {
      total: rows[0].total,
      items: rows.flatMap((row) =>
        row.id && row.latest ? [{ id: row.id, createdAt: row.latest }] : [],
      ),
    };
  }

  async history(
    orgId: string,
    verificationId: string,
    limit: number,
    cursor?: Cursor,
  ) {
    const rows = await this.db.execute<{
      id: string | null;
      body: string;
      received_at: string;
      merchant_read_at: string | null;
      unread_count: number;
      phone: string | null;
      current_phone: string;
      language: string | null;
      shared: boolean;
    }>(sql`
      WITH messages AS (
        SELECT m.id,m.body,m.received_at,m.merchant_read_at,m.customer_phone AS phone,
          o.customer_phone AS current_phone,d.resolved_language AS language, d.sender_kind='akeed_system' AS shared
        ${visible(orgId)} AND m.verification_id=${verificationId}
      ), latest AS (
        SELECT phone,current_phone,language,shared FROM messages ORDER BY received_at DESC,id DESC LIMIT 1
      ), page AS (
        SELECT * FROM messages
        ${cursor ? sql`WHERE (received_at,id)<(${cursor.createdAt}::timestamptz,${cursor.id}::uuid)` : sql``}
        ORDER BY received_at DESC,id DESC LIMIT ${limit + 1}
      )
      SELECT page.id,page.body,page.received_at::text,page.merchant_read_at::text, latest.*,
        (SELECT count(*)::int FROM messages WHERE merchant_read_at IS NULL) AS unread_count
      FROM latest LEFT JOIN page ON true ORDER BY page.received_at DESC,page.id DESC`);
    return {
      latest: rows[0],
      items: rows.flatMap(({ id, body, received_at, merchant_read_at }) =>
        id ? [{ id, body, received_at, merchant_read_at }] : [],
      ),
    };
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
