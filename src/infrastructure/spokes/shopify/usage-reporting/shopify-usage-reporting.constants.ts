/**
 * BullMQ queue that reports Shopify extra messages to the App Events API and
 * compares Akeed's counts with Shopify's meter usage. The database is the
 * source of truth; a job only says "look for due work now".
 */
export const SHOPIFY_USAGE_REPORTING_QUEUE = 'shopify-usage-reporting';
export const SHOPIFY_USAGE_REPORT_JOB = 'shopify-usage.report';
export const SHOPIFY_USAGE_RECONCILE_JOB = 'shopify-usage.reconcile';
export const SHOPIFY_USAGE_REPORT_SCHEDULER =
  'shopify-usage-report-every-minute';
export const SHOPIFY_USAGE_RECONCILE_SCHEDULER =
  'shopify-usage-reconcile-daily';
export const SHOPIFY_USAGE_REPORT_EVERY_MS = 60_000;
export const SHOPIFY_USAGE_RECONCILE_EVERY_MS = 24 * 60 * 60_000;
/** A claimed charge comes back to the queue after this, if its worker died. */
export const SHOPIFY_USAGE_REPORT_LEASE_MS = 5 * 60_000;
/** Charges per run; one event per request, so a run stays short. */
export const SHOPIFY_USAGE_REPORT_BATCH = 50;

export interface ShopifyUsageReportSummary {
  claimed: number;
  reported: number;
  reversed: number;
  absorbed: number;
  held: number;
  retried: number;
  failed: number;
  /** Released or otherwise changed while its report was in flight. */
  superseded: number;
}

export interface ShopifyUsageReconcileSummary {
  checked: number;
  matched: number;
  mismatched: number;
  skipped: number;
  failed: number;
}
