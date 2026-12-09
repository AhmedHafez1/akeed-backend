/* eslint-disable @typescript-eslint/require-await -- the in-memory fakes keep the async signatures of the repositories they replace. */
import type { ConfigService } from '@nestjs/config';
import type { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import type { UsageAlertsRepository } from '../../infrastructure/database/repositories/usage-alerts.repository';
import type { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import type { EmailPort } from '../../shared/ports/email.port';
import { STANDALONE_CREDIT_BILLING_CONFIG } from '../../shared/config/standalone-credit-billing.config';
import { USAGE_ALERTS_CONFIG } from '../../shared/config/usage-alerts.config';
import type { BillingEntitlementService } from './billing-entitlement.service';
import { UsageAlertService } from './usage-alert.service';
import type { ExtraMessageAlertsPort } from '../../shared/ports/extra-message-alerts.port';

interface AlertRow {
  id: string;
  orgId: string;
  integrationId: string;
  kind: string;
  level: string;
  cycleKey: string;
  emailStatus: string;
  emailError: string | null;
  resolved: boolean;
}

/** The two unique indexes of `usage_alerts`, kept in memory. */
function createAlertStore() {
  const rows: AlertRow[] = [];
  let next = 0;
  const repo = {
    claim: jest.fn(
      async (params: {
        orgId: string;
        integrationId: string;
        kind: string;
        level: string;
        cycleKey: string;
      }) => {
        const taken = rows.some((row) =>
          params.kind !== 'credit_balance'
            ? row.kind === params.kind &&
              row.integrationId === params.integrationId &&
              row.level === params.level &&
              row.cycleKey === params.cycleKey
            : row.kind === 'credit_balance' &&
              row.orgId === params.orgId &&
              row.level === params.level &&
              !row.resolved,
        );
        if (taken) return null;
        const id = `alert-${++next}`;
        rows.push({
          ...params,
          id,
          emailStatus: 'pending',
          emailError: null,
          resolved: false,
        });
        return id;
      },
    ),
    markEmail: jest.fn(
      async (id: string, status: string, error?: string | null) => {
        const row = rows.find((candidate) => candidate.id === id);
        if (row) {
          row.emailStatus = status;
          row.emailError = error ?? null;
        }
      },
    ),
    resolveOpenCreditAlerts: jest.fn(
      async (orgId: string, levels: string[]) => {
        for (const row of rows) {
          if (
            row.orgId === orgId &&
            row.kind === 'credit_balance' &&
            levels.includes(row.level)
          ) {
            row.resolved = true;
          }
        }
      },
    ),
    findOwnerEmail: jest.fn(async () => 'owner@example.test' as string | null),
  };
  return { rows, repo };
}

const PLAN_SOURCE = {
  id: 'int-1',
  orgId: 'org-1',
  storeName: 'Nile Shop',
  notificationEmail: null as string | null,
  defaultLanguage: 'en',
};

function planEntitlement(consumedCount: number, periodStart = '2026-10-01') {
  return {
    allowed: true,
    consumedCount,
    includedLimit: 100,
    planId: 'growth',
    periodStart,
    periodEnd: '2026-10-31',
  };
}

function creditEntitlement(availableCredits: number) {
  return {
    allowed: availableCredits >= 1,
    credits: { status: 'active', availableCredits },
  };
}

function setup(
  options: {
    mode?: 'plan' | 'prepaid_credit';
    extra?: { evaluate: jest.Mock };
  } = {},
) {
  const mode = options.mode ?? 'plan';
  const store = createAlertStore();
  const sources = [{ ...PLAN_SOURCE }];
  const integrationsRepo = {
    findActiveByOrg: jest.fn(async () => sources),
  };
  const entitlements = {
    accountingModeFor: jest.fn(() =>
      mode === 'plan' ? 'periodic_plan' : 'prepaid_credit',
    ),
    readEntitlement: jest.fn(),
  };
  const verificationsRepo = { countBlocked: jest.fn(async () => 3) };
  const email = {
    send: jest.fn(async () => ({ status: 'sent' as const })),
  };
  const settings: Record<string, unknown> = {
    [STANDALONE_CREDIT_BILLING_CONFIG]: { lowBalanceThreshold: 10 },
    [USAGE_ALERTS_CONFIG]: {
      emailEnabled: true,
      resendApiKey: 're_test',
      emailFrom: 'alerts@example.test',
      dashboardUrl: 'https://app.example.test/dashboard',
      recoveryEnabled: true,
      blockedOrderMaxAgeHours: 24,
    },
  };
  const config = { get: jest.fn((key: string) => settings[key]) };
  const service = new UsageAlertService(
    integrationsRepo as unknown as IntegrationsRepository,
    entitlements as unknown as BillingEntitlementService,
    verificationsRepo as unknown as VerificationsRepository,
    store.repo as unknown as UsageAlertsRepository,
    config as unknown as ConfigService,
    email as unknown as EmailPort,
    options.extra as unknown as ExtraMessageAlertsPort | undefined,
  );
  return { service, store, sources, entitlements, email, verificationsRepo };
}

function subjects(email: { send: jest.Mock }): string[] {
  return (email.send.mock.calls as unknown as [{ subject: string }][]).map(
    ([message]) => message.subject,
  );
}

describe('UsageAlertService plan usage', () => {
  it('emails once when 80% is reached and not again in the same period', async () => {
    const { service, store, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(80));

    await service.evaluateOrg('org-1');
    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'owner@example.test',
        subject: 'You have used 80% of your Akeed confirmations',
        idempotencyKey: 'usage-alert-alert-1',
      }),
    );
    expect(store.rows).toEqual([
      expect.objectContaining({ level: '80', emailStatus: 'sent' }),
    ]);
  });

  it('stays quiet under 80%', async () => {
    const { service, store, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(79));

    await service.evaluateOrg('org-1');

    expect(email.send).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(0);
  });

  it('emails each higher level as usage climbs', async () => {
    const { service, entitlements, email } = setup();
    for (const used of [80, 90, 95, 100]) {
      entitlements.readEntitlement.mockResolvedValue(planEntitlement(used));
      await service.evaluateOrg('org-1');
    }

    expect(subjects(email)).toEqual([
      'You have used 80% of your Akeed confirmations',
      'You have used 95% of your Akeed confirmations',
      'Akeed has paused order confirmations',
    ]);
  });

  it('records skipped levels on a jump and emails only the highest', async () => {
    const { service, store, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(
      store.rows.map((row) => [row.level, row.emailStatus, row.emailError]),
    ).toEqual([
      ['80', 'skipped', 'superseded'],
      ['95', 'skipped', 'superseded'],
      ['100', 'sent', null],
    ]);
  });

  it('alerts again in a new billing period', async () => {
    const { service, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(80));
    await service.evaluateOrg('org-1');
    entitlements.readEntitlement.mockResolvedValue(
      planEntitlement(80, '2026-10-31'),
    );
    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledTimes(2);
  });

  it('includes the blocked count, the action and the reset date', async () => {
    const { service, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');

    const [[message]] = email.send.mock.calls as unknown as [
      [{ text: string }],
    ];
    expect(message.text).toContain('3 orders are waiting');
    expect(message.text).toContain('Upgrade your plan');
    expect(message.text).toContain('2026-10-31');
    expect(message.text).toContain('https://app.example.test/dashboard');
  });

  it('ignores a source refused for a reason other than capacity', async () => {
    const { service, store, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue({
      ...planEntitlement(100),
      allowed: false,
    });

    await service.evaluateOrg('org-1');

    expect(store.rows).toHaveLength(0);
    expect(email.send).not.toHaveBeenCalled();
  });
});

describe('UsageAlertService credits', () => {
  it('alerts once per low-balance incident and again after a recovery', async () => {
    const { service, store, entitlements, email } = setup({
      mode: 'prepaid_credit',
    });
    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(8));
    await service.evaluateOrg('org-1');
    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(5));
    await service.evaluateOrg('org-1');
    expect(email.send).toHaveBeenCalledTimes(1);

    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(500));
    await service.evaluateOrg('org-1');
    expect(store.rows[0].resolved).toBe(true);

    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(9));
    await service.evaluateOrg('org-1');
    expect(email.send).toHaveBeenCalledTimes(2);
  });

  it('alerts when credits run out after a low alert', async () => {
    const { service, entitlements, email } = setup({ mode: 'prepaid_credit' });
    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(4));
    await service.evaluateOrg('org-1');
    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(0));
    await service.evaluateOrg('org-1');

    expect(subjects(email)).toEqual([
      'Your Akeed credits are running low',
      'Akeed has paused order confirmations',
    ]);
  });

  it('evaluates org credits once however many sources share them', async () => {
    const { service, sources, entitlements } = setup({
      mode: 'prepaid_credit',
    });
    sources.push({ ...PLAN_SOURCE, id: 'int-2' });
    entitlements.readEntitlement.mockResolvedValue(creditEntitlement(500));

    await service.evaluateOrg('org-1');

    expect(entitlements.readEntitlement).toHaveBeenCalledTimes(1);
  });
});

describe('UsageAlertService delivery', () => {
  it('writes to the store email when the store reported one', async () => {
    const { service, sources, store, entitlements, email } = setup();
    sources[0].notificationEmail = 'shop@example.test';
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(80));

    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'shop@example.test' }),
    );
    expect(store.repo.findOwnerEmail).not.toHaveBeenCalled();
  });

  it('records a skipped email when there is nobody to write to', async () => {
    const { service, store, entitlements, email } = setup();
    store.repo.findOwnerEmail.mockResolvedValue(null);
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(80));

    await service.evaluateOrg('org-1');

    expect(email.send).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({
      emailStatus: 'skipped',
      emailError: 'no_recipient',
    });
  });

  it('records a provider failure without retrying or throwing', async () => {
    const { service, store, entitlements, email } = setup();
    email.send.mockResolvedValue({
      status: 'failed',
      reason: 'provider_status_500',
    } as never);
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(80));

    await service.evaluateOrg('org-1');
    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({
      emailStatus: 'failed',
      emailError: 'provider_status_500',
    });
  });

  it('never throws when reading usage fails', async () => {
    const { service, entitlements } = setup();
    entitlements.readEntitlement.mockRejectedValue(new Error('db down'));

    await expect(service.evaluateOrg('org-1')).resolves.toBeUndefined();
  });
});

describe('UsageAlertService plan pools', () => {
  const pools = (akeedUsed: number, ownUsed: number) => ({
    akeed: { used: akeedUsed, limit: 100, remaining: 100 - akeedUsed },
    ownNumber: { used: ownUsed, limit: 300, remaining: 300 - ownUsed },
  });
  const textOf = (email: { send: jest.Mock }) =>
    (email.send.mock.calls as unknown as [{ text: string }][])[0][0].text;

  it('reports both pools once the merchant number has paid for sends', async () => {
    const { service, store, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue({
      ...planEntitlement(80),
      pools: pools(80, 12),
    });

    await service.evaluateOrg('org-1');

    const text = textOf(email);
    expect(text).toContain('Messages from Akeed: 80 of 100 used.');
    expect(text).toContain('Messages from your number: 12 of 300 used.');
    expect(text).toContain('Meta bills your business separately');
    expect(text).not.toContain('WhatsApp confirmations in this period');
    // The level, cycle and dedupe come from the same figures as before.
    expect(subjects(email)).toEqual([
      'You have used 80% of your Akeed confirmations',
    ]);
    expect(store.rows).toEqual([
      expect.objectContaining({ level: '80', cycleKey: '2026-10-01' }),
    ]);
  });

  it('keeps the original wording while only the Akeed pool counts', async () => {
    const { service, entitlements, email } = setup();
    entitlements.readEntitlement.mockResolvedValue({
      ...planEntitlement(80),
      pools: pools(80, 0),
    });

    await service.evaluateOrg('org-1');

    const text = textOf(email);
    expect(text).toContain(
      'You have used 80 of 100 WhatsApp confirmations in this period.',
    );
    expect(text).not.toContain('Messages from your number');
  });

  it('breaks combined figures down by pool without changing the level', async () => {
    const { service, store, entitlements, email } = setup();
    // The next send would go from the merchant's number, so the entitlement
    // already counts both pools: 320 of 400 is 80%.
    entitlements.readEntitlement.mockResolvedValue({
      ...planEntitlement(320),
      includedLimit: 400,
      pools: pools(90, 230),
    });

    await service.evaluateOrg('org-1');

    expect(store.rows).toEqual([expect.objectContaining({ level: '80' })]);
    const text = textOf(email);
    expect(text).toContain('Messages from Akeed: 90 of 100 used.');
    expect(text).toContain('Messages from your number: 230 of 300 used.');
  });
});

describe('UsageAlertService extra messages', () => {
  const facts = {
    rateMicros: 25_000,
    capMicros: 25_000_000,
    periodCount: 0,
    periodMicros: 0,
    pause: null,
  };
  const port = (plan: unknown) => ({
    evaluate: jest.fn(async () => plan),
  });

  it('records the plan limit but sends nothing while extra messages carry on', async () => {
    const extra = port({ replacesPlanLimit: true, levels: [], facts });
    const { service, store, entitlements, email } = setup({ extra });
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');

    expect(extra.evaluate).toHaveBeenCalledWith(
      { id: 'int-1', orgId: 'org-1' },
      expect.objectContaining({ consumedCount: 100, includedLimit: 100 }),
    );
    expect(email.send).not.toHaveBeenCalled();
    expect(store.rows).toContainEqual(
      expect.objectContaining({
        kind: 'plan_usage',
        level: '100',
        emailStatus: 'skipped',
        emailError: 'extra_messages',
      }),
    );
  });

  it('keeps the 80% and 95% plan emails', async () => {
    const extra = port({ replacesPlanLimit: true, levels: [], facts });
    const { service, entitlements, email } = setup({ extra });
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(95));

    await service.evaluateOrg('org-1');

    expect(subjects(email)).toEqual([
      'You have used 95% of your Akeed confirmations',
    ]);
  });

  it('sends one email inviting a store that is off, instead of the paused email', async () => {
    const extra = port({
      replacesPlanLimit: true,
      levels: ['not_authorized'],
      facts: { ...facts, capMicros: null, pause: 'off' },
    });
    const { service, store, entitlements, email } = setup({ extra });
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');
    await service.evaluateOrg('org-1');

    expect(email.send).toHaveBeenCalledTimes(1);
    const [message] = email.send.mock.calls[0] as unknown as [
      { subject: string; text: string },
    ];
    expect(message.subject).toBe('Akeed has paused order confirmations');
    expect(message.text).toContain('Switch on extra messages');
    expect(message.text).toContain('3 orders are waiting');
    expect(store.rows).toContainEqual(
      expect.objectContaining({
        kind: 'overage',
        level: 'not_authorized',
        cycleKey: '2026-10-01',
        emailStatus: 'sent',
      }),
    );
  });

  it('emails each extra-message level once per period, the highest of a jump', async () => {
    const extra = port({ replacesPlanLimit: true, levels: ['started'], facts });
    const { service, store, entitlements, email } = setup({ extra });
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');
    await service.evaluateOrg('org-1');
    extra.evaluate.mockResolvedValue({
      replacesPlanLimit: true,
      levels: ['started', 'cap_near', 'cap_reached'],
      facts,
    });
    await service.evaluateOrg('org-1');

    expect(subjects(email)).toEqual([
      'Akeed is now sending extra messages',
      'Akeed has paused order confirmations',
    ]);
    expect(store.rows).toContainEqual(
      expect.objectContaining({
        level: 'cap_near',
        emailStatus: 'skipped',
        emailError: 'superseded',
      }),
    );
  });

  it('sends the plan paused email when the store has no extra messages', async () => {
    const { service, entitlements, email } = setup({ extra: port(null) });
    entitlements.readEntitlement.mockResolvedValue(planEntitlement(100));

    await service.evaluateOrg('org-1');

    expect(subjects(email)).toEqual(['Akeed has paused order confirmations']);
    const [message] = email.send.mock.calls[0] as unknown as [{ text: string }];
    expect(message.text).toContain('Upgrade your plan');
    expect(message.text).not.toContain('extra message');
  });
});
