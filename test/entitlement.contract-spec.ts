import { usageAccountingFixture } from './contracts/usage-accounting-fixture';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../src/infrastructure/database';
import { IntegrationMonthlyUsageRepository } from '../src/infrastructure/database/repositories/integration-monthly-usage.repository';
import { BillingEntitlementService } from '../src/modules/verification-core/billing-entitlement.service';

function isolatedDatabaseUrl(): string {
  const value = process.env.E01_TEST_DATABASE_URL;
  if (!value)
    throw new Error(
      'NOT RUN: E01_TEST_DATABASE_URL is required; application DATABASE_URL is never used.',
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('NOT RUN: invalid test database URL (value withheld).');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/akeed_e01_test' ||
    url.username !== 'e01_test' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'NOT RUN: use local PostgreSQL, user e01_test, database akeed_e01_test, without query parameters.',
    );
  }
  return value;
}

const namespace = `e02_${randomUUID().replaceAll('-', '')}`;
const client = postgres(isolatedDatabaseUrl(), {
  max: 6,
  connect_timeout: 5,
  onnotice: () => undefined,
  connection: { search_path: `${namespace},public` },
});
const repository = new IntegrationMonthlyUsageRepository(
  drizzle(client, { schema }),
);
const service = new BillingEntitlementService(
  repository,
  usageAccountingFixture(),
);
const identity = { id: randomUUID(), orgId: randomUUID() };

async function migrateAllowanceCountry() {
  const migration = readFileSync(
    resolve(__dirname, '../drizzle/0110_basic_allowance_country.sql'),
    'utf8',
  );
  for (const statement of migration.split('--> statement-breakpoint'))
    if (statement.trim()) await client.unsafe(statement);
}
let created = false;

describe('provider-neutral entitlement PostgreSQL contract', () => {
  beforeAll(async () => {
    await client`CREATE SCHEMA ${client(namespace)}`;
    created = true;
    await client.unsafe(
      `CREATE FUNCTION "${namespace}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`,
    );
    await client.unsafe(
      `CREATE TABLE "${namespace}".integrations (id uuid PRIMARY KEY, org_id uuid NOT NULL, platform_type text NOT NULL, is_active boolean, billing_status text, billing_plan_id text, billing_activated_at timestamptz, paid_through_at timestamptz, merchant_whatsapp_phone text, country_code varchar(2))`,
    );
    const migration = readFileSync(
      resolve(__dirname, '../drizzle/0005_chemical_lady_ursula.sql'),
      'utf8',
    );
    await client.unsafe(migration.split('--> statement-breakpoint')[0]);
    await client.unsafe(
      `ALTER TABLE "${namespace}".integration_monthly_usage
        ADD COLUMN own_number_consumed integer NOT NULL DEFAULT 0,
        ADD COLUMN overage_consumed integer NOT NULL DEFAULT 0,
        ADD COLUMN overage_micros bigint NOT NULL DEFAULT 0`,
    );
    await migrateAllowanceCountry();
  });

  afterAll(async () => {
    try {
      if (created) await client`DROP SCHEMA ${client(namespace)} CASCADE`;
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  beforeEach(async () => {
    await client`DELETE FROM ${client(namespace)}.integration_monthly_usage`;
    await client`DELETE FROM ${client(namespace)}.integrations`;
    await client`INSERT INTO ${client(namespace)}.integrations (id, org_id, platform_type, is_active, billing_status, billing_plan_id, billing_activated_at) VALUES (${identity.id}, ${identity.orgId}, 'standalone', true, 'not_required', 'starter', now())`;
  });

  it('serializes competing reservations at the existing 30-message limit', async () => {
    const results = await Promise.all(
      Array.from({ length: 36 }, () =>
        service.reserveVerificationSlot(identity),
      ),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(30);
    expect(
      results.filter((r) => r.reason === 'plan_limit_reached'),
    ).toHaveLength(6);
    const [usage] =
      await client`SELECT consumed_count, blocked_count FROM ${client(namespace)}.integration_monthly_usage`;
    expect(usage).toMatchObject({ consumed_count: 30, blocked_count: 6 });
  });

  it('resumes a Shopify Starter in the same period when its stored limit is 30', async () => {
    await client`UPDATE ${client(namespace)}.integrations SET platform_type = 'shopify', billing_status = 'active', billing_activated_at = '2026-05-01T00:00:00Z' WHERE id = ${identity.id}`;
    await client`INSERT INTO ${client(namespace)}.integration_monthly_usage (org_id, integration_id, period_start, included_limit, consumed_count) VALUES (${identity.orgId}, ${identity.id}, '2026-05-01', 30, 30)`;

    expect(await service.reserveVerificationSlot(identity)).toMatchObject({
      allowed: true,
      consumedCount: 31,
      includedLimit: 60,
      periodStart: '2026-05-01',
      periodEnd: null,
    });
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        service.reserveVerificationSlot(identity),
      ),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(29);
    expect(
      results.filter((r) => r.reason === 'plan_limit_reached'),
    ).toHaveLength(1);
    const rows =
      await client`SELECT included_limit, consumed_count, blocked_count FROM ${client(namespace)}.integration_monthly_usage`;
    expect(rows).toEqual([
      { included_limit: 60, consumed_count: 60, blocked_count: 1 },
    ]);
  });

  it.each(['inactive', 'blocked'])(
    'rejects a %s source committed after the caller snapshot without reserving usage',
    async (change) => {
      const snapshot = await repository.getEntitlementSource(identity);
      if (!snapshot) throw new Error('Missing fixture');
      expect(service.evaluateAccess(snapshot).allowed).toBe(true);
      await client.begin(async (tx) => {
        if (change === 'inactive')
          await tx.unsafe(
            `UPDATE "${namespace}".integrations SET is_active = false WHERE id = $1`,
            [identity.id],
          );
        else
          await tx.unsafe(
            `UPDATE "${namespace}".integrations SET billing_status = 'frozen' WHERE id = $1`,
            [identity.id],
          );
      });
      const result = await service.reserveVerificationSlot(snapshot);
      expect(result).toMatchObject({
        allowed: false,
        reason:
          change === 'inactive' ? 'integration_inactive' : 'billing_not_active',
      });
      expect(
        await client`SELECT * FROM ${client(namespace)}.integration_monthly_usage`,
      ).toHaveLength(0);
    },
  );

  it('does not allow a caller to choose a different tenant or invent a larger plan', async () => {
    expect(
      (
        await service.reserveVerificationSlot({
          ...identity,
          orgId: randomUUID(),
        })
      ).allowed,
    ).toBe(false);
    const forged = {
      ...identity,
      billingPlanId: 'business',
      includedLimit: 2500,
    };
    expect(await service.reserveVerificationSlot(forged)).toMatchObject({
      allowed: true,
      includedLimit: 30,
      planId: 'starter',
    });
  });

  it('does not renew a used-up starter allowance after 30 days', async () => {
    await client`UPDATE ${client(namespace)}.integrations SET billing_activated_at = now() - interval '40 days' WHERE id = ${identity.id}`;
    await client`INSERT INTO ${client(namespace)}.integration_monthly_usage (org_id, integration_id, period_start, included_limit, consumed_count) VALUES (${identity.orgId}, ${identity.id}, (now() - interval '40 days')::date, 30, 30)`;

    expect(await service.reserveVerificationSlot(identity)).toMatchObject({
      allowed: false,
      reason: 'plan_limit_reached',
      consumedCount: 30,
      periodEnd: null,
    });
    const rows =
      await client`SELECT consumed_count, blocked_count FROM ${client(namespace)}.integration_monthly_usage`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ consumed_count: 30, blocked_count: 1 });
  });

  it('still opens a fresh period for a paid plan after 30 days', async () => {
    await client`UPDATE ${client(namespace)}.integrations SET billing_plan_id = 'basic', billing_activated_at = now() - interval '40 days' WHERE id = ${identity.id}`;
    await client`INSERT INTO ${client(namespace)}.integration_monthly_usage (org_id, integration_id, period_start, included_limit, consumed_count) VALUES (${identity.orgId}, ${identity.id}, (now() - interval '40 days')::date, 300, 300)`;

    expect(await service.reserveVerificationSlot(identity)).toMatchObject({
      allowed: true,
      consumedCount: 1,
    });
  });

  it('keeps periods and integrations separate and releases the original period', async () => {
    const first = await service.reserveVerificationSlot(identity);
    const otherId = randomUUID();
    await client`INSERT INTO ${client(namespace)}.integrations SELECT ${otherId}, org_id, platform_type, is_active, billing_status, billing_plan_id, billing_activated_at, paid_through_at FROM ${client(namespace)}.integrations WHERE id = ${identity.id}`;
    await service.reserveVerificationSlot({ ...identity, id: otherId });
    await client`UPDATE ${client(namespace)}.integrations SET billing_activated_at = now() + interval '35 days' WHERE id = ${identity.id}`;
    const next = await service.reserveVerificationSlot(identity);
    expect(next.periodStart).not.toBe(first.periodStart);
    await service.releaseVerificationSlot({
      integrationId: identity.id,
      periodStart: first.periodStart,
    });
    const rows =
      await client`SELECT integration_id, period_start::text, consumed_count FROM ${client(namespace)}.integration_monthly_usage`;
    expect(rows).toHaveLength(3);
    expect(
      rows.find(
        (row) =>
          row.integration_id === identity.id &&
          row.period_start === first.periodStart,
      )?.consumed_count,
    ).toBe(0);
    expect(rows.filter((row) => row.consumed_count === 1)).toHaveLength(2);
  });

  describe('allowance change', () => {
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 86_400_000).toISOString();
    const dateOf = (iso: string) => iso.slice(0, 10);
    // Only Date is faked, so the database client's timers keep running. The
    // fixed clock sits after the allowance change, whatever today is.
    const AFTER_CHANGE = new Date('2027-01-15T00:00:00Z');
    const fakeDate = () =>
      jest.useFakeTimers({
        now: AFTER_CHANGE,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'requestAnimationFrame',
          'cancelAnimationFrame',
          'requestIdleCallback',
          'cancelIdleCallback',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
    afterEach(() => {
      jest.useRealTimers();
    });

    async function shopifyStore(params: {
      plan: string;
      activatedAt: string;
      phone?: string | null;
      country?: string | null;
      limit?: number;
      consumed?: number;
      /** The usage row's period; defaults to the activation date. */
      periodStart?: string;
      allowanceCountry?: string | null;
    }) {
      const store = { id: randomUUID(), orgId: identity.orgId };
      await client`INSERT INTO ${client(namespace)}.integrations (id, org_id, platform_type, is_active, billing_status, billing_plan_id, billing_activated_at, merchant_whatsapp_phone, country_code, allowance_country_code) VALUES (${store.id}, ${store.orgId}, 'shopify', true, 'active', ${params.plan}, ${params.activatedAt}, ${params.phone ?? null}, ${params.country ?? null}, ${params.allowanceCountry ?? null})`;
      if (params.limit !== undefined)
        await client`INSERT INTO ${client(namespace)}.integration_monthly_usage (org_id, integration_id, period_start, included_limit, consumed_count) VALUES (${store.orgId}, ${store.id}, ${params.periodStart ?? dateOf(params.activatedAt)}, ${params.limit}, ${params.consumed ?? 0})`;
      return store;
    }

    async function usageOf(id: string) {
      return client<
        {
          period_start: string;
          included_limit: number;
          consumed_count: number;
        }[]
      >`SELECT period_start::text, included_limit, consumed_count FROM ${client(namespace)}.integration_monthly_usage WHERE integration_id = ${id} ORDER BY period_start`;
    }

    it('gives an Egyptian Basic 100 more without touching usage or dates, and reruns cleanly', async () => {
      const activatedAt = daysAgo(5);
      const egypt = await shopifyStore({
        plan: 'basic',
        activatedAt,
        phone: '+201001234567',
        limit: 300,
        consumed: 140,
      });
      const morocco = await shopifyStore({
        plan: 'basic',
        activatedAt,
        phone: '+212612345678',
        country: 'MA',
        limit: 300,
        consumed: 84,
      });
      // Activated before the Pro change, so it keeps its 1,000 in Morocco.
      const pro = await shopifyStore({
        plan: 'pro',
        activatedAt: '2026-11-01T00:00:00.000Z',
        phone: '+212612345679',
        limit: 1000,
        consumed: 327,
      });
      await client`UPDATE ${client(namespace)}.integrations SET allowance_country_code = NULL`;

      await migrateAllowanceCountry();
      await migrateAllowanceCountry();

      const countries = await client<
        { id: string; allowance_country_code: string | null }[]
      >`SELECT id, allowance_country_code FROM ${client(namespace)}.integrations WHERE id IN ${client([egypt.id, morocco.id, pro.id])}`;
      expect(
        Object.fromEntries(
          countries.map((row) => [row.id, row.allowance_country_code]),
        ),
      ).toEqual({ [egypt.id]: 'EG', [morocco.id]: 'MA', [pro.id]: 'MA' });
      expect(await usageOf(egypt.id)).toEqual([
        {
          period_start: dateOf(activatedAt),
          included_limit: 400,
          consumed_count: 140,
        },
      ]);
      expect((await usageOf(morocco.id))[0].included_limit).toBe(300);
      expect((await usageOf(pro.id))[0].included_limit).toBe(1000);

      expect(await service.reserveVerificationSlot(egypt)).toMatchObject({
        allowed: true,
        consumedCount: 141,
        includedLimit: 400,
        periodStart: dateOf(activatedAt),
      });
      expect(await service.reserveVerificationSlot(morocco)).toMatchObject({
        allowed: true,
        includedLimit: 300,
      });
      expect(await service.reserveVerificationSlot(pro)).toMatchObject({
        allowed: true,
        includedLimit: 1000,
      });
    });

    it('lets a Starter claimed before the change finish its 60', async () => {
      const store = await shopifyStore({
        plan: 'starter',
        activatedAt: '2026-11-25T00:00:00Z',
        phone: '+201001234567',
        limit: 60,
        consumed: 55,
      });
      const results = await Promise.all(
        Array.from({ length: 7 }, () => service.reserveVerificationSlot(store)),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(5);
      expect(await usageOf(store.id)).toEqual([
        {
          period_start: '2026-11-25',
          included_limit: 60,
          consumed_count: 60,
        },
      ]);
    });

    it('stops a new Starter at 40', async () => {
      fakeDate();
      const store = await shopifyStore({
        plan: 'starter',
        activatedAt: '2027-01-14T00:00:00.000Z',
        phone: '+201001234567',
      });
      const results = await Promise.all(
        Array.from({ length: 45 }, () =>
          service.reserveVerificationSlot(store),
        ),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(40);
      expect(results.at(-1)?.includedLimit).toBe(40);
    });

    it('rolls a new Pakistani Basic into a fresh 300 period after 30 days', async () => {
      fakeDate();
      const activatedAt = '2026-12-11T00:00:00.000Z';
      const store = await shopifyStore({
        plan: 'basic',
        activatedAt,
        phone: '+923001234567',
        limit: 300,
        consumed: 300,
      });
      expect(await service.reserveVerificationSlot(store)).toMatchObject({
        allowed: true,
        consumedCount: 1,
        includedLimit: 300,
      });
      expect((await usageOf(store.id))[0].consumed_count).toBe(300);
    });

    describe('Pro and Scale by country', () => {
      // Activated before the Pro/Scale change; with the clock at 2027-01-15
      // its current 30-day period started on 2026-12-31 (third rollover).
      const OLD_ACTIVATION = '2026-11-01T00:00:00.000Z';
      const OLD_CURRENT_PERIOD = '2026-12-31';
      const NEW_ACTIVATION = '2027-01-10T00:00:00.000Z';

      it('lets a Moroccan Pro from before the change use its 1,000 after renewals, then blocks', async () => {
        fakeDate();
        const store = await shopifyStore({
          plan: 'pro',
          activatedAt: OLD_ACTIVATION,
          allowanceCountry: 'MA',
          limit: 1000,
          consumed: 995,
          periodStart: OLD_CURRENT_PERIOD,
        });
        const results = await Promise.all(
          Array.from({ length: 8 }, () =>
            service.reserveVerificationSlot(store),
          ),
        );
        expect(results.filter((r) => r.allowed)).toHaveLength(5);
        expect(
          results.filter((r) => r.reason === 'plan_limit_reached'),
        ).toHaveLength(3);
        expect(await usageOf(store.id)).toEqual([
          {
            period_start: OLD_CURRENT_PERIOD,
            included_limit: 1000,
            consumed_count: 1000,
          },
        ]);
      });

      it('stops a new Moroccan Pro at 800 under concurrent sends', async () => {
        fakeDate();
        const store = await shopifyStore({
          plan: 'pro',
          activatedAt: NEW_ACTIVATION,
          allowanceCountry: 'MA',
          limit: 800,
          consumed: 790,
        });
        const results = await Promise.all(
          Array.from({ length: 16 }, () =>
            service.reserveVerificationSlot(store),
          ),
        );
        expect(results.filter((r) => r.allowed)).toHaveLength(10);
        expect(results.at(-1)?.includedLimit).toBe(800);
        expect((await usageOf(store.id))[0]).toMatchObject({
          included_limit: 800,
          consumed_count: 800,
        });
      });

      it('raises an exhausted Egyptian Pro from before the change to 1,500, keeping its usage and dates', async () => {
        fakeDate();
        const store = await shopifyStore({
          plan: 'pro',
          activatedAt: OLD_ACTIVATION,
          allowanceCountry: 'EG',
          limit: 1000,
          consumed: 1000,
          periodStart: OLD_CURRENT_PERIOD,
        });
        expect(await service.reserveVerificationSlot(store)).toMatchObject({
          allowed: true,
          consumedCount: 1001,
          includedLimit: 1500,
          periodStart: OLD_CURRENT_PERIOD,
        });
        expect(await usageOf(store.id)).toEqual([
          {
            period_start: OLD_CURRENT_PERIOD,
            included_limit: 1500,
            consumed_count: 1001,
          },
        ]);
      });

      it('raises an exhausted 3,000-message Scale allowance in the same period', async () => {
        fakeDate();
        const store = await shopifyStore({
          plan: 'business',
          activatedAt: NEW_ACTIVATION,
          allowanceCountry: 'EG',
          limit: 3000,
          consumed: 3000,
        });
        const periodStart = dateOf(NEW_ACTIVATION);

        expect(await service.reserveVerificationSlot(store)).toMatchObject({
          allowed: true,
          consumedCount: 3001,
          includedLimit: 4000,
          periodStart,
        });
        expect(await usageOf(store.id)).toEqual([
          {
            period_start: periodStart,
            included_limit: 4000,
            consumed_count: 3001,
          },
        ]);

        await client`UPDATE ${client(namespace)}.integration_monthly_usage SET consumed_count = 3999 WHERE integration_id = ${store.id}`;
        const results = await Promise.all(
          Array.from({ length: 2 }, () =>
            service.reserveVerificationSlot(store),
          ),
        );
        expect(results.filter((result) => result.allowed)).toHaveLength(1);
        expect(results).toContainEqual(
          expect.objectContaining({
            allowed: false,
            reason: 'plan_limit_reached',
          }),
        );
        expect(await usageOf(store.id)).toEqual([
          {
            period_start: periodStart,
            included_limit: 4000,
            consumed_count: 4000,
          },
        ]);
      });

      it.each([
        ['KW', OLD_ACTIVATION, 2500],
        ['MA', OLD_ACTIVATION, 2500],
        ['EG', OLD_ACTIVATION, 4000],
        ['KW', NEW_ACTIVATION, 1000],
        ['MA', NEW_ACTIVATION, 2000],
        ['EG', NEW_ACTIVATION, 4000],
        ['MX', NEW_ACTIVATION, 3000],
      ])(
        'gives a Scale store in %s activated %s a limit of %i',
        async (country, activatedAt, limit) => {
          fakeDate();
          const store = await shopifyStore({
            plan: 'business',
            activatedAt,
            allowanceCountry: country,
          });
          expect(await service.reserveVerificationSlot(store)).toMatchObject({
            allowed: true,
            consumedCount: 1,
            includedLimit: limit,
          });
        },
      );
    });
  });
});
