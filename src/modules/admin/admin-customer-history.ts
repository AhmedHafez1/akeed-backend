import { sql } from 'drizzle-orm';
import { OUTCOME_BUCKET } from '../../infrastructure/database/repositories/customer-phone-archive.sql';
import { MERCHANT_CANCELLATION_SOURCES } from '../../shared/verification/verification-needs-action';

export type WeeklyHistoryRow = {
  week: string;
  country: string | null;
  total: number;
  reliable: number;
  reliable_confirmed: number;
  reliable_refused: number;
  reliable_no_reply: number;
  risky: number;
  risky_confirmed: number;
  risky_refused: number;
  risky_no_reply: number;
  duplicate_held: number;
  deposit_requested: number;
  canceled_before_message: number;
};

export function weeklyHistorySql(now: Date) {
  const asOf = now.toISOString();
  const merchantSources = sql.join(
    MERCHANT_CANCELLATION_SOURCES.map((source) => sql`${source}`),
    sql`, `,
  );
  return sql`
    WITH cohort AS (
      SELECT date_trunc('week', o.created_at AT TIME ZONE 'UTC') AS week_start,
        o.customer_country AS country, c.risk_level, ${OUTCOME_BUCKET} AS bucket,
        c.id, c.org_id, c.duplicate_of_order_id, c.cancellation_source, c.canceled_at, c.last_sent_at
      FROM orders o
      JOIN integrations i ON i.id = o.integration_id AND i.org_id = o.org_id
      JOIN verifications c ON c.order_id = o.id AND c.org_id = o.org_id
      WHERE NOT o.is_test AND o.external_order_id NOT LIKE 'akeed-test-%'
        AND NOT i.network_excluded
        AND o.created_at >= (date_trunc('week', ${asOf}::timestamptz AT TIME ZONE 'UTC') - interval '11 weeks') AT TIME ZONE 'UTC'
        AND o.created_at <= ${asOf}::timestamptz
    )
    SELECT to_char(week_start, 'YYYY-MM-DD') AS week, country, count(*)::int AS total,
      count(*) FILTER (WHERE risk_level = 'reliable')::int AS reliable,
      count(*) FILTER (WHERE risk_level = 'reliable' AND bucket = 'confirmed')::int AS reliable_confirmed,
      count(*) FILTER (WHERE risk_level = 'reliable' AND bucket = 'canceled_by_customer')::int AS reliable_refused,
      count(*) FILTER (WHERE risk_level = 'reliable' AND bucket = 'no_reply')::int AS reliable_no_reply,
      count(*) FILTER (WHERE risk_level = 'risky')::int AS risky,
      count(*) FILTER (WHERE risk_level = 'risky' AND bucket = 'confirmed')::int AS risky_confirmed,
      count(*) FILTER (WHERE risk_level = 'risky' AND bucket = 'canceled_by_customer')::int AS risky_refused,
      count(*) FILTER (WHERE risk_level = 'risky' AND bucket = 'no_reply')::int AS risky_no_reply,
      count(*) FILTER (WHERE risk_level = 'risky' AND duplicate_of_order_id IS NOT NULL)::int AS duplicate_held,
      count(*) FILTER (WHERE risk_level = 'risky' AND EXISTS (
        SELECT 1 FROM verification_deposits d WHERE d.verification_id = v.id
          AND d.org_id = v.org_id AND d.requested_at IS NOT NULL
      ))::int AS deposit_requested,
      count(*) FILTER (WHERE risk_level = 'risky' AND canceled_at IS NOT NULL
        AND cancellation_source IN (${merchantSources})
        AND (last_sent_at IS NULL OR last_sent_at > canceled_at)
        AND NOT EXISTS (
          SELECT 1 FROM verification_message_dispatches m WHERE m.verification_id = v.id
            AND m.org_id = v.org_id AND m.accepted_at <= v.canceled_at
        ))::int AS canceled_before_message
    FROM cohort v GROUP BY week_start, country ORDER BY week_start DESC, country
  `;
}

function metric(count: number, total: number) {
  return { count, rate: total ? count / total : null };
}

export function weeklyHistoryMetrics(row: WeeklyHistoryRow) {
  return {
    week: row.week,
    country: row.country,
    total: row.total,
    badged: metric(row.reliable + row.risky, row.total),
    reliable: {
      total: row.reliable,
      confirmed: metric(row.reliable_confirmed, row.reliable),
      refused: metric(row.reliable_refused, row.reliable),
      no_reply: metric(row.reliable_no_reply, row.reliable),
    },
    risky: {
      total: row.risky,
      confirmed: metric(row.risky_confirmed, row.risky),
      refused: metric(row.risky_refused, row.risky),
      no_reply: metric(row.risky_no_reply, row.risky),
      duplicate_held: metric(row.duplicate_held, row.risky),
      deposit_requested: metric(row.deposit_requested, row.risky),
      canceled_before_message: metric(row.canceled_before_message, row.risky),
    },
  };
}
