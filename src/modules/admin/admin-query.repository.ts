import {
  weeklyHistorySql,
  type WeeklyHistoryRow,
} from './admin-customer-history';
import { effectiveBillingStatusSql } from '../../shared/utils/billing.util';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  confirmationRateEligibleSql,
  verificationUndeliverableSql,
} from '../../infrastructure/database/repositories/confirmation-rate.sql';
import { NO_WHATSAPP_ERROR_CODE } from '../../shared/verification/delivery-failure.policy';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../../infrastructure/database';
import { DRIZZLE } from '../../infrastructure/database/database.provider';
import { PREPAID_CREDIT_PLATFORMS } from '../../shared/billing/credit-eligibility';
import { CREDIT_FUNDING_TYPES } from '../../shared/billing/merchant-credits';
import type { ShippingSummary } from '../../shared/shipping/shipping-summary';
import type { AdminHealthColumns } from './admin-health-rule.service';
import { allowanceCountrySql } from './admin-allowance-country.sql';
import { customerCountriesSql } from './admin-customer-countries.sql';
import { templateHealthSql } from './admin-template-health.sql';
import { storeDeletionFactsSql } from '../../infrastructure/database/repositories/admin-store-deletion.repository';
import {
  ALLOWANCE_CHANGE_EFFECTIVE_AT,
  ALLOWANCE_FLOORS,
  BILLING_PLAN_IDS,
  COUNTRY_PRICED_PLAN_IDS,
  GRANDFATHERED_STARTER_ALLOWANCE,
  isPaidBillingPlan,
} from '../../shared/billing/billing-plan';
import {
  BASIC_ALLOWANCE_COUNTRIES,
  PLAN_ALLOWANCE_BY_GROUP,
  SCALE_EXTENDED_ALLOWANCE,
  type CountryAllowancePlanId,
} from '../../shared/billing/basic-allowance-countries';

const PAYING_PLANS = BILLING_PLAN_IDS.filter((plan) => isPaidBillingPlan(plan));

export interface AdminStoreQueryRow {
  [key: string]: unknown;
  integration_id: string;
  organization_name: string;
  store_name: string | null;
  shop_domain: string;
  country_code: string | null;
  allowance_country_code?: string | null;
  billing_activated_at?: string | null;
  /** The most common customer phone country over the store's real orders. */
  top_customer_country: string | null;
  /** Its share (0-100) of the real orders whose country is known. */
  top_customer_country_share: number | null;
  customer_country_count: number;
  timezone: string | null;
  is_active: boolean;
  onboarding_status: string;
  plan: string | null;
  subscription_status: string | null;
  auto_confirmation_enabled: boolean;
  installed_at: string;
  uninstalled_at: string | null;
  onboarding_started_at: string | null;
  onboarding_completed_at: string | null;
  plan_selected_at: string | null;
  test_requested_at: string | null;
  test_delivered_at: string | null;
  first_eligible_order_at: string | null;
  first_message_delivered_at: string | null;
  first_customer_response_at: string | null;
  first_resolved_at: string | null;
  paid_subscription_activated_at: string | null;
  provenance: Record<string, string> | null;
  usage_used: number | string | null;
  own_number_used?: number | string;
  credit_spare?: number | string;
  whatsapp_state?: string | null;
  whatsapp_reason?: string | null;
  last_sender_kind?: string | null;
  last_sender_reason?: string | null;
  usage_limit: number | string | null;
  last_activity_at: string | null;
  /** When the merchant last opened Akeed; null if never since tracking began. */
  last_opened_at?: string | null;
  /** UTC days in the last 30 (today included) the merchant opened Akeed. */
  opened_days_30?: number | string;
  failed_24h: number | string | null;
  total_24h: number | string | null;
  failed_webhooks_1h: number | string | null;
  platform_type: string;
  org_id: string;
  has_lifecycle: boolean;
  derived_first_eligible_order_at: string | null;
  derived_first_resolved_at: string | null;
  credit_account_status: string | null;
  credit_posted_balance: number | string | null;
  credit_held_credits: number | string | null;
  /** Stored credits ever added: grants, purchases, staff adjustments, refunds. */
  credit_added?: number | string | null;
  /** Unique orders over the last 24h and the 7 days before them. */
  intake_received_24h: number | string;
  intake_eligible_24h: number | string;
  intake_skipped_24h: number | string;
  intake_base_received: number | string;
  intake_base_eligible: number | string;
  /** The most frequent skip code and payment-method name in the last 24h. */
  intake_top_skip_reason: string | null;
  intake_top_payment_method: string | null;
  /** The plan at the current installation's uninstall, if it ended. */
  uninstall_plan_id: string | null;
  uninstall_was_active: boolean;
  uninstall_paid_through_at: string | null;
  /** The earlier installation before a reinstall, if there is one. */
  previous_install_at: string | null;
  previous_uninstalled_at: string | null;
  previous_plan_id: string | null;
  /**
   * Shopify extra messages: reports Shopify refused, reports long overdue,
   * and the last daily count compared with Shopify's meter usage.
   */
  overage_failed_reports?: number | string;
  overage_overdue_reports?: number | string;
  overage_reconcile_expected?: number | string | null;
  overage_reconcile_shopify?: number | string | null;
  overage_reconciled_at?: string | null;
  /** Facts that decide whether staff may delete the store. */
  org_store_count: number | string;
  has_credit_history: boolean;
  has_real_activity: boolean;
}

export interface AdminStoreViewRow extends AdminStoreQueryRow {
  is_credit: boolean;
  usage_limit_effective: number | string;
  usage_percent: number | string;
  credit_available: number | string;
  credit_debt: number | string;
  credit_balance_state: 'ok' | 'low' | 'zero' | 'debt' | null;
  first_eligible_order_at_effective: string | null;
  first_resolved_at_effective: string | null;
  first_eligible_estimated: boolean;
  first_resolved_estimated: boolean;
  data_quality_estimated: boolean;
  lifecycle_status: string;
  uninstall_plan_paid: boolean;
  critical_signals: string[];
  attention_signals: string[];
  health_status: string;
  /** How staff reach the merchant: their WhatsApp number. */
  merchant_whatsapp_phone: string | null;
  /**
   * When a paying Shopify store is next charged; null for stores that are not
   * on a live recurring plan.
   */
  next_charge_at: string | null;
}

export interface AdminStoreDetailQueryRow extends AdminStoreViewRow {
  default_language: string;
  follow_up_enabled: boolean;
  follow_up_delay_minutes: number;
  escalation_enabled: boolean;
  acknowledgment_enabled: boolean;
  shipping_notifications_enabled: boolean;
  auto_cancel_enabled: boolean;
  quiet_hours_enabled: boolean;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  send_delay_minutes: number;
  shipping_currency: string;
  last_synced_at: string | null;
  billing_activated_at: string | null;
  /** End of a live paid-through period; null once it has passed. */
  paid_through_at: string | null;
  created_at: string | null;
}

export interface AdminStoreOrderIntakeDayRow {
  [key: string]: unknown;
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  received: number | string;
  eligible: number | string;
  skipped: number | string;
}

export interface AdminStoreOrderIntakeCountRow {
  [key: string]: unknown;
  key: string;
  count: number | string;
}

export interface AdminStoreOrderIntakeRows {
  days: AdminStoreOrderIntakeDayRow[];
  reasons: AdminStoreOrderIntakeCountRow[];
  paymentMethods: AdminStoreOrderIntakeCountRow[];
}

export interface AdminStoreVerificationTotalsRow {
  [key: string]: unknown;
  status: string;
  is_test: boolean;
  count: number | string;
  sent: number | string;
  confirmation_rate_sent: number | string;
  confirmation_rate_confirmed: number | string;
}

export interface AdminStoreVerificationRow {
  [key: string]: unknown;
  id: string;
  status: string;
  metadata: unknown;
  order_number: string | null;
  external_order_id: string;
  is_test: boolean;
  customer_name: string | null;
  customer_phone: string;
  customer_country: string | null;
  total_price: string | null;
  currency: string | null;
  attempts: number | null;
  follow_up_attempts: number;
  resend_dispatch_id: string | null;
  template_name: string | null;
  language_code: string | null;
  cancellation_source: string | null;
  created_at: string;
  last_sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  confirmed_at: string | null;
  canceled_at: string | null;
  expired_at: string | null;
  no_reply_at: string | null;
  follow_up_sent_at: string | null;
  updated_at: string | null;
  shipping_status: ShippingSummary['status'] | null;
  shipping_reason_code: ShippingSummary['reason_code'];
  shipping_customer_reply: ShippingSummary['customer_reply'];
}

export interface AdminStoreVerificationsFilter {
  statuses?: string[];
  includeTest: boolean;
  cursor?: { createdAt: string; id: string };
  limit: number;
}

export interface AdminTemplateMetricsFilter {
  /** Inclusive lower bound on the acceptance time. */
  from: string;
  /** Exclusive upper bound on the acceptance time. */
  toExclusive: string;
  includeTest: boolean;
}

/** One template and language, or the sends whose template was not recorded. */
export interface AdminTemplateMetricsRow {
  [key: string]: unknown;
  variant_key: string | null;
  template_name: string | null;
  language_code: string | null;
  language: string | null;
  sends: number | string;
  confirmation_rate_sent: number | string;
  confirmation_rate_confirmed: number | string;
  sends_initial: number | string;
  sends_reminder: number | string;
  sends_test: number | string;
  delivered: number | string;
  read: number | string;
  confirmed: number | string;
  canceled: number | string;
  no_reply: number | string;
}

/** One template's sends for one purpose: first message, reminder or test. */
export interface AdminTemplatePurposeMetricsRow {
  [key: string]: unknown;
  purpose: string;
  sends: number | string;
  confirmation_rate_sent: number | string;
  confirmation_rate_confirmed: number | string;
  sends_initial: number | string;
  sends_reminder: number | string;
  sends_test: number | string;
  delivered: number | string;
  read: number | string;
  confirmed: number | string;
  canceled: number | string;
  no_reply: number | string;
}

/** The count columns every template metrics query selects from `credited`. */
const TEMPLATE_METRIC_COUNTS = sql`
        COUNT(*)::int AS sends,
        COUNT(*) FILTER (WHERE eligible_for_confirmation_rate)::int AS confirmation_rate_sent,
        COUNT(*) FILTER (WHERE eligible_for_confirmation_rate AND has_outcome AND outcome = 'confirmed')::int AS confirmation_rate_confirmed,
        COUNT(*) FILTER (WHERE template_purpose = 'initial')::int AS sends_initial,
        COUNT(*) FILTER (WHERE template_purpose = 'reminder')::int AS sends_reminder,
        COUNT(*) FILTER (WHERE template_purpose = 'test')::int AS sends_test,
        COUNT(delivered_at)::int AS delivered,
        COUNT(read_at)::int AS read,
        COUNT(*) FILTER (WHERE has_outcome AND outcome = 'confirmed')::int AS confirmed,
        COUNT(*) FILTER (WHERE has_outcome AND outcome = 'canceled')::int AS canceled,
        COUNT(*) FILTER (WHERE has_outcome AND outcome = 'no_reply')::int AS no_reply`;

/**
 * Business inputs the derived store columns need. They come from config and
 * plan definitions, so the service supplies them.
 */
export interface AdminStoreDerivation {
  lowBalanceThreshold: number;
  planLimits: Record<string, number>;
  legacyPlanLimits: Record<string, number>;
  /** Plans with a price above zero. */
  paidPlanIds: readonly string[];
  healthSignals: (columns: AdminHealthColumns) => {
    critical: SQL;
    attention: SQL;
  };
}

export type AdminStoreSortKey =
  | 'installed_at'
  | 'store_name'
  | 'last_activity'
  | 'last_opened'
  | 'usage_percent'
  | 'activation_date'
  | 'next_charge'
  | 'health';

export interface AdminStoreListFilter {
  search?: string;
  platform?: string;
  plan?: string;
  /** Only stores on a paid plan whose billing is live. */
  paying?: boolean;
  lifecycleStatus?: string;
  onboardingStatus?: string;
  healthStatus?: string;
  /** A health signal the store currently carries. */
  signal?: string;
  country?: string;
  customerCountry?: string;
  installedFrom?: string;
  installedTo?: string;
  lastActivityFrom?: string;
  lastActivityTo?: string;
}

export interface AdminStoreListPage {
  sort: AdminStoreSortKey;
  direction: 'asc' | 'desc';
  limit: number;
  cursor?: { value: string; id: string };
}

export interface AdminStoreSummaryRow {
  currently_installed: number;
  onboarding: number;
  activated: number;
  inactive: number;
  uninstalled: number;
  healthy: number;
  attention_required: number;
  critical: number;
  paying: number;
}

export type AdminStorePageRow = AdminStoreViewRow & { sort_value: string };

const SORT_EXPRESSIONS: Record<
  AdminStoreSortKey,
  { expression: SQL; cast: (value: string) => SQL }
> = {
  installed_at: {
    expression: sql`COALESCE(installed_at, '-infinity'::timestamptz)`,
    cast: (value) => sql`${value}::timestamptz`,
  },
  store_name: {
    expression: sql`(lower(COALESCE(store_name, organization_name)) COLLATE "C")`,
    cast: (value) => sql`(${value}::text COLLATE "C")`,
  },
  last_activity: {
    expression: sql`COALESCE(last_activity_at, '-infinity'::timestamptz)`,
    cast: (value) => sql`${value}::timestamptz`,
  },
  last_opened: {
    expression: sql`COALESCE(last_opened_at, '-infinity'::timestamptz)`,
    cast: (value) => sql`${value}::timestamptz`,
  },
  usage_percent: {
    expression: sql`usage_percent`,
    cast: (value) => sql`${value}::int`,
  },
  activation_date: {
    expression: sql`COALESCE(first_resolved_at_effective, '-infinity'::timestamptz)`,
    cast: (value) => sql`${value}::timestamptz`,
  },
  next_charge: {
    expression: sql`COALESCE(next_charge_at, 'infinity'::timestamptz)`,
    cast: (value) => sql`${value}::timestamptz`,
  },
  health: {
    expression: sql`(CASE health_status WHEN 'critical' THEN 2 WHEN 'attention_required' THEN 1 ELSE 0 END)`,
    cast: (value) => sql`${value}::int`,
  },
};

@Injectable()
export class AdminQueryRepository {
  constructor(
    @Inject(DRIZZLE)
    private readonly db: PostgresJsDatabase<typeof schema>,
  ) {}

  async weeklyCustomerHistory(now = new Date()) {
    return this.db.execute<WeeklyHistoryRow>(weeklyHistorySql(now));
  }

  async findStores(
    options: { platforms?: string[] } = {},
  ): Promise<AdminStoreQueryRow[]> {
    const where =
      options.platforms && options.platforms.length > 0
        ? sql`WHERE i.platform_type IN (${sql.join(
            options.platforms.map((platform) => sql`${platform}`),
            sql`, `,
          )})`
        : sql``;
    const result = await this.db.execute<AdminStoreQueryRow>(
      this.storeQuery(sql``, where),
    );

    return Array.from(result);
  }

  /**
   * One page of the store list, filtered, sorted and keyset-paginated in SQL,
   * plus the summary counts over every row matching the filters.
   */
  async findStorePage(
    filter: AdminStoreListFilter,
    page: AdminStoreListPage,
    derivation: AdminStoreDerivation,
  ): Promise<{ summary: AdminStoreSummaryRow; rows: AdminStorePageRow[] }> {
    const sort = SORT_EXPRESSIONS[page.sort];
    const direction = page.direction === 'asc' ? sql`ASC` : sql`DESC`;
    const comparator = page.direction === 'asc' ? sql`>` : sql`<`;
    const cursor = page.cursor
      ? sql`WHERE (${sort.expression}, integration_id) ${comparator} (${sort.cast(page.cursor.value)}, ${page.cursor.id}::uuid)`
      : sql``;

    const result = await this.db.execute<
      AdminStoreSummaryRow & Partial<AdminStorePageRow>
    >(sql`
      WITH ${this.storePipeline(sql``, sql``, derivation)},
      filtered AS (
        SELECT * FROM stores WHERE ${this.listConditions(filter)}
      ),
      summary AS (
        SELECT
          COUNT(*) FILTER (WHERE lifecycle_status <> 'uninstalled')::int AS currently_installed,
          COUNT(*) FILTER (WHERE lifecycle_status = 'onboarding')::int AS onboarding,
          COUNT(*) FILTER (WHERE lifecycle_status = 'active')::int AS activated,
          COUNT(*) FILTER (WHERE lifecycle_status = 'inactive')::int AS inactive,
          COUNT(*) FILTER (WHERE lifecycle_status = 'uninstalled')::int AS uninstalled,
          COUNT(*) FILTER (WHERE health_status = 'healthy')::int AS healthy,
          COUNT(*) FILTER (WHERE health_status = 'attention_required')::int AS attention_required,
          COUNT(*) FILTER (WHERE health_status = 'critical')::int AS critical,
          COUNT(*) FILTER (WHERE ${this.payingCondition()})::int AS paying
        FROM filtered
      ),
      page AS (
        SELECT
          filtered.*,
          (
            SELECT contact.merchant_whatsapp_phone
            FROM integrations contact
            WHERE contact.id = filtered.integration_id
          ) AS merchant_whatsapp_phone,
          ${sort.expression} AS sort_key,
          (${sort.expression})::text AS sort_value
        FROM filtered
        ${cursor}
        ORDER BY ${sort.expression} ${direction}, integration_id ${direction}
        LIMIT ${page.limit}
      )
      SELECT summary.*, page.*
      FROM summary
      LEFT JOIN page ON true
      ORDER BY page.sort_key ${direction}, page.integration_id ${direction}
    `);

    const resultRows = Array.from(result);
    const first = resultRows[0];
    const summary: AdminStoreSummaryRow = {
      currently_installed: Number(first?.currently_installed ?? 0),
      onboarding: Number(first?.onboarding ?? 0),
      activated: Number(first?.activated ?? 0),
      inactive: Number(first?.inactive ?? 0),
      uninstalled: Number(first?.uninstalled ?? 0),
      healthy: Number(first?.healthy ?? 0),
      attention_required: Number(first?.attention_required ?? 0),
      critical: Number(first?.critical ?? 0),
      paying: Number(first?.paying ?? 0),
    };
    const rows = resultRows.filter(
      (row): row is AdminStoreSummaryRow & AdminStorePageRow =>
        Boolean(row.integration_id),
    );

    return { summary, rows };
  }

  async findStoreById(
    integrationId: string,
    derivation: AdminStoreDerivation,
  ): Promise<AdminStoreDetailQueryRow | null> {
    const result = await this.db.execute<AdminStoreDetailQueryRow>(sql`
      WITH ${this.storePipeline(
        sql`,
        i.merchant_whatsapp_phone,
        i.default_language::text AS default_language,
        i.follow_up_enabled,
        i.follow_up_delay_minutes,
        i.escalation_enabled,
        i.acknowledgment_enabled,
        i.shipping_notifications_enabled,
        i.auto_cancel_enabled,
        i.quiet_hours_enabled,
        i.quiet_hours_start,
        i.quiet_hours_end,
        i.send_delay_minutes,
        i.shipping_currency,
        i.last_synced_at,
        (CASE WHEN i.paid_through_at > NOW() THEN i.paid_through_at END) AS paid_through_at,
        i.created_at`,
        sql`WHERE i.id = ${integrationId}`,
        derivation,
      )}
      SELECT * FROM stores
    `);

    return Array.from(result)[0] ?? null;
  }

  /**
   * Unique orders received over the last `days` days in `timeZone` (a
   * validated IANA name): counts per local day, and skip codes and
   * payment-method names over the whole window.
   */
  async findStoreOrderIntake(
    integrationId: string,
    timeZone: string,
    days: number,
  ): Promise<AdminStoreOrderIntakeRows> {
    const since = sql`((date_trunc('day', NOW() AT TIME ZONE ${timeZone}) - make_interval(days => ${days - 1}::int)) AT TIME ZONE ${timeZone}::text)`;
    const window = sql`b.integration_id = ${integrationId} AND b.bucket_start >= ${since}`;
    const [dayRows, reasonRows, methodRows] = await Promise.all([
      this.db.execute<AdminStoreOrderIntakeDayRow>(sql`
        SELECT
          to_char((b.bucket_start AT TIME ZONE ${timeZone})::date, 'YYYY-MM-DD') AS day,
          SUM(b.received)::int AS received,
          SUM(b.eligible)::int AS eligible,
          SUM(b.skipped)::int AS skipped
        FROM integration_order_intake b
        WHERE ${window}
        GROUP BY 1
        ORDER BY 1`),
      this.db.execute<AdminStoreOrderIntakeCountRow>(sql`
        SELECT entry.key AS key, SUM(entry.value::int)::int AS count
        FROM integration_order_intake b
        CROSS JOIN LATERAL jsonb_each_text(b.skipped_by_reason) entry
        WHERE ${window}
        GROUP BY entry.key
        ORDER BY count DESC, entry.key
        LIMIT 10`),
      this.db.execute<AdminStoreOrderIntakeCountRow>(sql`
        SELECT entry.key AS key, SUM(entry.value::int)::int AS count
        FROM integration_order_intake b
        CROSS JOIN LATERAL jsonb_each_text(b.payment_methods) entry
        WHERE ${window}
        GROUP BY entry.key
        ORDER BY count DESC, entry.key
        LIMIT 10`),
    ]);
    return {
      days: Array.from(dayRows),
      reasons: Array.from(reasonRows),
      paymentMethods: Array.from(methodRows),
    };
  }

  async findStoreVerificationTotals(
    integrationId: string,
  ): Promise<AdminStoreVerificationTotalsRow[]> {
    const eligibleForRate = confirmationRateEligibleSql(
      alias(schema.verifications, 'v'),
    );
    const result = await this.db.execute<AdminStoreVerificationTotalsRow>(sql`
      SELECT
        v.status::text AS status,
        ord.is_test,
        COUNT(*)::int AS count,
        COUNT(v.last_sent_at)::int AS sent,
        COUNT(*) FILTER (WHERE ${eligibleForRate})::int AS confirmation_rate_sent,
        COUNT(*) FILTER (WHERE ${eligibleForRate} AND v.confirmed_at IS NOT NULL)::int AS confirmation_rate_confirmed
      FROM orders ord
      INNER JOIN verifications v ON v.order_id = ord.id
      WHERE ord.integration_id = ${integrationId}
      GROUP BY v.status, ord.is_test
    `);

    return Array.from(result);
  }

  async findStoreVerifications(
    integrationId: string,
    filter: AdminStoreVerificationsFilter,
  ): Promise<{ rows: AdminStoreVerificationRow[]; totalCount: number }> {
    const conditions = [sql`ord.integration_id = ${integrationId}`];
    if (!filter.includeTest) conditions.push(sql`NOT ord.is_test`);
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(
        sql`v.status::text IN (${sql.join(
          filter.statuses.map((status) => sql`${status}`),
          sql`, `,
        )})`,
      );
    }
    const baseWhere = sql.join(conditions, sql` AND `);
    const cursorCondition = filter.cursor
      ? sql` AND (v.created_at, v.id) < (${filter.cursor.createdAt}::timestamptz, ${filter.cursor.id}::uuid)`
      : sql``;

    const [rows, counts] = await Promise.all([
      this.db.execute<AdminStoreVerificationRow>(sql`
        SELECT
          v.id,
          v.status::text AS status,
          v.metadata,
          ord.order_number,
          ord.external_order_id,
          ord.is_test,
          ord.customer_name,
          ord.customer_phone,
          ord.customer_country,
          ord.total_price::text AS total_price,
          ord.currency,
          v.attempts,
          v.follow_up_attempts,
          v.template_name,
          v.language_code,
          v.cancellation_source,
          v.created_at,
          v.last_sent_at,
          v.delivered_at,
          v.read_at,
          v.confirmed_at,
          v.canceled_at,
          v.expired_at,
          v.no_reply_at,
          v.follow_up_sent_at,
          v.updated_at,
          shipping.status AS shipping_status,
          shipping.reason_code AS shipping_reason_code,
          shipping.customer_reply AS shipping_customer_reply,
          -- A first confirmation awaiting review that no provider id shows
          -- went out: staff may confirm it was not sent and resend it.
          (
            SELECT d.id
            FROM verification_message_dispatches d
            WHERE d.verification_id = v.id
              AND d.kind = 'initial'
              AND d.state = 'outcome_unknown'
              AND d.provider_message_id IS NULL
            ORDER BY d.created_at DESC
            LIMIT 1
          ) AS resend_dispatch_id
        FROM orders ord
        INNER JOIN verifications v ON v.order_id = ord.id
        LEFT JOIN verification_shipping_notifications shipping
          ON shipping.verification_id = v.id
          AND shipping.org_id = v.org_id
          AND shipping.stage = 'shipped'
        WHERE ${baseWhere}${cursorCondition}
        ORDER BY v.created_at DESC, v.id DESC
        LIMIT ${filter.limit}
      `),
      this.db.execute<{ total: number | string }>(sql`
        SELECT COUNT(*)::int AS total
        FROM orders ord
        INNER JOIN verifications v ON v.order_id = ord.id
        WHERE ${baseWhere}
      `),
    ]);

    return {
      rows: Array.from(rows),
      totalCount: Number(Array.from(counts)[0]?.total ?? 0),
    };
  }

  /**
   * What became of the sends accepted in a range, by template and language,
   * across every store and source.
   *
   * A verification has one outcome: the customer confirmed, the customer
   * canceled, or it ran out to no-reply. A merchant's own confirmation or
   * cancellation is not a reply to a template and counts for none. The outcome
   * is credited to one dispatch only: the latest one accepted at or before it,
   * so a reply after a reminder counts for the reminder and not for the first
   * message as well.
   *
   * Rows are grouped on the recorded identity. Sends accepted before identity
   * was recorded share the group whose `variant_key` is NULL.
   */
  async findTemplateMetrics(
    filter: AdminTemplateMetricsFilter,
  ): Promise<AdminTemplateMetricsRow[]> {
    const result = await this.db.execute<AdminTemplateMetricsRow>(sql`
      ${this.creditedSends(filter)}
      SELECT
        template_variant_key AS variant_key,
        meta_template_name AS template_name,
        meta_language_code AS language_code,
        resolved_language AS language,
        ${TEMPLATE_METRIC_COUNTS}
      FROM credited
      GROUP BY template_variant_key, meta_template_name, meta_language_code, resolved_language
      ORDER BY template_variant_key NULLS LAST, meta_language_code, meta_template_name
    `);

    return Array.from(result);
  }

  /**
   * The same counts for one template, split by what each send was for: the
   * first message, the reminder or a test. Every purpose is returned, so a
   * purpose with no sends reads as zeros rather than being absent.
   */
  async findTemplateMetricsByPurpose(
    filter: AdminTemplateMetricsFilter,
    variantKey: string,
  ): Promise<AdminTemplatePurposeMetricsRow[]> {
    const result = await this.db.execute<AdminTemplatePurposeMetricsRow>(sql`
      ${this.creditedSends(filter)}
      SELECT
        template_purpose AS purpose,
        ${TEMPLATE_METRIC_COUNTS}
      FROM credited
      WHERE template_variant_key = ${variantKey}
        AND template_purpose IS NOT NULL
      GROUP BY template_purpose
      ORDER BY template_purpose
    `);

    return Array.from(result);
  }

  /**
   * The sends accepted in a range as the `credited` CTE: each with its
   * verification's outcome and whether that outcome is credited to it.
   */
  private creditedSends(filter: AdminTemplateMetricsFilter): SQL {
    const customerConfirmed = sql`v.confirmed_at IS NOT NULL AND v.confirmation_source IS DISTINCT FROM 'merchant_manual'`;
    const customerCanceled = sql`v.canceled_at IS NOT NULL AND (v.cancellation_source IS NULL OR v.cancellation_source = 'customer')`;
    const undeliverableVerification = verificationUndeliverableSql(
      alias(schema.verifications, 'v'),
    );
    // Historical receipts may have been projected only onto the verification.
    // Match that evidence to this dispatch before excluding it.
    const undeliverableDispatch = sql`(
      d.failed_at IS NOT NULL AND d.delivered_at IS NULL AND d.read_at IS NULL AND (
        d.metadata->>'providerErrorCode' IS NOT DISTINCT FROM ${NO_WHATSAPP_ERROR_CODE}
        OR EXISTS (
          SELECT 1 FROM provider_message_receipts receipt
          WHERE receipt.provider_message_id = d.provider_message_id
            AND receipt.status = 'failed'
            AND btrim(receipt.error_code) = ${NO_WHATSAPP_ERROR_CODE}
            AND receipt.occurred_at = d.failed_at
        )
        OR (d.kind::text IN ('initial', 'follow_up', 'test') AND ${undeliverableVerification}
          AND (d.failed_at = v.no_whatsapp_at
            OR (v.no_whatsapp_at IS NULL AND d.provider_message_id = v.wa_message_id)) IS TRUE)
      )
    )`;
    const testFilter = filter.includeTest ? sql`` : sql`AND NOT ord.is_test`;

    return sql`
      WITH sent AS (
        SELECT
          d.id,
          d.verification_id,
          d.accepted_at,
          d.delivered_at,
          d.read_at,
          d.template_variant_key,
          d.meta_template_name,
          d.meta_language_code,
          d.resolved_language,
          d.template_purpose,
          NOT ${undeliverableDispatch} AS eligible_for_confirmation_rate,
          (CASE
            WHEN ${customerConfirmed} THEN 'confirmed'
            WHEN ${customerCanceled} THEN 'canceled'
            WHEN v.no_reply_at IS NOT NULL THEN 'no_reply'
          END) AS outcome,
          (CASE
            WHEN ${customerConfirmed} THEN v.confirmed_at
            WHEN ${customerCanceled} THEN v.canceled_at
            WHEN v.no_reply_at IS NOT NULL THEN v.no_reply_at
          END) AS outcome_at
        FROM verification_message_dispatches d
        INNER JOIN verifications v ON v.id = d.verification_id
        INNER JOIN orders ord ON ord.id = v.order_id
        WHERE d.accepted_at >= ${filter.from}::timestamptz
          AND d.accepted_at < ${filter.toExclusive}::timestamptz
          -- A thank-you, deposit request or merchant reply is free-form text,
          -- not a template send.
          AND d.kind::text NOT IN ('acknowledgment', 'change_acknowledgment', 'deposit_request', 'deposit_reply', 'merchant_reply')
          ${testFilter}
      ),
      credited AS (
        SELECT
          sent.*,
          (sent.outcome IS NOT NULL
            AND sent.accepted_at <= sent.outcome_at
            AND NOT EXISTS (
              SELECT 1
              FROM verification_message_dispatches later
              WHERE later.verification_id = sent.verification_id
                AND (later.accepted_at, later.id) > (sent.accepted_at, sent.id)
                AND later.accepted_at <= sent.outcome_at
            )) AS has_outcome
        FROM sent
      )
    `;
  }

  /**
   * A paying store: installed, on a paid plan billed through the platform,
   * with billing live now. A lapsed paid-through period already reads as
   * cancelled in `subscription_status`.
   */
  private payingCondition(): SQL {
    return sql`(lifecycle_status <> 'uninstalled'
      AND NOT is_credit
      AND plan IN (${sql.join(
        PAYING_PLANS.map((plan) => sql`${plan}`),
        sql`, `,
      )})
      AND lower(btrim(COALESCE(subscription_status, ''))) IN ('active', 'paid_through'))`;
  }

  private listConditions(filter: AdminStoreListFilter): SQL {
    const conditions: SQL[] = [sql`true`];
    const search = filter.search?.trim().toLocaleLowerCase();
    if (search) {
      const pattern = `%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
      conditions.push(sql`(
        lower(COALESCE(store_name, organization_name)) LIKE ${pattern} ESCAPE '\\'
        OR lower(CASE WHEN platform_type = 'standalone' THEN NULL ELSE shop_domain END) LIKE ${pattern} ESCAPE '\\'
        OR lower(organization_name) LIKE ${pattern} ESCAPE '\\'
      )`);
    }
    if (filter.platform)
      conditions.push(sql`platform_type = ${filter.platform}`);
    if (filter.plan) conditions.push(sql`plan = ${filter.plan}`);
    if (filter.paying) conditions.push(this.payingCondition());
    if (filter.lifecycleStatus)
      conditions.push(sql`lifecycle_status = ${filter.lifecycleStatus}`);
    if (filter.onboardingStatus)
      conditions.push(sql`onboarding_status = ${filter.onboardingStatus}`);
    if (filter.healthStatus)
      conditions.push(sql`health_status = ${filter.healthStatus}`);
    if (filter.signal)
      conditions.push(
        sql`${filter.signal}::text = ANY(critical_signals || attention_signals)`,
      );
    if (filter.country)
      conditions.push(
        sql`upper(COALESCE(country_code, '')) = ${filter.country.toUpperCase()}`,
      );
    if (filter.customerCountry)
      conditions.push(
        sql`top_customer_country = ${filter.customerCountry.toUpperCase()}`,
      );
    if (filter.installedFrom)
      conditions.push(
        sql`installed_at >= ${filter.installedFrom}::timestamptz`,
      );
    if (filter.installedTo)
      conditions.push(sql`installed_at <= ${filter.installedTo}::timestamptz`);
    if (filter.lastActivityFrom || filter.lastActivityTo)
      conditions.push(sql`last_activity_at IS NOT NULL`);
    if (filter.lastActivityFrom)
      conditions.push(
        sql`last_activity_at >= ${filter.lastActivityFrom}::timestamptz`,
      );
    if (filter.lastActivityTo)
      conditions.push(
        sql`last_activity_at <= ${filter.lastActivityTo}::timestamptz`,
      );
    return sql.join(conditions, sql` AND `);
  }

  /**
   * CTEs ending in `stores`: the raw store row, then usage, credit and
   * milestone fallbacks, then lifecycle and health. List and detail share it,
   * so a store reads the same on both pages.
   */
  private storePipeline(
    extraColumns: SQL,
    where: SQL,
    derivation: AdminStoreDerivation,
  ): SQL {
    const planLimit = (limits: Record<string, number>) =>
      sql`(CASE plan ${sql.join(
        Object.entries(limits).map(
          ([plan, limit]) => sql`WHEN ${plan} THEN ${limit}::int`,
        ),
        sql` `,
      )} ELSE 0 END)`;
    const available = sql`GREATEST(COALESCE(credit_posted_balance, 0) - COALESCE(credit_held_credits, 0), 0)`;
    const signals = derivation.healthSignals({
      onboardingStatus: sql`onboarding_status`,
      installedAt: sql`installed_at`,
      onboardingCompletedAt: sql`onboarding_completed_at`,
      firstEligibleOrderAt: sql`first_eligible_order_at_effective`,
      firstResolvedAt: sql`first_resolved_at_effective`,
      uninstalledAt: sql`uninstalled_at`,
      usagePercent: sql`(CASE WHEN is_credit THEN 0 ELSE usage_percent END)`,
      failed24h: sql`failed_24h`,
      total24h: sql`total_24h`,
      failedWebhooks1h: sql`failed_webhooks_1h`,
      autoEnabled: sql`auto_confirmation_enabled`,
      billingStatus: sql`(CASE WHEN is_credit THEN NULL ELSE subscription_status END)`,
      lastActivityAt: sql`last_activity_at`,
      creditBalanceState: sql`credit_balance_state`,
      templateUnavailable: sql`template_unavailable`,
      templateDegraded: sql`template_degraded`,
      intakeReceived24h: sql`intake_received_24h`,
      intakeEligible24h: sql`intake_eligible_24h`,
      intakeSkipped24h: sql`intake_skipped_24h`,
      intakeBaseReceived: sql`intake_base_received`,
      intakeBaseEligible: sql`intake_base_eligible`,
      planBilled: sql`(NOT is_credit)`,
      uninstallPlanPaid: sql`uninstall_plan_paid`,
      uninstallWasActive: sql`uninstall_was_active`,
      hasPreviousInstall: sql`(previous_install_at IS NOT NULL)`,
      overageReportsStuck: sql`(COALESCE(overage_failed_reports, 0) + COALESCE(overage_overdue_reports, 0) > 0)`,
      overageCountDiffers: sql`COALESCE(overage_reconcile_shopify <> overage_reconcile_expected, false)`,
    });
    const paidPlans =
      derivation.paidPlanIds.length > 0
        ? sql`COALESCE(uninstall_plan_id, '') IN (${sql.join(
            derivation.paidPlanIds.map((plan) => sql`${plan}`),
            sql`, `,
          )})`
        : sql`false`;

    return sql`
      raw_stores AS (${this.storeQuery(extraColumns, where)}),
      fallback_stores AS (
        SELECT
          raw_stores.*,
          (platform_type IN (${sql.join(
            PREPAID_CREDIT_PLATFORMS.map((platform) => sql`${platform}`),
            sql`, `,
          )}) AND credit_account_status IS NOT NULL) AS is_credit,
          CASE WHEN platform_type = 'shopify'
            THEN COALESCE(NULLIF(${shopifyAllowanceSql(planLimit(derivation.planLimits))}, 0), usage_limit)
            ELSE COALESCE(NULLIF(usage_limit, 0), ${planLimit(derivation.legacyPlanLimits)})
          END AS usage_limit_effective,
          (NOT has_lifecycle AND platform_type <> 'shopify'
            AND first_eligible_order_at IS NULL
            AND derived_first_eligible_order_at IS NOT NULL) AS first_eligible_estimated,
          (NOT has_lifecycle AND platform_type <> 'shopify'
            AND first_resolved_at IS NULL
            AND derived_first_resolved_at IS NOT NULL) AS first_resolved_estimated
        FROM raw_stores
      ),
      measured_stores AS (
        SELECT
          fallback_stores.*,
          (CASE WHEN first_eligible_estimated THEN derived_first_eligible_order_at ELSE first_eligible_order_at END) AS first_eligible_order_at_effective,
          (CASE WHEN first_resolved_estimated THEN derived_first_resolved_at ELSE first_resolved_at END) AS first_resolved_at_effective,
          (CASE WHEN usage_limit_effective > 0
            THEN ROUND(usage_used::numeric * 100 / usage_limit_effective)::int
            ELSE 0 END) AS usage_percent,
          ${available} AS credit_available,
          (CASE WHEN COALESCE(credit_posted_balance, 0) < 0 THEN -credit_posted_balance ELSE 0 END) AS credit_debt,
          (CASE
            WHEN NOT is_credit THEN NULL
            WHEN COALESCE(credit_posted_balance, 0) < 0 THEN 'debt'
            WHEN ${available} = 0 AND COALESCE(credit_spare, 0) = 0 THEN 'zero'
            WHEN ${available} <= ${derivation.lowBalanceThreshold}::int THEN 'low'
            ELSE 'ok' END) AS credit_balance_state,
          ${paidPlans} AS uninstall_plan_paid
        FROM fallback_stores
      ),
      signaled_stores AS (
        SELECT
          measured_stores.*,
          (CASE
            WHEN uninstalled_at IS NOT NULL THEN 'uninstalled'
            WHEN NOT is_active THEN 'inactive'
            WHEN onboarding_status <> 'completed' THEN 'onboarding'
            WHEN first_resolved_at_effective IS NOT NULL THEN 'active'
            ELSE 'installed' END) AS lifecycle_status,
          (first_eligible_estimated OR first_resolved_estimated OR EXISTS (
            SELECT 1
            FROM jsonb_each_text(COALESCE(provenance, '{}'::jsonb)) provenance_entry
            WHERE provenance_entry.value LIKE 'estimated%'
          )) AS data_quality_estimated,
          ${signals.critical} AS critical_signals,
          ${signals.attention} AS attention_signals
        FROM measured_stores
      ),
      stores AS (
        SELECT
          signaled_stores.*,
          (CASE
            WHEN cardinality(critical_signals) > 0 THEN 'critical'
            WHEN cardinality(attention_signals) > 0 THEN 'attention_required'
            ELSE 'healthy' END) AS health_status,
          -- Shopify charges every 30 days from activation, so the next charge
          -- is the end of the current 30-day cycle; a trial's first charge is
          -- its activation date. Same cycle count as getBillingPeriodEndAt.
          (CASE
            WHEN lifecycle_status <> 'uninstalled'
              AND NOT is_credit
              AND plan IN (${sql.join(
                PAYING_PLANS.map((paying) => sql`${paying}`),
                sql`, `,
              )})
              AND lower(btrim(COALESCE(subscription_status, ''))) = 'active'
              AND billing_activated_at IS NOT NULL
            THEN (CASE
              WHEN billing_activated_at > NOW() THEN billing_activated_at
              ELSE billing_activated_at + (
                floor(floor(extract(epoch FROM (NOW() - billing_activated_at)) / 86400) / 30)::int + 1
              ) * interval '30 days'
            END)
          END) AS next_charge_at
        FROM signaled_stores
      )
    `;
  }

  private storeQuery(extraColumns: SQL, where: SQL): SQL {
    const templateHealth = templateHealthSql(sql`i`);
    return sql`
      SELECT
        i.id AS integration_id,
        i.org_id,
        i.platform_type,
        o.name AS organization_name,
        i.store_name,
        i.platform_store_url AS shop_domain,
        i.country_code,
        i.allowance_country_code,
        ${allowanceCountrySql()} AS resolved_allowance_country,
        customer_countries.top_customer_country,
        customer_countries.top_customer_country_share,
        COALESCE(customer_countries.customer_country_count, 0) AS customer_country_count,
        COALESCE(i.shop_timezone, i.timezone) AS timezone,
        COALESCE(i.is_active, false) AS is_active,
        i.onboarding_status::text AS onboarding_status,
        i.billing_plan_id::text AS plan,
        i.billing_activated_at,
        -- Effective status: a lapsed paid-through period reads as cancelled,
        -- so health and filters treat it like any ended plan.
        ${effectiveBillingStatusSql(sql`i.billing_status`, sql`i.paid_through_at`)} AS subscription_status,
        i.is_auto_verify_enabled AS auto_confirmation_enabled,
        COALESCE(l.installed_at, i.created_at) AS installed_at,
        l.uninstalled_at,
        l.onboarding_started_at,
        l.onboarding_completed_at,
        l.plan_selected_at,
        l.test_requested_at,
        l.test_delivered_at,
        l.first_eligible_order_at,
        l.first_message_delivered_at,
        l.first_customer_response_at,
        l.first_resolved_at,
        l.paid_subscription_activated_at,
        l.provenance,
        COALESCE(u.consumed_count, 0) AS usage_used,
        COALESCE(u.own_number_consumed, 0) AS own_number_used,
        ca.spare_credit AS credit_spare,
        (SELECT c.state FROM whatsapp_connections c WHERE c.org_id = i.org_id) AS whatsapp_state,
        (SELECT COALESCE(c.degraded_class, c.state_reason) FROM whatsapp_connections c WHERE c.org_id = i.org_id) AS whatsapp_reason,
        (SELECT d.sender_kind FROM verification_message_dispatches d WHERE d.org_id = i.org_id AND d.integration_id = i.id AND d.accepted_at IS NOT NULL AND d.kind::text IN ('initial','follow_up') AND COALESCE(d.metadata->>'billingExempt','false') <> 'true' ORDER BY d.accepted_at DESC, d.id DESC LIMIT 1) AS last_sender_kind,
        (SELECT d.sender_reason FROM verification_message_dispatches d WHERE d.org_id = i.org_id AND d.integration_id = i.id AND d.accepted_at IS NOT NULL AND d.kind::text IN ('initial','follow_up') AND COALESCE(d.metadata->>'billingExempt','false') <> 'true' ORDER BY d.accepted_at DESC, d.id DESC LIMIT 1) AS last_sender_reason,
        COALESCE(u.included_limit, 0) AS usage_limit,
        GREATEST(
          i.updated_at,
          verification_metrics.last_activity_at,
          webhook_metrics.last_activity_at,
          u.updated_at
        ) AS last_activity_at,
        app_opens.last_opened_at,
        COALESCE(app_opens.opened_days_30, 0) AS opened_days_30,
        COALESCE(verification_metrics.failed_24h, 0) AS failed_24h,
        COALESCE(verification_metrics.total_24h, 0) AS total_24h,
        COALESCE(webhook_metrics.failed_webhooks_1h, 0) AS failed_webhooks_1h,
        (l.integration_id IS NOT NULL) AS has_lifecycle,
        verification_metrics.first_eligible_order_at AS derived_first_eligible_order_at,
        verification_metrics.first_resolved_at AS derived_first_resolved_at,
        ca.status::text AS credit_account_status,
        ca.posted_balance AS credit_posted_balance,
        ca.held_credits AS credit_held_credits,
        (CASE WHEN ca.org_id IS NOT NULL THEN (
          SELECT COALESCE(sum(entry.quantity), 0)
          FROM credit_ledger_entries entry
          WHERE entry.org_id = i.org_id
            AND entry.type::text IN (${sql.join(
              CREDIT_FUNDING_TYPES.map((type) => sql`${type}`),
              sql`, `,
            )})
        ) END) AS credit_added,
        COALESCE(intake.received_24h, 0) AS intake_received_24h,
        COALESCE(intake.eligible_24h, 0) AS intake_eligible_24h,
        COALESCE(intake.skipped_24h, 0) AS intake_skipped_24h,
        COALESCE(intake.base_received, 0) AS intake_base_received,
        COALESCE(intake.base_eligible, 0) AS intake_base_eligible,
        intake.top_skip_reason AS intake_top_skip_reason,
        intake.top_payment_method AS intake_top_payment_method,
        -- Lifecycle rows written before uninstall facts were recorded fall
        -- back to the integration: billing_plan_id survives the uninstall, and
        -- a cancel time at the uninstall means the plan was live until then.
        (CASE WHEN l.uninstalled_at IS NOT NULL THEN COALESCE(l.uninstall_plan_id, i.billing_plan_id::text) END) AS uninstall_plan_id,
        (CASE
          WHEN l.uninstalled_at IS NULL THEN false
          WHEN l.uninstall_billing_status IS NOT NULL THEN
            lower(btrim(l.uninstall_billing_status)) IN ('active', 'paid_through')
            OR COALESCE(l.uninstall_paid_through_at > l.uninstalled_at, false)
          ELSE COALESCE(i.paid_through_at > l.uninstalled_at, false)
            OR (i.billing_activated_at IS NOT NULL
              AND i.billing_activated_at <= l.uninstalled_at
              AND COALESCE(i.billing_canceled_at >= l.uninstalled_at - INTERVAL '5 minutes', false))
          END) AS uninstall_was_active,
        (CASE WHEN l.uninstalled_at IS NOT NULL THEN COALESCE(l.uninstall_paid_through_at, CASE WHEN l.uninstall_billing_status IS NULL THEN i.paid_through_at END) END) AS uninstall_paid_through_at,
        previous_install.installed_at AS previous_install_at,
        previous_install.uninstalled_at AS previous_uninstalled_at,
        COALESCE(
          previous_install.uninstall_plan_id,
          CASE WHEN previous_install.integration_id IS NOT NULL
            AND i.billing_activated_at <= previous_install.uninstalled_at
            THEN i.billing_plan_id::text END
        ) AS previous_plan_id,
        ${templateHealth.unavailable} AS template_unavailable,
        ${templateHealth.degraded} AS template_degraded,
        COALESCE(overage_reports.failed_reports, 0) AS overage_failed_reports,
        COALESCE(overage_reports.overdue_reports, 0) AS overage_overdue_reports,
        overage_auth.reconcile_expected_quantity AS overage_reconcile_expected,
        overage_auth.reconcile_shopify_quantity AS overage_reconcile_shopify,
        overage_auth.reconciled_at AS overage_reconciled_at,
        ${storeDeletionFactsSql(sql`i`)}${extraColumns}
      FROM integrations i
      INNER JOIN organizations o ON o.id = i.org_id
      LEFT JOIN credit_accounts ca ON ca.org_id = i.org_id
      LEFT JOIN LATERAL (
        SELECT lifecycle.*
        FROM admin_store_lifecycles lifecycle
        WHERE lifecycle.integration_id = i.id
        ORDER BY (lifecycle.uninstalled_at IS NULL) DESC, lifecycle.installed_at DESC
        LIMIT 1
      ) l ON true
      LEFT JOIN LATERAL (
        SELECT usage.*
        FROM integration_monthly_usage usage
        WHERE usage.integration_id = i.id
        ORDER BY usage.period_start DESC
        LIMIT 1
      ) u ON true
      LEFT JOIN LATERAL (
        SELECT
          MAX(v.updated_at) AS last_activity_at,
          COUNT(*) FILTER (
            WHERE v.created_at >= NOW() - INTERVAL '24 hours' AND NOT ord.is_test
          )::int AS total_24h,
          COUNT(*) FILTER (
            WHERE v.created_at >= NOW() - INTERVAL '24 hours'
              AND v.status = 'failed'
              AND NOT ord.is_test
          )::int AS failed_24h,
          MIN(ord.created_at) FILTER (WHERE NOT ord.is_test) AS first_eligible_order_at,
          MIN(COALESCE(v.confirmed_at, v.canceled_at)) FILTER (
            WHERE NOT ord.is_test
          ) AS first_resolved_at
        FROM orders ord
        INNER JOIN verifications v ON v.order_id = ord.id
        WHERE ord.integration_id = i.id
      ) verification_metrics ON true
      LEFT JOIN LATERAL (
        SELECT
          MAX(w.updated_at) AS last_activity_at,
          COUNT(*) FILTER (
            WHERE w.updated_at >= NOW() - INTERVAL '1 hour'
              AND w.status = 'failed'
          )::int AS failed_webhooks_1h
        FROM webhook_events w
        WHERE w.integration_id = i.id
      ) webhook_metrics ON true
      -- Days the merchant opened Akeed: at most one row per store per day.
      LEFT JOIN LATERAL (
        SELECT
          MAX(opened.last_opened_at) AS last_opened_at,
          COUNT(*) FILTER (
            WHERE opened.day >= (NOW() AT TIME ZONE 'UTC')::date - 29
          )::int AS opened_days_30
        FROM merchant_app_open_days opened
        WHERE opened.integration_id = i.id
      ) app_opens ON true
      LEFT JOIN LATERAL (${customerCountriesSql(sql`i.id`)}) customer_countries ON true
      -- Unique orders received, from the hourly counts: the last 24 hours and
      -- the 7 days before them. An index range scan of at most 192 rows.
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(b.received) FILTER (WHERE b.bucket_start >= NOW() - INTERVAL '24 hours'), 0)::int AS received_24h,
          COALESCE(SUM(b.eligible) FILTER (WHERE b.bucket_start >= NOW() - INTERVAL '24 hours'), 0)::int AS eligible_24h,
          COALESCE(SUM(b.skipped) FILTER (WHERE b.bucket_start >= NOW() - INTERVAL '24 hours'), 0)::int AS skipped_24h,
          COALESCE(SUM(b.received) FILTER (WHERE b.bucket_start < NOW() - INTERVAL '24 hours'), 0)::int AS base_received,
          COALESCE(SUM(b.eligible) FILTER (WHERE b.bucket_start < NOW() - INTERVAL '24 hours'), 0)::int AS base_eligible,
          (
            SELECT reason.key
            FROM integration_order_intake rb
            CROSS JOIN LATERAL jsonb_each_text(rb.skipped_by_reason) reason
            WHERE rb.integration_id = i.id AND rb.bucket_start >= NOW() - INTERVAL '24 hours'
            GROUP BY reason.key
            ORDER BY SUM(reason.value::int) DESC, reason.key
            LIMIT 1
          ) AS top_skip_reason,
          (
            SELECT method.key
            FROM integration_order_intake mb
            CROSS JOIN LATERAL jsonb_each_text(mb.payment_methods) method
            WHERE mb.integration_id = i.id AND mb.bucket_start >= NOW() - INTERVAL '24 hours'
            GROUP BY method.key
            ORDER BY SUM(method.value::int) DESC, method.key
            LIMIT 1
          ) AS top_payment_method
        FROM integration_order_intake b
        WHERE b.integration_id = i.id
          AND b.bucket_start >= NOW() - INTERVAL '8 days'
      ) intake ON true
      -- The installation before the current one, when the store reinstalled.
      LEFT JOIN LATERAL (
        SELECT earlier.integration_id, earlier.installed_at, earlier.uninstalled_at, earlier.uninstall_plan_id
        FROM admin_store_lifecycles earlier
        WHERE earlier.integration_id = i.id
          AND l.uninstalled_at IS NULL
          AND earlier.uninstalled_at IS NOT NULL
          AND earlier.installed_at < l.installed_at
        ORDER BY earlier.installed_at DESC
        LIMIT 1
      ) previous_install ON true
      LEFT JOIN shopify_overage_authorizations overage_auth
        ON overage_auth.integration_id = i.id
      -- Extra-message reports Shopify refused, or still unsent two hours
      -- after they were due: the reporting worker needs staff.
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (WHERE c.report_status = 'failed')::int AS failed_reports,
          COUNT(*) FILTER (
            WHERE c.report_status IN ('pending', 'reversal_pending')
              AND c.report_due_at < NOW() - INTERVAL '2 hours'
          )::int AS overdue_reports
        FROM shopify_overage_charges c
        WHERE c.integration_id = i.id
          AND c.report_status IN ('pending', 'failed', 'reversal_pending')
      ) overage_reports ON true
      ${where}
    `;
  }
}

/**
 * Mirrors the Shopify limits in `resolvePeriodicPlanAllowances` for admin
 * usage totals and filters.
 */
function shopifyAllowanceSql(fixedPlanLimit: SQL): SQL {
  const activatedBefore = (cutoff: string) =>
    sql`(billing_activated_at IS NOT NULL AND billing_activated_at < ${cutoff}::timestamptz)`;
  const country = sql`resolved_allowance_country`;
  const inList = (codes: readonly string[]) =>
    codes.length === 0
      ? sql`false`
      : sql`${country} IN (${sql.join(
          codes.map((code) => sql`${code}`),
          sql`, `,
        )})`;
  const countryLimit = (planId: CountryAllowancePlanId) => {
    const byGroup = PLAN_ALLOWANCE_BY_GROUP[planId];
    const scaleOverride =
      planId === 'business'
        ? sql`WHEN ${inList(SCALE_EXTENDED_ALLOWANCE.countries)} THEN ${SCALE_EXTENDED_ALLOWANCE.limit}::int`
        : sql``;
    return sql`(CASE
    ${scaleOverride}
    WHEN ${inList(BASIC_ALLOWANCE_COUNTRIES.low)} THEN ${byGroup.low}::int
    WHEN ${inList(BASIC_ALLOWANCE_COUNTRIES.expensive)} THEN ${byGroup.expensive}::int
    ELSE ${byGroup.default}::int END)`;
  };
  const withFloors = (planId: CountryAllowancePlanId, limit: SQL) =>
    ALLOWANCE_FLOORS.filter((floor) => floor.planId === planId).reduce(
      (current, floor) =>
        sql`(CASE WHEN ${activatedBefore(floor.activatedBefore)} THEN GREATEST(${current}, ${floor.min}::int) ELSE ${current} END)`,
      limit,
    );
  // Plan ids are code constants, so they are inlined as enum literals.
  const countryPlans = sql.join(
    COUNTRY_PRICED_PLAN_IDS.map(
      (planId) =>
        sql`WHEN ${sql.raw(`'${planId}'`)} THEN ${withFloors(planId, countryLimit(planId))}`,
    ),
    sql` `,
  );
  return sql`(CASE plan
    WHEN 'starter' THEN (CASE WHEN ${activatedBefore(ALLOWANCE_CHANGE_EFFECTIVE_AT)} THEN ${GRANDFATHERED_STARTER_ALLOWANCE.includedLimit}::int ELSE ${fixedPlanLimit} END)
    ${countryPlans}
    ELSE ${fixedPlanLimit} END)`;
}
