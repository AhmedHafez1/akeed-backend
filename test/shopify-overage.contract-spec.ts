import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import { standaloneCreditBillingConfigService } from './contracts/standalone-credit-billing-config';
import { PeriodicPlanAccounting } from '../src/infrastructure/database/repositories/periodic-plan-accounting';
import { UsageAccountingRouter } from '../src/infrastructure/database/repositories/usage-accounting.router';
import { VerificationMessageDispatchesRepository } from '../src/infrastructure/database/repositories/verification-message-dispatches.repository';
import { ShopifyOverageReportsRepository } from '../src/infrastructure/database/repositories/shopify-overage-reports.repository';
import { ShopifyOverageAuthorizationsRepository } from '../src/infrastructure/database/repositories/shopify-overage-authorizations.repository';
import { ShopifyUsageReportingService } from '../src/infrastructure/spokes/shopify/usage-reporting/shopify-usage-reporting.service';
import type { ShopifyAppEventsClient } from '../src/infrastructure/spokes/shopify/usage-reporting/shopify-app-events.client';
import type { ShopifyPartnerSubscriptionClient } from '../src/infrastructure/spokes/shopify/services/shopify-partner-subscription.client';
import * as tables from '../src/infrastructure/database/schema';
import {
  overageReportKey,
  overageReversalKey,
} from '../src/shared/billing/overage.policy';

const h = creditUsageHarness({
  overage: {
    SHOPIFY_OVERAGE_ENABLED: 'true',
    SHOPIFY_OVERAGE_PILOT_SHOPS: '*',
    SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES: '30',
  },
});

beforeAll(async () => {
  await h.setup();
  await h.scaffold(tables.usageAlerts);
  const statements = [
    '0120_shopify_overage.sql',
    '0122_shopify_overage_reconciliation.sql',
  ]
    .map((name) => readFileSync(resolve(__dirname, '../drizzle', name), 'utf8'))
    .map((sql) => sql.replaceAll('"public"', `"${h.namespace}"`))
    .flatMap((sql) => sql.split('--> statement-breakpoint'))
    .filter((part) => part.replace(/--.*$/gm, '').trim());
  await h.client.begin(async (tx) => {
    for (const statement of statements) await tx.unsafe(statement);
  });
});
afterAll(() => h.teardown());

async function store() {
  return h.merchant(0, 'shopify');
}

async function charge(
  fixture: { orgId: string; integrationId: string },
  values: Partial<typeof tables.shopifyOverageCharges.$inferInsert> = {},
) {
  const id = randomUUID();
  const [row] = await h.db
    .insert(tables.shopifyOverageCharges)
    .values({
      id,
      orgId: fixture.orgId,
      integrationId: fixture.integrationId,
      dispatchId: randomUUID(),
      periodStart: '2026-12-01',
      planId: 'pro',
      rateMicros: 25_000,
      amountMicros: 25_000,
      destinationCountry: 'MA',
      reportKey: overageReportKey(id),
      reversalKey: overageReversalKey(id),
      ...values,
    })
    .returning();
  return row;
}

/** Drizzle wraps the Postgres error; surface it so trigger text matches. */
async function pg<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    throw (error as { cause?: unknown }).cause ?? error;
  }
}

async function setCharge(
  id: string,
  values: Partial<typeof tables.shopifyOverageCharges.$inferInsert>,
) {
  await pg(
    h.db
      .update(tables.shopifyOverageCharges)
      .set(values)
      .where(eq(tables.shopifyOverageCharges.id, id)),
  );
}

describe('0120 extra-message schema', () => {
  it('adds zeroed overage counters that cannot go negative', async () => {
    const fixture = await store();
    const [usage] = await h.db
      .insert(tables.integrationMonthlyUsage)
      .values({
        orgId: fixture.orgId,
        integrationId: fixture.integrationId,
        periodStart: '2026-12-01',
        includedLimit: 1000,
      })
      .returning();
    expect(usage).toMatchObject({ overageConsumed: 0, overageMicros: 0 });
    await expect(
      h.db
        .update(tables.integrationMonthlyUsage)
        .set({ overageMicros: -1 })
        .where(eq(tables.integrationMonthlyUsage.id, usage.id)),
    ).rejects.toThrow();
  });

  it('turns extra messages on only with a cap and recorded consent', async () => {
    const fixture = await store();
    const base = {
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
    };
    await expect(
      h.db
        .insert(tables.shopifyOverageAuthorizations)
        .values({ ...base, status: 'on', capMicros: 25_000_000 }),
    ).rejects.toThrow();
    await h.db.insert(tables.shopifyOverageAuthorizations).values({
      ...base,
      status: 'on',
      capMicros: 25_000_000,
      consentedRateMicros: 25_000,
      consentedAt: new Date().toISOString(),
    });
  });

  it('keeps charge terms fixed and moves status only forward', async () => {
    const fixture = await store();
    const row = await charge(fixture);
    expect(row).toMatchObject({ status: 'reserved', reportStatus: 'not_due' });
    await expect(setCharge(row.id, { amountMicros: 50_000 })).rejects.toThrow(
      /immutable/,
    );
    await setCharge(row.id, {
      status: 'settled',
      settledAt: new Date().toISOString(),
      reportStatus: 'pending',
    });
    await expect(setCharge(row.id, { status: 'reserved' })).rejects.toThrow(
      /previous state/,
    );
    await setCharge(row.id, { reportStatus: 'reported' });
    await expect(
      setCharge(row.id, { reportStatus: 'pending' }),
    ).rejects.toThrow(/reported again/);
    await setCharge(row.id, {
      status: 'released',
      reportStatus: 'reversal_pending',
    });
    await expect(setCharge(row.id, { status: 'settled' })).rejects.toThrow(
      /previous state/,
    );
  });

  it('rejects an amount that differs from the rate and an oversized key', async () => {
    const fixture = await store();
    await expect(charge(fixture, { amountMicros: 30_000 })).rejects.toThrow();
    await expect(
      charge(fixture, { reportKey: 'k'.repeat(65) }),
    ).rejects.toThrow();
  });

  it('allows one live charge per dispatch and a new one after release', async () => {
    const fixture = await store();
    const dispatchId = randomUUID();
    const first = await charge(fixture, { dispatchId });
    await expect(charge(fixture, { dispatchId })).rejects.toThrow();
    await setCharge(first.id, { status: 'released', releaseReason: 'failed' });
    await expect(charge(fixture, { dispatchId })).resolves.toBeDefined();
  });

  it('blocks direct deletes and truncation but follows store deletion', async () => {
    const fixture = await store();
    const row = await charge(fixture);
    await h.db.insert(tables.shopifyOverageAuthorizations).values({
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
      promptDismissedAt: new Date().toISOString(),
    });
    await expect(
      pg(
        h.db
          .delete(tables.shopifyOverageCharges)
          .where(eq(tables.shopifyOverageCharges.id, row.id)),
      ),
    ).rejects.toThrow(/kept/);
    await expect(
      h.client.unsafe('TRUNCATE shopify_overage_charges'),
    ).rejects.toThrow(/kept/);

    await h.client`DELETE FROM integration_monthly_usage WHERE org_id = ${fixture.orgId}`;
    await h.client`DELETE FROM integrations WHERE id = ${fixture.integrationId}`;
    const left = await h.client`
      SELECT (SELECT count(*) FROM shopify_overage_charges WHERE integration_id = ${fixture.integrationId})::int AS charges,
             (SELECT count(*) FROM shopify_overage_authorizations WHERE integration_id = ${fixture.integrationId})::int AS authorizations`;
    expect(left[0]).toEqual({ charges: 0, authorizations: 0 });
  });

  it('records each extra-message notice once per period', async () => {
    const fixture = await store();
    const alert = {
      orgId: fixture.orgId,
      integrationId: fixture.integrationId,
      kind: 'overage',
      cycleKey: '2026-12-01',
    } as const;
    for (const level of [
      'started',
      'cap_near',
      'cap_reached',
      'not_authorized',
    ])
      await h.client`INSERT INTO usage_alerts (org_id, integration_id, kind, level, cycle_key)
        VALUES (${alert.orgId}, ${alert.integrationId}, ${alert.kind}, ${level}, ${alert.cycleKey})`;
    await expect(
      h.client`INSERT INTO usage_alerts (org_id, integration_id, kind, level, cycle_key)
        VALUES (${alert.orgId}, ${alert.integrationId}, ${alert.kind}, 'started', ${alert.cycleKey})`,
    ).rejects.toThrow();
    await expect(
      h.client`INSERT INTO usage_alerts (org_id, integration_id, kind, level, cycle_key)
        VALUES (${alert.orgId}, ${alert.integrationId}, ${alert.kind}, '80', '2026-12-02')`,
    ).rejects.toThrow();
    await h.client`INSERT INTO usage_alerts (org_id, integration_id, kind, level, cycle_key)
      VALUES (${alert.orgId}, ${alert.integrationId}, 'plan_usage', '80', ${alert.cycleKey})`;
  });

  it('keeps message cost history by effective date', async () => {
    await h.client`INSERT INTO message_cost_rates (country_code, cost_micros, effective_from)
      VALUES ('MA', 23000, '2026-01-01'), ('MA', 24000, '2027-01-01'), ('*', 10000, '2026-01-01')`;
    await expect(
      h.client`INSERT INTO message_cost_rates (country_code, cost_micros, effective_from) VALUES ('Morocco', 1, '2026-01-01')`,
    ).rejects.toThrow();
  });
});

/** An Egyptian store on App Pricing with the meter, and saved period usage. */
async function exhaustedMeteredStore(
  authorization: { status?: 'on' | 'off'; capMicros?: number } | null = {},
  planId: 'pro' | 'business' = 'pro',
) {
  const fixture = await store();
  await h.db
    .update(tables.integrations)
    .set({
      billingPlanId: planId,
      billingActivatedAt: new Date(Date.now() - 86_400_000).toISOString(),
      allowanceCountryCode: 'EG',
      shopifyHostedBilling: true,
      shopifyHostedUsageMetered: true,
    })
    .where(eq(tables.integrations.id, fixture.integrationId));
  if (authorization)
    await h.db.insert(tables.shopifyOverageAuthorizations).values({
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
      status: authorization.status ?? 'on',
      capMicros: authorization.capMicros ?? 25_000_000,
      consentedRateMicros: planId === 'business' ? 20_000 : 25_000,
      consentedAt: new Date().toISOString(),
    });
  const first = await h.verification(fixture);
  const claimed = await h.dispatches.claim(first);
  expect(claimed).toMatchObject({ outcome: 'claimed' });
  const [usage] = await h.db
    .select()
    .from(tables.integrationMonthlyUsage)
    .where(
      eq(tables.integrationMonthlyUsage.integrationId, fixture.integrationId),
    );
  await h.db
    .update(tables.integrationMonthlyUsage)
    .set({ consumedCount: usage.includedLimit })
    .where(eq(tables.integrationMonthlyUsage.id, usage.id));
  return { ...fixture, usageId: usage.id, includedLimit: usage.includedLimit };
}

async function usageOf(id: string) {
  const [usage] = await h.db
    .select()
    .from(tables.integrationMonthlyUsage)
    .where(eq(tables.integrationMonthlyUsage.id, id));
  return usage;
}

async function chargesFor(dispatchId: string) {
  return h.db
    .select()
    .from(tables.shopifyOverageCharges)
    .where(eq(tables.shopifyOverageCharges.dispatchId, dispatchId))
    .orderBy(tables.shopifyOverageCharges.createdAt);
}

async function claimOne(fixture: { orgId: string; integrationId: string }) {
  const result = await h.dispatches.claim(await h.verification(fixture));
  if (result.outcome !== 'claimed') return { result, dispatch: undefined };
  return { result, dispatch: result.dispatch };
}

describe('extra-message reservation', () => {
  it('charges one extra message past the allowance and settles it on acceptance', async () => {
    const fixture = await exhaustedMeteredStore();
    const { dispatch } = await claimOne(fixture);
    expect(dispatch).toMatchObject({ billingPool: 'overage', billingCost: 1 });
    expect(await usageOf(fixture.usageId)).toMatchObject({
      consumedCount: fixture.includedLimit,
      overageConsumed: 1,
      overageMicros: 25_000,
      blockedCount: 0,
    });
    expect(await chargesFor(dispatch!.id)).toEqual([
      expect.objectContaining({
        status: 'reserved',
        reportStatus: 'not_due',
        rateMicros: 25_000,
        planId: 'pro',
      }),
    ]);

    await h.acceptance(dispatch!);
    await h.acceptance(dispatch!);
    const [charge] = await chargesFor(dispatch!.id);
    expect(charge).toMatchObject({
      status: 'settled',
      reportStatus: 'pending',
    });
    expect(
      new Date(charge.reportDueAt!).getTime() -
        new Date(charge.settledAt!).getTime(),
    ).toBe(30 * 60_000);
  });

  it('uses the expanded Scale allowance before charging extra messages', async () => {
    const fixture = await exhaustedMeteredStore({}, 'business');
    const usageTable = tables.integrationMonthlyUsage;
    const usageRow = eq(usageTable.id, fixture.usageId);
    const original = await usageOf(fixture.usageId);
    const priorCharge = await charge(fixture, {
      periodStart: original.periodStart,
      planId: 'business',
      rateMicros: 20_000,
      amountMicros: 20_000,
      destinationCountry: 'EG',
    });
    await h.db
      .update(usageTable)
      .set({
        includedLimit: 3000,
        consumedCount: 3000,
        overageConsumed: 1,
        overageMicros: 20_000,
      })
      .where(usageRow);

    const included = await claimOne(fixture);
    expect(included.dispatch).toMatchObject({
      billingPool: 'akeed',
      billingCost: 1,
    });
    expect(await usageOf(fixture.usageId)).toMatchObject({
      periodStart: original.periodStart,
      includedLimit: 4000,
      consumedCount: 3001,
      overageConsumed: 1,
      overageMicros: 20_000,
    });

    await h.db.update(usageTable).set({ consumedCount: 4000 }).where(usageRow);
    const extra = await claimOne(fixture);
    expect(extra.dispatch).toMatchObject({
      billingPool: 'overage',
      billingCost: 1,
    });
    expect(await usageOf(fixture.usageId)).toMatchObject({
      periodStart: original.periodStart,
      consumedCount: 4000,
      overageConsumed: 2,
      overageMicros: 40_000,
    });
    expect(await chargesFor(priorCharge.dispatchId)).toEqual([priorCharge]);
  });

  it.each([
    ['switched off', { status: 'off' as const }],
    ['never authorized', null],
  ])('keeps the limit when extra messages are %s', async (_name, auth) => {
    const fixture = await exhaustedMeteredStore(auth);
    const { result } = await claimOne(fixture);
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason: 'plan_limit_reached',
    });
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 0,
      overageMicros: 0,
      blockedCount: 1,
    });
  });

  it('keeps the limit without the meter on the Shopify subscription', async () => {
    const fixture = await exhaustedMeteredStore();
    await h.db
      .update(tables.integrations)
      .set({ shopifyHostedUsageMetered: false })
      .where(eq(tables.integrations.id, fixture.integrationId));
    expect((await claimOne(fixture)).result).toMatchObject({
      outcome: 'blocked',
      reason: 'plan_limit_reached',
    });
  });

  it('never lets concurrent sends pass the cap', async () => {
    // $1 cap at $0.025: 40 extra messages; 39 are already used.
    const fixture = await exhaustedMeteredStore({ capMicros: 1_000_000 });
    await h.db
      .update(tables.integrationMonthlyUsage)
      .set({ overageConsumed: 39, overageMicros: 975_000 })
      .where(eq(tables.integrationMonthlyUsage.id, fixture.usageId));
    const inputs = await Promise.all(
      Array.from({ length: 6 }, () => h.verification(fixture)),
    );
    const results = await Promise.all(
      inputs.map((input) => h.dispatches.claim(input)),
    );
    expect(results.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'blocked')).toHaveLength(5);
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 40,
      overageMicros: 1_000_000,
      blockedCount: 5,
    });
  });

  it('releases an extra message that failed before it was reported', async () => {
    const fixture = await exhaustedMeteredStore();
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'failed',
      new Date().toISOString(),
    );
    expect(await chargesFor(dispatch!.id)).toEqual([
      expect.objectContaining({
        status: 'released',
        reportStatus: 'not_due',
        releaseReason: 'send_failed',
      }),
    ]);
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 0,
      overageMicros: 0,
    });
  });

  it('queues a reversal for a failure after the charge was reported', async () => {
    const fixture = await exhaustedMeteredStore();
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    const [charge] = await chargesFor(dispatch!.id);
    await setCharge(charge.id, {
      reportStatus: 'reported',
      reportedAt: new Date().toISOString(),
    });
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'failed',
      new Date().toISOString(),
    );
    expect(await chargesFor(dispatch!.id)).toEqual([
      expect.objectContaining({
        status: 'released',
        reportStatus: 'reversal_pending',
      }),
    ]);
  });

  it('refunds nothing when a failure arrives after delivery', async () => {
    const fixture = await exhaustedMeteredStore();
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'delivered',
      new Date().toISOString(),
    );
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'failed',
      new Date(Date.now() + 1000).toISOString(),
    );
    expect(await chargesFor(dispatch!.id)).toEqual([
      expect.objectContaining({ status: 'settled', reportStatus: 'pending' }),
    ]);
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 1,
      overageMicros: 25_000,
    });
  });

  it('refunds nothing from the allowance when a failure arrives after delivery', async () => {
    const fixture = await store();
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'delivered',
      new Date().toISOString(),
    );
    await h.dispatches.recordProviderStatus(
      dispatch!.id,
      'failed',
      new Date(Date.now() + 1000).toISOString(),
    );
    const [usage] = await h.db
      .select()
      .from(tables.integrationMonthlyUsage)
      .where(
        eq(tables.integrationMonthlyUsage.integrationId, fixture.integrationId),
      );
    expect(usage.consumedCount).toBe(1);
  });

  it('releases a send without a message id and charges it again if it was accepted', async () => {
    const fixture = await exhaustedMeteredStore();
    const { dispatch } = await claimOne(fixture);
    await h.dispatches.markFailedProviderOutcome(dispatch!.id, 'timeout');
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 0,
      overageMicros: 0,
    });
    await h.acceptance(dispatch!);
    const charges = await chargesFor(dispatch!.id);
    expect(charges.map((c) => c.status)).toEqual(['released', 'settled']);
    expect(charges[1]).toMatchObject({ reportStatus: 'pending' });
    expect(charges[1].reportKey).not.toBe(charges[0].reportKey);
    expect(await usageOf(fixture.usageId)).toMatchObject({
      overageConsumed: 1,
      overageMicros: 25_000,
    });
  });

  it('pauses extra messages when a downgrade raises the rate above the agreed one', async () => {
    const fixture = await exhaustedMeteredStore();
    await h.db
      .update(tables.integrations)
      .set({ billingPlanId: 'lite' })
      .where(eq(tables.integrations.id, fixture.integrationId));
    expect((await claimOne(fixture)).result).toMatchObject({
      outcome: 'blocked',
      reason: 'plan_limit_reached',
    });

    await h.db
      .update(tables.shopifyOverageAuthorizations)
      .set({ consentedRateMicros: 40_000 })
      .where(
        eq(
          tables.shopifyOverageAuthorizations.integrationId,
          fixture.integrationId,
        ),
      );
    expect((await claimOne(fixture)).dispatch).toMatchObject({
      billingPool: 'overage',
    });
  });

  it('keeps the limit during a Shopify free trial', async () => {
    const fixture = await exhaustedMeteredStore();
    await h.db
      .update(tables.integrations)
      .set({
        shopifyHostedTrialEndsAt: new Date(
          Date.now() + 86_400_000,
        ).toISOString(),
      })
      .where(eq(tables.integrations.id, fixture.integrationId));
    expect((await claimOne(fixture)).result).toMatchObject({
      outcome: 'blocked',
      reason: 'plan_limit_reached',
    });
  });

  it('keeps the limit for a store outside the rollout', async () => {
    // The same database, with the switch off.
    const off = new VerificationMessageDispatchesRepository(
      h.db,
      new UsageAccountingRouter(
        h.prepaid,
        new PeriodicPlanAccounting(),
        standaloneCreditBillingConfigService(),
      ),
    );
    const fixture = await exhaustedMeteredStore();
    const result = await off.claim(await h.verification(fixture));
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason: 'plan_limit_reached',
    });
  });

  it('never re-stamps billing activation or the Akeed period', async () => {
    const fixture = await exhaustedMeteredStore();
    const [before] = await h.db
      .select()
      .from(tables.integrations)
      .where(eq(tables.integrations.id, fixture.integrationId));
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    const [after] = await h.db
      .select()
      .from(tables.integrations)
      .where(
        and(
          eq(tables.integrations.id, fixture.integrationId),
          eq(tables.integrations.orgId, fixture.orgId),
        ),
      );
    expect(after.billingActivatedAt).toBe(before.billingActivatedAt);
    expect(after.billingPlanId).toBe('pro');
  });
});

describe('extra-message reporting to Shopify', () => {
  const cycleStartAt = new Date(Date.now() - 5 * 86_400_000).toISOString();
  const cycleEndAt = new Date(Date.now() + 20 * 86_400_000).toISOString();
  const shopGid = 'gid://shopify/Shop/777';
  const reports = new ShopifyOverageReportsRepository(h.db as never);

  function reporting(
    send: (event: { idempotencyKey: string; value: 1 | -1 }) => unknown,
    meterQuantity?: number,
  ) {
    const events = { send: jest.fn(send) };
    const partner = {
      getMeterUsage: jest.fn(() =>
        Promise.resolve({
          currentBillingCycle: {
            startTime: new Date(cycleStartAt),
            endTime: new Date(cycleEndAt),
          },
          quantity: meterQuantity ?? 0,
          cost: { amount: '0.0', currencyCode: 'USD' },
        }),
      ),
    };
    return {
      events,
      partner,
      service: new ShopifyUsageReportingService(
        reports,
        events as unknown as ShopifyAppEventsClient,
        partner as unknown as ShopifyPartnerSubscriptionClient,
      ),
    };
  }

  const accepted = () =>
    Promise.resolve({ outcome: 'accepted', replay: false });

  beforeEach(async () => {
    // Other tests leave charges behind; only this test's charges are due.
    await h.client.unsafe(
      `UPDATE shopify_overage_charges SET report_due_at = now() + interval '30 days' WHERE report_status IN ('pending', 'reversal_pending')`,
    );
  });

  /** A settled extra message on a store whose Shopify cycle is known. */
  async function settledCharge() {
    const fixture = await exhaustedMeteredStore();
    await h.db
      .update(tables.integrations)
      .set({
        shopifyShopGid: shopGid,
        shopifyHostedCycleStartAt: cycleStartAt,
        shopifyHostedCycleEndAt: cycleEndAt,
      })
      .where(eq(tables.integrations.id, fixture.integrationId));
    const { dispatch } = await claimOne(fixture);
    await h.acceptance(dispatch!);
    const [charge] = await chargesFor(dispatch!.id);
    await setCharge(charge.id, {
      reportDueAt: new Date(Date.now() - 1000).toISOString(),
    });
    return { fixture, dispatch: dispatch!, chargeId: charge.id };
  }

  async function chargeById(id: string) {
    const [row] = await h.db
      .select()
      .from(tables.shopifyOverageCharges)
      .where(eq(tables.shopifyOverageCharges.id, id));
    return row;
  }

  it('reports a due charge once, at its send time', async () => {
    const { chargeId } = await settledCharge();
    const { service, events } = reporting(accepted);
    expect(await service.reportDue()).toMatchObject({
      claimed: 1,
      reported: 1,
    });
    expect(await service.reportDue()).toMatchObject({ claimed: 0 });
    const charge = await chargeById(chargeId);
    expect(charge).toMatchObject({
      reportStatus: 'reported',
      reportAttempts: 1,
      reportDueAt: null,
    });
    expect(events.send).toHaveBeenCalledWith({
      shopGid,
      idempotencyKey: charge.reportKey,
      value: 1,
      timestamp: new Date(charge.settledAt!).toISOString(),
    });
  });

  it('gives concurrent workers different charges and leases what they take', async () => {
    await settledCharge();
    await settledCharge();
    const now = new Date();
    const [a, b] = await Promise.all([
      reports.claimDue(now, 300_000, 1),
      reports.claimDue(now, 300_000, 1),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].id).not.toBe(b[0].id);
    expect(await reports.claimDue(now, 300_000, 10)).toHaveLength(0);
    const after = await reports.claimDue(
      new Date(now.getTime() + 301_000),
      300_000,
      10,
    );
    expect(after.map((row) => row.reportAttempts)).toEqual([2, 2]);
  });

  it('backs off after a refusal it can retry', async () => {
    const { chargeId } = await settledCharge();
    const { service } = reporting(() =>
      Promise.resolve({ outcome: 'retry', code: 'rate_limited' }),
    );
    const before = Date.now();
    expect(await service.reportDue()).toMatchObject({ retried: 1 });
    const charge = await chargeById(chargeId);
    expect(charge).toMatchObject({
      reportStatus: 'pending',
      reportErrorCode: 'rate_limited',
    });
    expect(new Date(charge.reportDueAt!).getTime()).toBeGreaterThanOrEqual(
      before + 55_000,
    );
  });

  it('absorbs a charge from a Shopify cycle that already closed', async () => {
    const { chargeId, fixture } = await settledCharge();
    await h.db
      .update(tables.integrations)
      .set({ shopifyHostedCycleStartAt: new Date().toISOString() })
      .where(eq(tables.integrations.id, fixture.integrationId));
    const { service, events } = reporting(accepted);
    expect(await service.reportDue()).toMatchObject({ absorbed: 1 });
    expect(events.send).not.toHaveBeenCalled();
    expect(await chargeById(chargeId)).toMatchObject({
      reportStatus: 'absorbed',
      reportErrorCode: 'period_closed',
    });
  });

  it('reverses a reported charge whose send failed later', async () => {
    const { chargeId, dispatch } = await settledCharge();
    const { service, events } = reporting(accepted);
    await service.reportDue();
    await h.dispatches.recordProviderStatus(
      dispatch.id,
      'failed',
      new Date().toISOString(),
    );
    expect(await service.reportDue()).toMatchObject({ reversed: 1 });
    const charge = await chargeById(chargeId);
    expect(charge).toMatchObject({
      status: 'released',
      reportStatus: 'reversed',
    });
    expect(
      events.send.mock.calls.map(([e]) => [e.idempotencyKey, e.value]),
    ).toEqual([
      [charge.reportKey, 1],
      [charge.reversalKey, -1],
    ]);
  });

  it('re-sends an unanswered report before reversing it', async () => {
    const { chargeId, dispatch } = await settledCharge();
    const failing = reporting(() =>
      Promise.resolve({ outcome: 'retry', code: 'network' }),
    );
    await failing.service.reportDue();
    await h.dispatches.recordProviderStatus(
      dispatch.id,
      'failed',
      new Date().toISOString(),
    );
    expect(await chargeById(chargeId)).toMatchObject({
      reportStatus: 'reversal_pending',
    });
    const { service, events } = reporting(accepted);
    expect(await service.reportDue()).toMatchObject({ reversed: 1 });
    const charge = await chargeById(chargeId);
    expect(
      events.send.mock.calls.map(([e]) => [e.idempotencyKey, e.value]),
    ).toEqual([
      [charge.reportKey, 1],
      [charge.reversalKey, -1],
    ]);
    expect(charge.reportedAt).not.toBeNull();
  });

  it('turns a report into a reversal when the send fails while it is in flight', async () => {
    const { chargeId, dispatch } = await settledCharge();
    const { service } = reporting(async () => {
      await h.dispatches.recordProviderStatus(
        dispatch.id,
        'failed',
        new Date().toISOString(),
      );
      return { outcome: 'accepted', replay: false };
    });
    expect(await service.reportDue()).toMatchObject({ superseded: 1 });
    expect(await chargeById(chargeId)).toMatchObject({
      status: 'released',
      reportStatus: 'reversal_pending',
    });
    const next = reporting(accepted);
    expect(await next.service.reportDue()).toMatchObject({ reversed: 1 });
  });

  it('compares reported extra messages with Shopify meter usage', async () => {
    const { fixture } = await settledCharge();
    await reporting(accepted).service.reportDue();
    const target = (await reports.reconciliationTargets()).find(
      (row) => row.integrationId === fixture.integrationId,
    );
    expect(target).toMatchObject({ expectedQuantity: 1, shopGid });
    const matching = reporting(accepted, 1);
    jest
      .spyOn(reports, 'reconciliationTargets')
      .mockResolvedValueOnce([target!]);
    expect(await matching.service.reconcile()).toMatchObject({
      checked: 1,
      matched: 1,
    });
    const off = reporting(accepted, 2);
    jest
      .spyOn(reports, 'reconciliationTargets')
      .mockResolvedValueOnce([target!]);
    expect(await off.service.reconcile()).toMatchObject({ mismatched: 1 });
    const [kept] = await h.db
      .select()
      .from(tables.shopifyOverageAuthorizations)
      .where(
        eq(
          tables.shopifyOverageAuthorizations.integrationId,
          fixture.integrationId,
        ),
      );
    expect(kept).toMatchObject({
      reconcileExpectedQuantity: 1,
      reconcileShopifyQuantity: 2,
    });
    expect(kept.reconciledAt).not.toBeNull();
  });
});

describe('extra-message settings', () => {
  const settings = () =>
    new ShopifyOverageAuthorizationsRepository(h.db as never);
  const consent = (at: string) => ({
    capMicros: 40_000_000,
    rateMicros: 25_000,
    userId: randomUUID(),
    at,
  });

  it('records consent, keeps it when switched off, and records it again', async () => {
    const fixture = await store();
    const scope = {
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
    };
    const first = consent('2026-12-09T10:00:00.000Z');
    await settings().enable(scope, first);
    expect(await settings().find(scope)).toMatchObject({
      status: 'on',
      capMicros: 40_000_000,
      consentedRateMicros: 25_000,
      consentedByUserId: first.userId,
    });

    const offBy = randomUUID();
    await settings().disable(scope, {
      userId: offBy,
      at: '2026-12-09T11:00:00.000Z',
    });
    expect(await settings().find(scope)).toMatchObject({
      status: 'off',
      capMicros: 40_000_000,
      disabledByUserId: offBy,
    });

    await settings().enable(scope, {
      ...consent('2026-12-09T12:00:00.000Z'),
      capMicros: 10_000_000,
    });
    expect(await settings().find(scope)).toMatchObject({
      status: 'on',
      capMicros: 10_000_000,
      disabledAt: null,
    });
  });

  it('never reads or changes a store through another organization', async () => {
    const fixture = await store();
    const other = await h.merchant(0, 'shopify');
    const scope = {
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
    };
    await settings().enable(scope, consent('2026-12-09T10:00:00.000Z'));
    const foreign = {
      integrationId: fixture.integrationId,
      orgId: other.orgId,
    };

    expect(await settings().find(foreign)).toBeNull();
    await settings().disable(foreign, {
      userId: randomUUID(),
      at: '2026-12-09T11:00:00.000Z',
    });
    await settings().enable(foreign, {
      ...consent('2026-12-09T11:00:00.000Z'),
      capMicros: 1_000_000,
    });
    await settings().dismissPrompt(foreign, '2026-12-09T11:00:00.000Z');
    expect(await settings().find(scope)).toMatchObject({
      status: 'on',
      capMicros: 40_000_000,
      promptDismissedAt: null,
    });
    expect(await settings().periodUsage(foreign, '2026-12-01')).toEqual({
      consumed: 0,
      micros: 0,
    });
  });

  it('refuses a new row that pairs a store with another organization', async () => {
    const fixture = await store();
    const other = await h.merchant(0, 'shopify');
    await expect(
      settings().dismissPrompt(
        { integrationId: fixture.integrationId, orgId: other.orgId },
        '2026-12-09T11:00:00.000Z',
      ),
    ).rejects.toThrow();
  });

  it('remembers a dismissed offer without switching anything on', async () => {
    const fixture = await store();
    const scope = {
      integrationId: fixture.integrationId,
      orgId: fixture.orgId,
    };
    await settings().dismissPrompt(scope, '2026-12-09T10:00:00.000Z');
    const row = await settings().find(scope);
    expect(row).toMatchObject({ status: 'off', capMicros: null });
    expect(new Date(row!.promptDismissedAt!).toISOString()).toBe(
      '2026-12-09T10:00:00.000Z',
    );
  });
});
