import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import * as tables from '../src/infrastructure/database/schema';
import { OrderIntakeRepository } from '../src/infrastructure/database/repositories/order-intake.repository';
import { IntegrationsRepository } from '../src/infrastructure/database/repositories/integrations.repository';
import { MerchantAppOpensRepository } from '../src/infrastructure/database/repositories/merchant-app-opens.repository';
import {
  AdminQueryRepository,
  type AdminStoreListFilter,
} from '../src/modules/admin/admin-query.repository';
import { AdminHealthRuleService } from '../src/modules/admin/admin-health-rule.service';
import { resolveAllowanceCountry } from '../src/shared/billing/basic-allowance-countries';
import { resolvePeriodicPlanAllowances } from '../src/shared/billing/billing-plan';
import { getBillingPeriodEndAt } from '../src/shared/billing/billing-period';
import type { OrderIntakeRecord } from '../src/shared/commerce/order-intake.policy';
import {
  backfillOrderIntake,
  toIntakeRecord,
} from '../scripts/backfill-order-intake';

const h = creditUsageHarness();
const intake = new OrderIntakeRepository(h.db as never);
const admin = new AdminQueryRepository(h.db as never);
const rules = new AdminHealthRuleService(new ConfigService({}));
const HOUR = 60 * 60 * 1000;
// Fixed per run, so orders meant for one hour bucket never straddle two.
const RECENT = new Date(Date.now() - 2 * HOUR);
const BASELINE = new Date(Date.now() - 3 * 24 * HOUR);

beforeAll(async () => {
  await h.setup();
  await h.scaffold(tables.adminStoreLifecycles);
  await h.scaffold(tables.shopifyOfflineCredentials);
  await h.scaffold(tables.verificationShippingNotifications);
  await h.scaffold(tables.shopifyOverageAuthorizations);
  await h.scaffold(tables.shopifyOverageCharges);
  await h.client.unsafe(
    readFileSync(
      resolve(__dirname, '../drizzle/0119_merchant_app_opens.sql'),
      'utf8',
    ).replaceAll('--> statement-breakpoint', ''),
  );
  // Apply the real migration twice: it must be re-runnable. Its lifecycle
  // columns already exist on the scaffold, so those statements are no-ops.
  const migration = readFileSync(
    resolve(__dirname, '../drizzle/0099_admin_store_signals.sql'),
    'utf8',
  ).replaceAll('public.', `"${h.namespace}".`);
  for (let pass = 0; pass < 2; pass++)
    for (const statement of migration.split('--> statement-breakpoint'))
      if (statement.replace(/--.*$/gm, '').trim())
        await h.client.unsafe(statement);
});
afterAll(() => h.teardown());

function ago(ms: number) {
  return new Date(Date.now() - ms);
}

async function store(
  values: Partial<typeof tables.integrations.$inferInsert> = {},
) {
  const fixture = await h.merchant(0, 'shopify');
  await h.db
    .update(tables.integrations)
    .set({
      onboardingStatus: 'completed',
      isAutoVerifyEnabled: true,
      billingPlanId: 'pro',
      billingStatus: 'active',
      billingActivatedAt: ago(40 * 24 * HOUR).toISOString(),
      ...values,
    })
    .where(eq(tables.integrations.id, fixture.integrationId));
  return fixture;
}

function record(
  integrationId: string,
  overrides: Partial<OrderIntakeRecord> = {},
): OrderIntakeRecord {
  return {
    integrationId,
    externalOrderId: randomUUID(),
    receivedAt: RECENT,
    outcome: 'eligible',
    skipReason: null,
    paymentMethod: 'Cash on Delivery (COD)',
    ...overrides,
  };
}

async function orders(
  integrationId: string,
  count: number,
  overrides: Partial<OrderIntakeRecord> = {},
) {
  for (let index = 0; index < count; index++)
    await intake.record(record(integrationId, overrides));
}

it('includes shipping history only for the requested store and preserves pagination', async () => {
  const source = await store({ shippingNotificationsEnabled: false });
  const other = await store({ shippingNotificationsEnabled: true });
  const older = await h.verification(source);
  const newer = await h.verification(source);
  const foreign = await h.verification(other);
  await h.db
    .update(tables.verifications)
    .set({ createdAt: '2026-11-01T00:00:00Z' })
    .where(eq(tables.verifications.id, older.verificationId));
  await h.db.insert(tables.verificationShippingNotifications).values([
    {
      orgId: newer.orgId,
      verificationId: newer.verificationId,
      stage: 'shipped',
      trigger: 'fulfillment',
      status: 'read',
      customerReply: 'home',
    },
    {
      orgId: foreign.orgId,
      verificationId: foreign.verificationId,
      stage: 'shipped',
      trigger: 'fulfillment',
      status: 'failed',
      reasonCode: 'no_phone',
    },
  ]);

  const first = await admin.findStoreVerifications(source.integrationId, {
    includeTest: false,
    limit: 1,
  });
  expect(first.totalCount).toBe(2);
  expect(first.rows).toMatchObject([
    {
      id: newer.verificationId,
      shipping_status: 'read',
      shipping_reason_code: null,
      shipping_customer_reply: 'home',
    },
  ]);
  const next = await admin.findStoreVerifications(source.integrationId, {
    includeTest: false,
    limit: 1,
    cursor: { createdAt: first.rows[0].created_at, id: first.rows[0].id },
  });
  expect(next.totalCount).toBe(2);
  expect(next.rows).toMatchObject([
    { id: older.verificationId, shipping_status: null },
  ]);
  const otherPage = await admin.findStoreVerifications(other.integrationId, {
    includeTest: false,
    limit: 2,
  });
  expect(otherPage.rows).toMatchObject([
    {
      id: foreign.verificationId,
      shipping_status: 'failed',
      shipping_reason_code: 'no_phone',
    },
  ]);
});

const notCod = {
  outcome: 'skipped' as const,
  skipReason: 'non_cod_payment_method',
  paymentMethod: 'manual',
};

async function rowsFor(filter: AdminStoreListFilter = {}) {
  const { rows } = await admin.findStorePage(
    filter,
    { limit: 500, sort: 'installed_at', direction: 'desc' },
    {
      lowBalanceThreshold: 10,
      planLimits: { starter: 60, basic: 300, pro: 1000, business: 2500 },
      legacyPlanLimits: { starter: 30, basic: 300, pro: 1000, business: 2500 },
      paidPlanIds: ['basic', 'pro', 'business'],
      healthSignals: (columns) => rules.signalsSql(columns),
    },
  );
  return rows;
}

async function signalsOf(integrationId: string) {
  const row = (await rowsFor()).find(
    (candidate) => candidate.integration_id === integrationId,
  );
  if (!row) throw new Error('store missing from the list');
  return {
    critical: row.critical_signals,
    attention: row.attention_signals,
    row,
  };
}

async function buckets(integrationId: string) {
  return h.db
    .select()
    .from(tables.integrationOrderIntake)
    .where(eq(tables.integrationOrderIntake.integrationId, integrationId));
}

it('uses the configured Starter limit for a Shopify row that still stores 30', async () => {
  const { integrationId, orgId } = await store({ billingPlanId: 'starter' });
  await h.db.insert(tables.integrationMonthlyUsage).values({
    integrationId,
    orgId,
    periodStart: '2026-05-01',
    includedLimit: 30,
    consumedCount: 30,
  });

  const { row } = await signalsOf(integrationId);
  expect(row).toMatchObject({
    usage_limit_effective: 60,
    usage_percent: 50,
  });
});

it('matches runtime limits for Shopify store countries', async () => {
  // Before and after the Pro/Scale allowance change.
  const OLD = '2026-11-01T00:00:00Z';
  const NEW = '2027-01-10T00:00:00Z';
  const cases: Array<{
    plan: 'basic' | 'lite' | 'pro' | 'business';
    country?: string;
    activatedAt?: string;
    phone?: string;
    shop?: string;
    expected: number;
  }> = [
    { plan: 'lite', country: 'KW', expected: 60 },
    { plan: 'basic', country: 'KW', expected: 150 },
    { plan: 'basic', country: 'IQ', expected: 400 },
    { plan: 'lite', country: 'BR', expected: 150 },
    { plan: 'lite', country: 'MA', expected: 120 },
    {
      plan: 'basic',
      phone: '+9647901234567',
      shop: 'MA',
      expected: 400,
    },
    {
      plan: 'lite',
      phone: '+96551234567',
      shop: 'MA',
      expected: 60,
    },
    {
      plan: 'lite',
      phone: '+201001234567',
      country: 'KW',
      expected: 60,
    },
    {
      plan: 'lite',
      phone: '+923001234567',
      shop: 'KW',
      expected: 120,
    },
    { plan: 'pro', country: 'EG', activatedAt: NEW, expected: 1500 },
    { plan: 'pro', country: 'MA', activatedAt: NEW, expected: 800 },
    { plan: 'pro', country: 'KW', activatedAt: NEW, expected: 400 },
    { plan: 'pro', country: 'EG', activatedAt: OLD, expected: 1500 },
    { plan: 'pro', country: 'MA', activatedAt: OLD, expected: 1000 },
    { plan: 'pro', country: 'KW', activatedAt: OLD, expected: 1000 },
    { plan: 'business', country: 'EG', activatedAt: NEW, expected: 4000 },
    {
      plan: 'business',
      phone: '+905551234567',
      shop: 'MX',
      activatedAt: NEW,
      expected: 4000,
    },
    {
      plan: 'business',
      country: 'MX',
      phone: '+201001234567',
      activatedAt: NEW,
      expected: 3000,
    },
    { plan: 'business', activatedAt: NEW, expected: 2000 },
    { plan: 'business', country: 'MA', activatedAt: NEW, expected: 2000 },
    { plan: 'business', country: 'KW', activatedAt: NEW, expected: 1000 },
    { plan: 'business', country: 'EG', activatedAt: OLD, expected: 4000 },
    { plan: 'business', country: 'MA', activatedAt: OLD, expected: 2500 },
    { plan: 'business', country: 'KW', activatedAt: OLD, expected: 2500 },
    { plan: 'basic', country: 'KW', activatedAt: OLD, expected: 300 },
  ];
  const expectedLimits = new Map<string, number>();
  for (const testCase of cases) {
    const activatedAt = testCase.activatedAt ?? '2026-12-04T00:00:00Z';
    const fixture = await store({
      billingPlanId: testCase.plan,
      billingActivatedAt: activatedAt,
      allowanceCountryCode: testCase.country,
      merchantWhatsappPhone: testCase.phone,
      countryCode: testCase.shop,
    });
    const runtime = resolvePeriodicPlanAllowances(testCase.plan, 'shopify', {
      billingActivatedAt: activatedAt,
      allowanceCountryCode: resolveAllowanceCountry({
        allowanceCountryCode: testCase.country,
        merchantWhatsappPhone: testCase.phone,
        countryCode: testCase.shop,
      }),
    });
    expect(runtime.includedLimit).toBe(testCase.expected);
    expectedLimits.set(fixture.integrationId, testCase.expected);
  }
  const rows = (await rowsFor()).filter((row) =>
    expectedLimits.has(row.integration_id),
  );
  expect(rows).toHaveLength(cases.length);
  for (const row of rows) {
    expect(row.usage_limit_effective).toBe(
      expectedLimits.get(row.integration_id),
    );
  }
});

it('sums what a standalone account was given, leaving its sends out', async () => {
  const { integrationId, orgId } = await h.merchant(30);
  await h.adjust(orgId, -10);
  await h.adjust(orgId, 25);

  const { row } = await signalsOf(integrationId);
  expect(Number(row.credit_added)).toBe(45);
  expect(Number(row.credit_available)).toBe(45);
});

describe('order intake counts', () => {
  it('counts a store order once across duplicate and concurrent deliveries', async () => {
    const { integrationId } = await store();
    const first = record(integrationId, { externalOrderId: 'shopify-1001' });

    expect(await intake.record(first)).toBe(true);
    // A second Shopify delivery with another webhook id, and a retry.
    expect(await intake.record({ ...first, receivedAt: ago(HOUR) })).toBe(
      false,
    );
    const concurrent = record(integrationId, {
      externalOrderId: 'shopify-1002',
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => intake.record(concurrent)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);

    const [bucket] = await buckets(integrationId);
    expect(bucket).toMatchObject({ received: 2, eligible: 2, skipped: 0 });
    expect(bucket.paymentMethods).toEqual({ 'Cash on Delivery (COD)': 2 });
  });

  it('counts every skip reason and payment method, capping distinct names', async () => {
    const { integrationId } = await store();
    const reasons = [
      'non_cod_payment_method',
      'missing_payment_signal',
      'auto_verify_disabled',
      'onboarding_incomplete',
      'billing_not_active',
      'integration_inactive',
      'normalisation_failed',
      'invalid_phone',
    ];
    for (const reason of reasons)
      await intake.record(
        record(integrationId, {
          outcome: 'skipped',
          skipReason: reason,
          paymentMethod: `method ${reason}`,
        }),
      );
    for (let index = 0; index < 4; index++)
      await intake.record(
        record(integrationId, { paymentMethod: `  extra   ${index} ` }),
      );
    await intake.record(record(integrationId, { paymentMethod: null }));

    const [bucket] = await buckets(integrationId);
    expect(bucket).toMatchObject({ received: 13, eligible: 5, skipped: 8 });
    expect(bucket.skippedByReason).toEqual(
      Object.fromEntries(reasons.map((reason) => [reason, 1])),
    );
    expect(Object.keys(bucket.paymentMethods)).toHaveLength(11);
    expect(bucket.paymentMethods).toMatchObject({
      'extra 0': 1,
      'extra 1': 1,
      other: 3,
    });
  });

  it('keeps 90 days of rows', async () => {
    const { integrationId } = await store();
    await intake.record(
      record(integrationId, { receivedAt: ago(91 * 24 * HOUR) }),
    );
    await intake.record(
      record(integrationId, { receivedAt: ago(89 * 24 * HOUR) }),
    );

    const result = await intake.deleteOlderThan(ago(90 * 24 * HOUR));

    expect(result.orders).toBeGreaterThanOrEqual(1);
    expect(result.buckets).toBeGreaterThanOrEqual(1);
    expect(await buckets(integrationId)).toHaveLength(1);
    const ledger = await h.db
      .select()
      .from(tables.integrationOrderIntakeOrders)
      .where(
        eq(tables.integrationOrderIntakeOrders.integrationId, integrationId),
      );
    expect(ledger).toHaveLength(1);
  });
});

describe('orders_not_eligible', () => {
  async function codStore() {
    const fixture = await store();
    await orders(fixture.integrationId, 8, { receivedAt: BASELINE });
    return fixture;
  }

  it('is critical when a COD store suddenly skips every order', async () => {
    const { integrationId } = await codStore();
    await orders(integrationId, 13, notCod);

    const { critical, attention, row } = await signalsOf(integrationId);

    expect(critical).toContain('orders_not_eligible');
    expect(attention).not.toContain('orders_not_eligible');
    expect(row).toMatchObject({
      intake_received_24h: 13,
      intake_skipped_24h: 13,
      intake_top_skip_reason: 'non_cod_payment_method',
      intake_top_payment_method: 'manual',
    });
  });

  it('never fires for a store that never had COD orders', async () => {
    const { integrationId } = await store();
    await orders(integrationId, 6, {
      ...notCod,
      receivedAt: ago(4 * 24 * HOUR),
    });
    await orders(integrationId, 12, notCod);

    const { critical, attention } = await signalsOf(integrationId);

    expect([...critical, ...attention]).not.toContain('orders_not_eligible');
  });

  it('waits for at least 5 orders in the last 24 hours', async () => {
    const { integrationId } = await codStore();
    await orders(integrationId, 4, notCod);

    const { critical, attention } = await signalsOf(integrationId);

    expect([...critical, ...attention]).not.toContain('orders_not_eligible');
  });

  it('asks for attention when the eligible share falls by more than half', async () => {
    const { integrationId } = await codStore();
    await orders(integrationId, 2);
    await orders(integrationId, 4, notCod);

    const { critical, attention } = await signalsOf(integrationId);

    expect(critical).not.toContain('orders_not_eligible');
    expect(attention).toContain('orders_not_eligible');
  });

  it('stays quiet for a normal day', async () => {
    const { integrationId } = await codStore();
    await orders(integrationId, 5);
    await orders(integrationId, 1, notCod);

    const { critical, attention } = await signalsOf(integrationId);

    expect([...critical, ...attention]).not.toContain('orders_not_eligible');
  });
});

describe('lost paying stores', () => {
  const integrationsRepo = new IntegrationsRepository(
    h.db as never,
    new ConfigService({}),
  );

  async function installed(integrationId: string, orgId: string, at: Date) {
    await h.db.insert(tables.adminStoreLifecycles).values({
      orgId,
      integrationId,
      installedAt: at.toISOString(),
      onboardingCompletedAt: at.toISOString(),
    });
  }

  it('marks an uninstalled store that was on an active paid plan as critical', async () => {
    const paid = await store({ shopifySubscriptionId: 'gid://synthetic/1' });
    await installed(paid.integrationId, paid.orgId, ago(40 * 24 * HOUR));
    await integrationsRepo.markShopifyUninstalled(
      paid.integrationId,
      ago(2 * HOUR).toISOString(),
    );
    const free = await store({ billingPlanId: 'starter' });
    await installed(free.integrationId, free.orgId, ago(40 * 24 * HOUR));
    await integrationsRepo.markShopifyUninstalled(
      free.integrationId,
      ago(2 * HOUR).toISOString(),
    );

    const paidSignals = await signalsOf(paid.integrationId);
    const freeSignals = await signalsOf(free.integrationId);

    expect(paidSignals.critical).toEqual(['paid_store_uninstalled']);
    expect(paidSignals.attention).toEqual([]);
    expect(paidSignals.row).toMatchObject({
      uninstall_plan_id: 'pro',
      uninstall_was_active: true,
    });
    expect(paidSignals.row.uninstall_paid_through_at).not.toBeNull();
    expect(freeSignals.critical).toEqual([]);
    expect(freeSignals.attention).toEqual(['store_uninstalled']);

    const [lifecycle] = await h.db
      .select()
      .from(tables.adminStoreLifecycles)
      .where(eq(tables.adminStoreLifecycles.integrationId, paid.integrationId));
    expect(lifecycle).toMatchObject({
      uninstallPlanId: 'pro',
      uninstallBillingStatus: 'active',
    });
  });

  it('does not treat a paid plan that was already cancelled as a lost paying store', async () => {
    const cancelled = await store({
      billingStatus: 'cancelled',
      billingCanceledAt: ago(10 * 24 * HOUR).toISOString(),
    });
    await installed(
      cancelled.integrationId,
      cancelled.orgId,
      ago(40 * 24 * HOUR),
    );
    await integrationsRepo.markShopifyUninstalled(
      cancelled.integrationId,
      ago(2 * HOUR).toISOString(),
    );

    const { critical, attention } = await signalsOf(cancelled.integrationId);

    expect(critical).toEqual([]);
    expect(attention).toEqual(['store_uninstalled']);
  });

  it('says a reinstalled store lost its plan instead of subscription_blocked', async () => {
    const reinstalled = await store({ billingStatus: 'cancelled' });
    await h.db.insert(tables.adminStoreLifecycles).values({
      orgId: reinstalled.orgId,
      integrationId: reinstalled.integrationId,
      installedAt: ago(40 * 24 * HOUR).toISOString(),
      uninstalledAt: ago(26 * HOUR).toISOString(),
      uninstallPlanId: 'pro',
      uninstallBillingStatus: 'active',
    });
    await installed(
      reinstalled.integrationId,
      reinstalled.orgId,
      ago(25 * HOUR),
    );
    const blocked = await store({ billingStatus: 'frozen' });
    await installed(blocked.integrationId, blocked.orgId, ago(40 * 24 * HOUR));

    const lost = await signalsOf(reinstalled.integrationId);
    const frozen = await signalsOf(blocked.integrationId);

    expect(lost.critical).toContain('reinstalled_without_plan');
    expect(lost.critical).not.toContain('subscription_blocked');
    expect(lost.row).toMatchObject({ previous_plan_id: 'pro' });
    expect(lost.row.previous_uninstalled_at).not.toBeNull();
    expect(frozen.critical).toContain('subscription_blocked');
    expect(frozen.critical).not.toContain('reinstalled_without_plan');
  });

  it('does not fire for a reinstalled store that has a plan again', async () => {
    const back = await store();
    await h.db.insert(tables.adminStoreLifecycles).values({
      orgId: back.orgId,
      integrationId: back.integrationId,
      installedAt: ago(40 * 24 * HOUR).toISOString(),
      uninstalledAt: ago(26 * HOUR).toISOString(),
      uninstallPlanId: 'pro',
      uninstallBillingStatus: 'active',
    });
    await installed(back.integrationId, back.orgId, ago(25 * HOUR));

    const { critical } = await signalsOf(back.integrationId);

    expect(critical).not.toContain('reinstalled_without_plan');
  });
});

describe('extra-message billing', () => {
  async function overageCharge(
    fixture: { orgId: string; integrationId: string },
    values: Partial<typeof tables.shopifyOverageCharges.$inferInsert>,
  ) {
    const id = randomUUID();
    await h.db.insert(tables.shopifyOverageCharges).values({
      id,
      orgId: fixture.orgId,
      integrationId: fixture.integrationId,
      dispatchId: randomUUID(),
      periodStart: '2026-12-01',
      planId: 'pro',
      rateMicros: 25_000,
      amountMicros: 25_000,
      status: 'settled',
      reportKey: `akeed-ovg-${id}`,
      reversalKey: `akeed-ovr-${id}`,
      ...values,
    });
  }

  async function reconciled(
    fixture: { orgId: string; integrationId: string },
    akeed: number,
    shopify: number,
  ) {
    await h.db.insert(tables.shopifyOverageAuthorizations).values({
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
      status: 'on',
      capMicros: 10_000_000,
      consentedRateMicros: 25_000,
      consentedAt: ago(5 * 24 * HOUR).toISOString(),
      reconciledAt: ago(HOUR).toISOString(),
      reconcileExpectedQuantity: akeed,
      reconcileShopifyQuantity: shopify,
    });
  }

  it('is critical when a report failed or is long overdue', async () => {
    const failed = await store();
    await overageCharge(failed, { reportStatus: 'failed' });
    const late = await store();
    await overageCharge(late, {
      reportStatus: 'pending',
      reportDueAt: ago(3 * HOUR).toISOString(),
    });

    const failedSignals = await signalsOf(failed.integrationId);
    const lateSignals = await signalsOf(late.integrationId);

    expect(failedSignals.critical).toContain('extra_messages_billing');
    expect(failedSignals.row).toMatchObject({ overage_failed_reports: 1 });
    expect(lateSignals.critical).toContain('extra_messages_billing');
    expect(lateSignals.row).toMatchObject({ overage_overdue_reports: 1 });
  });

  it("asks for attention when Shopify's count differed at the last check", async () => {
    const differs = await store();
    await reconciled(differs, 3, 2);

    const { critical, attention, row } = await signalsOf(differs.integrationId);

    expect(critical).not.toContain('extra_messages_billing');
    expect(attention).toContain('extra_messages_billing');
    expect(Number(row.overage_reconcile_expected)).toBe(3);
    expect(Number(row.overage_reconcile_shopify)).toBe(2);
  });

  it('stays quiet for reports on time and matching counts', async () => {
    const healthy = await store();
    await reconciled(healthy, 2, 2);
    await overageCharge(healthy, {
      reportStatus: 'reported',
      reportedAt: ago(2 * HOUR).toISOString(),
    });
    await overageCharge(healthy, {
      reportStatus: 'pending',
      reportDueAt: ago(10 * 60_000).toISOString(),
    });

    const { critical, attention } = await signalsOf(healthy.integrationId);

    expect([...critical, ...attention]).not.toContain('extra_messages_billing');
  });
});

describe('signal filter', () => {
  it('returns only stores carrying the signal', async () => {
    const skipping = await store();
    await orders(skipping.integrationId, 8, { receivedAt: BASELINE });
    await orders(skipping.integrationId, 9, notCod);
    const healthy = await store();
    await orders(healthy.integrationId, 8, { receivedAt: BASELINE });
    await orders(healthy.integrationId, 6);

    const rows = await rowsFor({ signal: 'orders_not_eligible' });
    const ids = rows.map((row) => row.integration_id);

    expect(ids).toContain(skipping.integrationId);
    expect(ids).not.toContain(healthy.integrationId);
    for (const row of rows)
      expect([...row.critical_signals, ...row.attention_signals]).toContain(
        'orders_not_eligible',
      );
  });
});

describe('next charge', () => {
  async function nextChargeOf(integrationId: string) {
    const { row } = await signalsOf(integrationId);
    return row.next_charge_at;
  }

  it('is the end of the current 30-day cycle for an active paid store', async () => {
    const activatedAt = ago(40 * 24 * HOUR);
    const paid = await store({ billingActivatedAt: activatedAt.toISOString() });

    const next = await nextChargeOf(paid.integrationId);

    expect(new Date(next!).getTime()).toBe(
      new Date(getBillingPeriodEndAt(activatedAt)!).getTime(),
    );
  });

  it('is the first charge date while the store is still in its trial', async () => {
    const firstCharge = new Date(Date.now() + 5 * 24 * HOUR);
    const trial = await store({
      billingActivatedAt: firstCharge.toISOString(),
    });

    const next = await nextChargeOf(trial.integrationId);

    expect(new Date(next!).getTime()).toBe(firstCharge.getTime());
  });

  it('is empty for a one-time plan and for a plan that is no longer active', async () => {
    const starter = await store({ billingPlanId: 'starter' });
    const cancelled = await store({ billingStatus: 'cancelled' });
    const frozen = await store({ billingStatus: 'frozen' });

    expect(await nextChargeOf(starter.integrationId)).toBeNull();
    expect(await nextChargeOf(cancelled.integrationId)).toBeNull();
    expect(await nextChargeOf(frozen.integrationId)).toBeNull();
  });

  it('sorts by the date with stores that have none last', async () => {
    const soon = await store({
      billingActivatedAt: ago(29 * 24 * HOUR).toISOString(),
    });
    const none = await store({ billingStatus: 'cancelled' });

    const { rows } = await admin.findStorePage(
      {},
      { limit: 500, sort: 'next_charge', direction: 'asc' },
      {
        lowBalanceThreshold: 10,
        planLimits: { starter: 60, basic: 300, pro: 1000, business: 2500 },
        legacyPlanLimits: {
          starter: 30,
          basic: 300,
          pro: 1000,
          business: 2500,
        },
        paidPlanIds: ['basic', 'pro', 'business'],
        healthSignals: (columns) => rules.signalsSql(columns),
      },
    );
    const ids = rows.map((row) => row.integration_id);

    expect(ids.indexOf(soon.integrationId)).toBeLessThan(
      ids.indexOf(none.integrationId),
    );
    expect(rows[rows.length - 1].next_charge_at).toBeNull();
  });
});

describe('store details order intake', () => {
  it('groups unique orders by local day with reasons and payment methods', async () => {
    const { integrationId } = await store();
    await orders(integrationId, 3, { receivedAt: BASELINE });
    await orders(integrationId, 5, notCod);

    const result = await admin.findStoreOrderIntake(
      integrationId,
      'Africa/Cairo',
      7,
    );

    expect(
      result.days.reduce((sum, day) => sum + Number(day.received), 0),
    ).toBe(8);
    expect(result.reasons).toEqual([
      { key: 'non_cod_payment_method', count: 5 },
    ]);
    expect(result.paymentMethods).toEqual([
      { key: 'manual', count: 5 },
      { key: 'Cash on Delivery (COD)', count: 3 },
    ]);
  });
});

describe('order intake backfill', () => {
  async function event(
    integrationId: string,
    orgId: string,
    values: {
      status: 'completed' | 'skipped';
      lastError?: string;
      id: number;
      gateway: string;
    },
  ) {
    await h.db.insert(tables.webhookEvents).values({
      platform: 'shopify',
      jobType: 'order.create',
      idempotencyKey: randomUUID(),
      storeDomain: `${orgId}.myshopify.com`,
      orgId,
      integrationId,
      status: values.status,
      lastError: values.lastError ?? null,
      rawPayload: {
        id: values.id,
        payment_gateway_names: [values.gateway],
        phone: '+201000000000',
      },
      receivedAt: ago(3 * HOUR).toISOString(),
    });
  }

  it('maps finished events and leaves out events without a trusted store', () => {
    const base = {
      id: randomUUID(),
      integration_id: randomUUID(),
      platform: 'shopify',
      idempotency_key: 'k',
      last_error: null,
      raw_payload: { id: 9, gateway: 'manual' },
      received_at: '2026-11-10T16:13:00.000Z',
    };
    expect(toIntakeRecord({ ...base, status: 'completed' })).toMatchObject({
      externalOrderId: '9',
      outcome: 'eligible',
      paymentMethod: 'manual',
    });
    expect(
      toIntakeRecord({
        ...base,
        status: 'skipped',
        last_error: 'non_cod_payment_method',
      }),
    ).toMatchObject({
      outcome: 'skipped',
      skipReason: 'non_cod_payment_method',
    });
    expect(
      toIntakeRecord({
        ...base,
        status: 'skipped',
        last_error: 'source_identity_mismatch',
      }),
    ).toBeNull();
    expect(toIntakeRecord({ ...base, status: 'failed' })).toBeNull();
    expect(
      toIntakeRecord({ ...base, integration_id: null, status: 'completed' }),
    ).toBeNull();
  });

  it('writes nothing on a dry run and counts each order once on apply', async () => {
    const { integrationId, orgId } = await store();
    await event(integrationId, orgId, {
      status: 'completed',
      id: 1,
      gateway: 'Cash on Delivery (COD)',
    });
    // The same order delivered twice under two webhook ids.
    await event(integrationId, orgId, {
      status: 'skipped',
      lastError: 'non_cod_payment_method',
      id: 2,
      gateway: 'manual',
    });
    await event(integrationId, orgId, {
      status: 'skipped',
      lastError: 'non_cod_payment_method',
      id: 2,
      gateway: 'manual',
    });

    const dry = await backfillOrderIntake(h.db as never);
    expect(dry.stores.get(integrationId)).toEqual({
      orders: 2,
      eligible: 1,
      skipped: { non_cod_payment_method: 1 },
      paymentMethods: { 'Cash on Delivery (COD)': 1, manual: 1 },
    });
    expect(dry.counted).toBe(0);
    expect(await buckets(integrationId)).toHaveLength(0);

    const applied = await backfillOrderIntake(h.db as never, { apply: true });
    expect(applied.counted).toBeGreaterThanOrEqual(2);
    const [bucket] = await buckets(integrationId);
    expect(bucket).toMatchObject({ received: 2, eligible: 1, skipped: 1 });

    const again = await backfillOrderIntake(h.db as never, { apply: true });
    expect(again.counted).toBe(0);
    const [unchanged] = await buckets(integrationId);
    expect(unchanged.received).toBe(2);
  });
});

describe('merchant app opens', () => {
  const opens = new MerchantAppOpensRepository(h.db as never);
  const DAY = 24 * HOUR;
  const derivation = {
    lowBalanceThreshold: 10,
    planLimits: { starter: 60, basic: 300, pro: 1000, business: 2500 },
    legacyPlanLimits: { starter: 30, basic: 300, pro: 1000, business: 2500 },
    paidPlanIds: ['basic', 'pro', 'business'],
    healthSignals: (columns: Parameters<typeof rules.signalsSql>[0]) =>
      rules.signalsSql(columns),
  };

  it('keeps one row per day, moves it at most hourly and counts the last 30 days', async () => {
    const { integrationId, orgId } = await store();
    const updatedAt = async () =>
      (
        await h.db
          .select({ value: tables.integrations.updatedAt })
          .from(tables.integrations)
          .where(eq(tables.integrations.id, integrationId))
      )[0].value;
    const before = await updatedAt();
    const record = (at: Date) =>
      opens.recordOpen({ orgId, integrationId, openedAt: at.toISOString() });
    const today = new Date(
      Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate(),
        0,
        5,
      ),
    );
    await record(today);
    await record(new Date(today.getTime() + 30 * 60_000));
    await record(new Date(today.getTime() - 2 * DAY));
    await record(new Date(today.getTime() - 40 * DAY));

    const rows = await h.db
      .select()
      .from(tables.merchantAppOpenDays)
      .where(eq(tables.merchantAppOpenDays.integrationId, integrationId));
    expect(rows).toHaveLength(3);
    // Thirty minutes later is inside the hour, so today's time stays put.
    expect(
      rows.some((row) => Date.parse(row.lastOpenedAt) === today.getTime()),
    ).toBe(true);

    await record(new Date(today.getTime() + 2 * HOUR));
    const detail = await admin.findStoreById(integrationId, derivation);
    expect(Date.parse(detail?.last_opened_at ?? '')).toBe(
      today.getTime() + 2 * HOUR,
    );
    expect(Number(detail?.opened_days_30)).toBe(2);
    // An open is not store activity: it never moves the integration row.
    expect(await updatedAt()).toBe(before);
  });

  it('sorts the store list by last opened, never-opened stores last', async () => {
    const recent = await store();
    const older = await store();
    const never = await store();
    await opens.recordOpen({
      orgId: recent.orgId,
      integrationId: recent.integrationId,
      openedAt: ago(HOUR).toISOString(),
    });
    await opens.recordOpen({
      orgId: older.orgId,
      integrationId: older.integrationId,
      openedAt: ago(3 * DAY).toISOString(),
    });

    const { rows } = await admin.findStorePage(
      {},
      { limit: 500, sort: 'last_opened', direction: 'desc' },
      derivation,
    );
    const order = rows
      .map((row) => row.integration_id)
      .filter((id) =>
        [
          recent.integrationId,
          older.integrationId,
          never.integrationId,
        ].includes(id),
      );
    expect(order).toEqual([
      recent.integrationId,
      older.integrationId,
      never.integrationId,
    ]);
  });

  it("deletes a store's opens with the store", async () => {
    const { integrationId, orgId } = await store();
    await opens.recordOpen({
      orgId,
      integrationId,
      openedAt: new Date().toISOString(),
    });
    await h.db
      .delete(tables.integrations)
      .where(eq(tables.integrations.id, integrationId));
    const rows = await h.db
      .select()
      .from(tables.merchantAppOpenDays)
      .where(eq(tables.merchantAppOpenDays.integrationId, integrationId));
    expect(rows).toHaveLength(0);
  });
});
