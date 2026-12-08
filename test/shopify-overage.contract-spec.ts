import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import * as tables from '../src/infrastructure/database/schema';
import {
  overageReportKey,
  overageReversalKey,
} from '../src/shared/billing/overage.policy';

const h = creditUsageHarness();

beforeAll(async () => {
  await h.setup();
  await h.scaffold(tables.usageAlerts);
  const statements = readFileSync(
    resolve(__dirname, '../drizzle/0120_shopify_overage.sql'),
    'utf8',
  )
    .replaceAll('"public"', `"${h.namespace}"`)
    .split('--> statement-breakpoint')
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
