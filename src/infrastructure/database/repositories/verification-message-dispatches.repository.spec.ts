import { UsageAccountingRouter } from './usage-accounting.router';
import { PeriodicPlanAccounting } from './periodic-plan-accounting';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import * as schema from '../index';
import { creditAccounts, integrations } from '../schema';
import { CreditAccountingRepository } from './credit-accounting.repository';
import { PrepaidCreditAccounting } from './prepaid-credit-accounting';
import { VerificationMessageDispatchesRepository } from './verification-message-dispatches.repository';

/**
 * The dispatch ledger projects send outcomes onto the `verifications` row.
 * Those projections run outside `VerificationsRepository.updateStatus`, so they
 * carry their own terminal-status protection. Without it a customer's
 * `confirmed` reply is silently reverted to `sent` whenever provider acceptance
 * commits afterwards — including days later, when an operator resolves an
 * `outcome_unknown` dispatch from the admin console.
 */

type DispatchOverrides = Partial<{
  kind: 'initial' | 'follow_up';
  state: string;
  accountingMode: 'periodic_plan' | 'prepaid_credit';
  usageReserved: boolean;
  usagePeriodStart: string | null;
  providerMessageId: string | null;
  acceptedAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  attemptCount: number;
  leaseUntil: string | null;
}>;

function dispatchRow(overrides: DispatchOverrides = {}) {
  const {
    kind = 'initial',
    state = 'sending',
    accountingMode = 'periodic_plan',
    usageReserved = false,
    usagePeriodStart = null,
    providerMessageId = null,
    acceptedAt = null,
    deliveredAt = null,
    readAt = null,
    failedAt = null,
    attemptCount = 0,
    leaseUntil = null,
  } = overrides;
  // Column order must match the `verification_message_dispatches` table.
  return [
    'dispatch-1', // id
    'org-1', // org_id
    'integration-1', // integration_id
    'verification-1', // verification_id
    'verification-1:initial:1', // dispatch_key
    null, // deposit_reply_service_message_id
    1,
    accountingMode,
    kind,
    state,
    'akeed_system', // sender_kind
    null, // sender_connection_id
    null, // sender_phone_number_id
    null, // sender_reason
    'cod_verification', // template_name
    'ar', // language_code
    providerMessageId, // provider_message_id
    usagePeriodStart, // usage_period_start
    usageReserved,
    attemptCount, // attempt_count
    null, // last_error_code
    leaseUntil, // lease_until
    acceptedAt, // accepted_at
    deliveredAt, // delivered_at
    readAt, // read_at
    failedAt, // failed_at
    null, // resolved_at
    {}, // metadata
    '2026-05-15T00:00:00.000Z', // created_at
    '2026-05-15T00:00:00.000Z', // updated_at
    null, // template_variant_key
    null, // template_purpose
    null, // meta_template_name
    null, // meta_language_code
    null, // resolved_language
    null, // template_fallback_reason
    null, // template_skipped_key
    null, // billing_pool
    null, // billing_cost
    null, // billing_refunded_at
    null, // sender_connection_generation
    null, // sender_recovery_state
    0, // sender_retry_count
    0, // sender_recovery_version
    null, // sender_recovery_due_at
    null, // sender_recovery_template
    null, // fallback_for_dispatch_id
    false, // sender_automation_pending
  ];
}

/**
 * pg-proxy has no transaction support, so route the repository's transaction
 * callback at a proxy-backed session and capture the SQL it emits.
 */
function buildRepository(overrides: DispatchOverrides = {}) {
  const statements: { query: string; params: unknown[] }[] = [];
  const execute = jest.fn((query: string, params: unknown[]) => {
    statements.push({ query, params });
    if (query.trimStart().startsWith('select')) {
      return Promise.resolve({ rows: [dispatchRow(overrides)] });
    }
    if (
      query.includes('update "integration_monthly_usage" set') &&
      query.trimEnd().endsWith('returning "id"')
    ) {
      return Promise.resolve({ rows: [['usage-1']] });
    }
    if (
      query.includes('update "verification_message_dispatches" set') &&
      query.trimEnd().endsWith('returning "id"')
    ) {
      return Promise.resolve({ rows: [['dispatch-1']] });
    }
    return Promise.resolve({ rows: [] });
  });
  const session = drizzle(execute as never, { schema });
  const db = Object.assign(session, {
    transaction: (callback: (tx: typeof session) => unknown) =>
      callback(session),
  });
  const repository = new VerificationMessageDispatchesRepository(
    db as never,
    new UsageAccountingRouter(
      {} as never,
      new PeriodicPlanAccounting(),
      {} as never,
    ),
  );
  return { repository, statements };
}

function buildAcceptanceRecoveryRepository(options: {
  recoverByDispatchKey: boolean;
  verificationExists: boolean;
}) {
  const statements: { query: string; params: unknown[] }[] = [];
  const execute = jest.fn((query: string, params: unknown[]) => {
    statements.push({ query, params });
    if (
      query.trimStart().startsWith('select') &&
      query.includes('from "verification_message_dispatches"')
    ) {
      return Promise.resolve({
        rows:
          query.includes('"dispatch_key" =') && options.recoverByDispatchKey
            ? [dispatchRow()]
            : [],
      });
    }
    if (
      query.trimStart().startsWith('select') &&
      query.includes('from "verifications"')
    ) {
      return Promise.resolve({
        rows: options.verificationExists ? [['verification-1']] : [],
      });
    }
    if (query.includes('update "verification_message_dispatches" set')) {
      return Promise.resolve({
        rows: [
          dispatchRow({
            state: 'accepted',
            providerMessageId: 'wamid-recovered',
            acceptedAt: '2026-05-15T00:10:00.000Z',
          }),
        ],
      });
    }
    return Promise.resolve({ rows: [] });
  });
  const session = drizzle(execute as never, { schema });
  const db = {
    transaction: (callback: (tx: unknown) => unknown) => callback(session),
  };
  return {
    repository: new VerificationMessageDispatchesRepository(
      db as never,
      new UsageAccountingRouter(
        {} as never,
        new PeriodicPlanAccounting(),
        {} as never,
      ),
    ),
    statements,
  };
}

function verificationUpdates(
  statements: { query: string; params: unknown[] }[],
) {
  return statements.filter((statement) =>
    statement.query.includes('update "verifications" set'),
  );
}

/**
 * An entitled Standalone source, built from the live column order so the
 * fixture cannot drift out of sync with the schema.
 */
function integrationRow(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    id: 'integration-1',
    org_id: 'org-1',
    platform_type: 'shopify',
    is_active: true,
    billing_status: 'active',
    billing_plan_id: 'starter',
    billing_activated_at: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
  return Object.values(getTableColumns(integrations)).map(
    (column) => values[column.name] ?? null,
  );
}

/** An approved, solvent credit account carrying exactly the one hold below. */
function creditAccountRow() {
  const values: Record<string, unknown> = {
    org_id: 'org-1',
    status: 'active',
    posted_balance: 0,
    held_credits: 1,
    version: 3,
    created_at: '2026-05-01T00:00:00.000Z',
    updated_at: '2026-05-01T00:00:00.000Z',
  };
  return Object.values(getTableColumns(creditAccounts)).map(
    (column) => values[column.name] ?? null,
  );
}

/**
 * Like {@link buildRepository}, but answers the `integrations` lookup that the
 * claim path makes so entitlement resolves.
 */
function buildClaimRepository(overrides: DispatchOverrides = {}) {
  const statements: { query: string; params: unknown[] }[] = [];
  const execute = jest.fn((query: string, params: unknown[]) => {
    statements.push({ query, params });
    if (!query.trimStart().startsWith('select')) {
      return Promise.resolve({ rows: [] });
    }
    if (query.includes('from "integrations"')) {
      return Promise.resolve({ rows: [integrationRow()] });
    }
    return Promise.resolve({ rows: [dispatchRow(overrides)] });
  });
  const session = drizzle(execute as never, { schema });
  const db = {
    transaction: (callback: (tx: unknown) => unknown) => callback(session),
  };
  const repository = new VerificationMessageDispatchesRepository(
    db as never,
    new UsageAccountingRouter(
      {} as never,
      new PeriodicPlanAccounting(),
      {} as never,
    ),
  );
  return { repository, statements };
}

function dispatchUpdates(statements: { query: string; params: unknown[] }[]) {
  return statements.filter((statement) =>
    statement.query.includes('update "verification_message_dispatches" set'),
  );
}

const EXPIRED_LEASE = '2026-05-15T00:00:00.000Z';

describe('VerificationMessageDispatchesRepository acceptance recovery', () => {
  const acceptance = {
    dispatchId: 'stale-dispatch-id',
    verificationId: 'verification-1',
    kind: 'initial' as const,
    providerMessageId: 'wamid-recovered',
    sentAt: '2026-05-15T00:10:00.000Z',
  };

  it('recovers an id miss through the stable dispatch key', async () => {
    const { repository, statements } = buildAcceptanceRecoveryRepository({
      recoverByDispatchKey: true,
      verificationExists: true,
    });

    await expect(repository.markAccepted(acceptance)).resolves.toMatchObject({
      outcome: 'accepted',
    });

    const dispatchSelects = statements.filter(
      ({ query }) =>
        query.trimStart().startsWith('select') &&
        query.includes('from "verification_message_dispatches"'),
    );
    expect(dispatchSelects).toHaveLength(4);
    expect(dispatchSelects[1].query).toContain('"dispatch_key"');
    expect(dispatchSelects[1].params).toContain('verification-1:initial:1');
  });

  it('distinguishes a deleted verification from a missing dispatch row', async () => {
    const { repository } = buildAcceptanceRecoveryRepository({
      recoverByDispatchKey: false,
      verificationExists: false,
    });

    await expect(repository.markAccepted(acceptance)).resolves.toEqual({
      outcome: 'verification_missing',
    });
  });
});

/**
 * An expired lease means the worker holding the send died before it recorded an
 * acceptance. Parking the dispatch at `outcome_unknown` stranded the
 * verification at `pending` for good: every later claim then returned early
 * without sending, and only staff resolution could free it.
 */
describe('VerificationMessageDispatchesRepository lease reclaim', () => {
  const claimParams = {
    orgId: 'org-1',
    integrationId: 'integration-1',
    verificationId: 'verification-1',
    kind: 'initial' as const,
    templateName: 'cod_verification',
    languageCode: 'ar',
    leaseUntil: '2999-01-01T00:00:00.000Z',
  };

  it('re-claims a send whose lease expired instead of parking it', async () => {
    const { repository, statements } = buildClaimRepository({
      state: 'sending',
      leaseUntil: EXPIRED_LEASE,
      attemptCount: 1,
      usageReserved: true,
      usagePeriodStart: '2026-05-01T00:00:00.000Z',
    });

    const result = await repository.claim(claimParams);

    expect(result.outcome).toBe('claimed');
    const updates = dispatchUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0].query).toContain('"state" = $');
    // The reclaim keeps the reason the previous attempt was abandoned; it is
    // the only trace that this send is a retry rather than a first try.
    expect(updates[0].params).toContain('dispatch_lease_expired');
    expect(updates[0].params).toContain('sending');
    // The usage was reserved by the original claim, so re-claiming must not
    // charge the merchant a second time for one logical send.
    expect(
      statements.some((statement) =>
        statement.query.includes('integration_monthly_usage'),
      ),
    ).toBe(false);
  });

  it('parks the dispatch once the reclaim budget is spent', async () => {
    const { repository, statements } = buildClaimRepository({
      state: 'sending',
      leaseUntil: EXPIRED_LEASE,
      attemptCount: 2,
      usageReserved: true,
    });

    const result = await repository.claim(claimParams);

    expect(result.outcome).toBe('outcome_unknown');
    const updates = dispatchUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0].params).toContain('outcome_unknown');
  });

  it('leaves a dispatch alone while its lease is still live', async () => {
    const { repository, statements } = buildClaimRepository({
      state: 'sending',
      leaseUntil: '2999-01-01T00:00:00.000Z',
      attemptCount: 1,
      usageReserved: true,
    });

    const result = await repository.claim(claimParams);

    expect(result.outcome).toBe('busy');
    expect(dispatchUpdates(statements)).toHaveLength(0);
  });
});

/**
 * The onboarding test is free: it is claimed and leased like any send, but it
 * never reserves usage, so release and restore can never move the counter.
 */
describe('VerificationMessageDispatchesRepository billing-exempt claims', () => {
  const claimParams = {
    orgId: 'org-1',
    integrationId: 'integration-1',
    verificationId: 'verification-1',
    kind: 'initial' as const,
    templateName: 'cod_verification',
    languageCode: 'ar',
    leaseUntil: '2999-01-01T00:00:00.000Z',
  };

  it('claims an onboarding test without reserving usage', async () => {
    const { repository, statements } = buildClaimRepository({
      state: 'ready',
    });

    const result = await repository.claim({
      ...claimParams,
      billingExempt: true,
    });

    expect(result).toMatchObject({ outcome: 'claimed' });
    expect(result).not.toHaveProperty('usage');
    expect(
      statements.some((statement) =>
        statement.query.includes('integration_monthly_usage'),
      ),
    ).toBe(false);
    const updates = dispatchUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0].query).toContain('"metadata"');
    const setClause = updates[0].query.split(' where ')[0];
    expect(setClause).not.toContain('"usage_reserved"');
    expect(setClause).not.toContain('"usage_period_start"');
  });

  it('reserves no credit for a Standalone source billed by prepaid credits', async () => {
    const statements: { query: string; params: unknown[] }[] = [];
    const execute = jest.fn((query: string, params: unknown[]) => {
      statements.push({ query, params });
      if (!query.trimStart().startsWith('select')) {
        return Promise.resolve({ rows: [] });
      }
      if (query.includes('from "integrations"')) {
        return Promise.resolve({
          rows: [
            integrationRow({
              platform_type: 'standalone',
              onboarding_status: 'pending',
              billing_status: null,
              billing_plan_id: null,
              billing_activated_at: null,
            }),
          ],
        });
      }
      return Promise.resolve({ rows: [dispatchRow({ state: 'ready' })] });
    });
    const session = drizzle(execute as never, { schema });
    const accounting = {
      mode: jest.fn().mockReturnValue('prepaid_credit'),
    };
    const repository = new VerificationMessageDispatchesRepository(
      {
        transaction: (callback: (tx: unknown) => unknown) => callback(session),
      } as never,
      accounting as never,
    );

    const result = await repository.claim({
      ...claimParams,
      billingExempt: true,
    });

    expect(result).toMatchObject({ outcome: 'claimed' });
    expect(result).not.toHaveProperty('usage');
    expect(
      statements.some(
        ({ query }) =>
          query.includes('credit_') ||
          query.includes('integration_monthly_usage'),
      ),
    ).toBe(false);
  });

  it('still reserves usage for a normal claim', async () => {
    const { repository, statements } = buildClaimRepository({
      state: 'ready',
    });

    await repository.claim(claimParams);

    expect(
      statements.some((statement) =>
        statement.query.includes('integration_monthly_usage'),
      ),
    ).toBe(true);
  });
});

describe('VerificationMessageDispatchesRepository usage refunds', () => {
  const periodStart = '2026-05-01';

  it.each(['initial', 'follow_up'] as const)(
    'atomically refunds a failed %s provider call and projects its failure',
    async (kind) => {
      const { repository, statements } = buildRepository({
        kind,
        usageReserved: true,
        usagePeriodStart: periodStart,
      });

      await expect(
        repository.markFailedProviderOutcome(
          'dispatch-1',
          'provider_exception',
        ),
      ).resolves.toBe(1);

      const [usageUpdate] = statements.filter((statement) =>
        statement.query.includes('update "integration_monthly_usage" set'),
      );
      expect(usageUpdate?.query).toContain(
        'GREATEST("integration_monthly_usage"."consumed_count" - 1, 0)',
      );
      expect(usageUpdate?.params).toEqual(
        expect.arrayContaining(['integration-1', periodStart]),
      );

      const [dispatchUpdate] = dispatchUpdates(statements);
      expect(dispatchUpdate.params).toEqual(
        expect.arrayContaining([
          'outcome_unknown',
          false,
          'provider_exception',
        ]),
      );

      const [verificationUpdate] = verificationUpdates(statements);
      expect(verificationUpdate).toBeDefined();
      if (kind === 'initial') {
        expect(verificationUpdate.params).toContain('failed');
        expect(verificationUpdate.params).toContain(
          JSON.stringify({
            reason: 'provider_outcome_unknown',
            kind: 'initial',
          }),
        );
      } else {
        expect(verificationUpdate.query).not.toContain(
          "'failed'::verification_status",
        );
        expect(verificationUpdate.params).toEqual(
          expect.arrayContaining([expect.stringContaining('follow_up_failed')]),
        );
      }
    },
  );

  it('does not refund an already released provider failure twice', async () => {
    const { repository, statements } = buildRepository({
      usageReserved: false,
      usagePeriodStart: periodStart,
    });

    await repository.markFailedProviderOutcome(
      'dispatch-1',
      'provider_exception',
    );

    expect(
      statements.some((statement) =>
        statement.query.includes('update "integration_monthly_usage" set'),
      ),
    ).toBe(false);
  });

  it('refunds a Meta failed status exactly once', async () => {
    const { repository, statements } = buildRepository({
      state: 'accepted',
      usageReserved: true,
      usagePeriodStart: periodStart,
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
    );

    const usageUpdates = statements.filter((statement) =>
      statement.query.includes('update "integration_monthly_usage" set'),
    );
    expect(usageUpdates).toHaveLength(1);
    expect(usageUpdates[0].query).toContain('GREATEST');
    const [dispatchUpdate] = dispatchUpdates(statements);
    expect(dispatchUpdate.params).toEqual(
      expect.arrayContaining([false, '2026-05-15T03:00:00.000Z']),
    );
  });

  it('does not decrement usage for a duplicate Meta failure', async () => {
    const { repository, statements } = buildRepository({
      state: 'accepted',
      usageReserved: false,
      usagePeriodStart: periodStart,
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
    );

    expect(
      statements.some((statement) =>
        statement.query.includes('update "integration_monthly_usage" set'),
      ),
    ).toBe(false);
  });

  it('restores a refunded unknown dispatch when staff resolves it as accepted', async () => {
    const { repository, statements } = buildRepository({
      state: 'outcome_unknown',
      usageReserved: false,
      usagePeriodStart: periodStart,
    });

    await expect(
      repository.markAccepted({
        dispatchId: 'dispatch-1',
        providerMessageId: 'wamid-resolved',
        sentAt: '2026-05-15T04:00:00.000Z',
      }),
    ).resolves.toMatchObject({ outcome: 'accepted' });

    const [usageUpdate] = statements.filter((statement) =>
      statement.query.includes('update "integration_monthly_usage" set'),
    );
    expect(usageUpdate.query).toContain(
      '"integration_monthly_usage"."consumed_count" + 1',
    );
    expect(usageUpdate.params).toEqual(
      expect.arrayContaining(['integration-1', periodStart]),
    );
    const [dispatchUpdate] = dispatchUpdates(statements);
    expect(dispatchUpdate.params).toContain(true);
  });

  it('keeps successful provider statuses counted', async () => {
    const { repository, statements } = buildRepository({
      state: 'accepted',
      usageReserved: true,
      usagePeriodStart: periodStart,
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'delivered',
      '2026-05-15T03:00:00.000Z',
    );

    expect(
      statements.some((statement) =>
        statement.query.includes('update "integration_monthly_usage" set'),
      ),
    ).toBe(false);
  });
});

describe('VerificationMessageDispatchesRepository terminal-state protection', () => {
  it('does not regress a terminal status when an initial send is accepted', async () => {
    const { repository, statements } = buildRepository();

    await repository.markAccepted({
      dispatchId: 'dispatch-1',
      providerMessageId: 'wamid-1',
      sentAt: '2026-05-15T00:10:00.000Z',
    });

    const [update] = verificationUpdates(statements);
    expect(update).toBeDefined();

    // The status is written through a CASE that preserves an existing terminal
    // value rather than overwriting it with 'sent'.
    expect(update.query).toMatch(
      /"status" = CASE\s+WHEN "verifications"\."status" IN \('confirmed', 'canceled'\) THEN "verifications"\."status"/,
    );

    // ...while the send facts are still recorded, because the message really
    // was accepted by the provider and both audit and billing depend on them.
    expect(update.query).toMatch(/"wa_message_id" = \$\d+/);
    expect(update.query).toMatch(/"last_sent_at" = \$\d+/);
    expect(update.query).toContain(
      'COALESCE("verifications"."attempts", 0) + 1',
    );
    expect(update.params).toEqual(
      expect.arrayContaining(['wamid-1', '2026-05-15T00:10:00.000Z']),
    );
  });

  it('does not repoint message identity on a terminal verification for follow-ups', async () => {
    const { repository, statements } = buildRepository({ kind: 'follow_up' });

    await repository.markAccepted({
      dispatchId: 'dispatch-1',
      providerMessageId: 'wamid-follow-up',
      sentAt: '2026-05-15T02:00:00.000Z',
    });

    const [update] = verificationUpdates(statements);
    expect(update).toBeDefined();
    expect(update.query).toMatch(
      /"verifications"\."status" not in \(\$\d+, \$\d+, \$\d+\)/,
    );
    expect(update.params).toEqual(
      expect.arrayContaining(['confirmed', 'canceled', 'awaiting_deposit']),
    );
    // A follow-up carries a floor, not an assignment: an accepted reminder
    // proves a message went out, so the row must not keep claiming `pending`,
    // but a row already at `delivered`/`read` keeps the further state it earned.
    expect(update.query).toMatch(
      /"status" = CASE\s+WHEN "verifications"\."status" IS NULL OR "verifications"\."status" = 'pending'\s+THEN 'sent'::verification_status\s+ELSE "verifications"\."status"/,
    );
  });

  it('repairs a verification left behind by an already-accepted dispatch', async () => {
    // The reported bug: the ledger says the message was accepted, the
    // verification still says `pending`, and because the dispatch is already
    // `accepted` no send will ever run again to fix it. `markAccepted` must
    // project on this path instead of returning early, or the row stays wrong
    // forever and the merchant is told nobody was contacted.
    const { repository, statements } = buildRepository({
      state: 'accepted',
      providerMessageId: 'wamid-original',
      acceptedAt: '2026-05-15T00:10:00.000Z',
    });

    await repository.markAccepted({
      dispatchId: 'dispatch-1',
      providerMessageId: 'wamid-ignored',
      sentAt: '2026-06-01T00:00:00.000Z',
    });

    const [update] = verificationUpdates(statements);
    expect(update).toBeDefined();

    // A floor, never an assignment: a row that already reached `delivered` or
    // `read` must not be dragged back to `sent` by the repair.
    expect(update.query).toMatch(
      /"status" = CASE\s+WHEN "verifications"\."status" IS NULL OR "verifications"\."status" = 'pending'\s+THEN 'sent'::verification_status\s+ELSE "verifications"\."status"/,
    );

    // The original acceptance facts are restored, not today's clock, and the
    // attempt counter is untouched — nothing new was actually sent.
    expect(update.params).toEqual(
      expect.arrayContaining(['wamid-original', '2026-05-15T00:10:00.000Z']),
    );
    expect(update.params).not.toEqual(
      expect.arrayContaining(['wamid-ignored']),
    );
    expect(update.query).not.toContain(
      'COALESCE("verifications"."attempts", 0) + 1',
    );
  });

  it('leaves the ledger row alone while repairing the projection', async () => {
    // The repair must not restamp `accepted_at` or re-resolve the dispatch;
    // only the lagging verification projection is being corrected.
    const { repository, statements } = buildRepository({
      state: 'accepted',
      providerMessageId: 'wamid-original',
      acceptedAt: '2026-05-15T00:10:00.000Z',
    });

    await repository.markAccepted({
      dispatchId: 'dispatch-1',
      providerMessageId: 'wamid-ignored',
      sentAt: '2026-06-01T00:00:00.000Z',
    });

    const ledgerUpdates = statements.filter((statement) =>
      statement.query.includes('update "verification_message_dispatches" set'),
    );
    expect(ledgerUpdates).toHaveLength(0);
  });

  it('does not regress a terminal status when a dispatch is resolved as not accepted', async () => {
    const { repository, statements } = buildRepository({
      state: 'outcome_unknown',
    });

    await repository.resolveNotAccepted('dispatch-1');

    const [update] = verificationUpdates(statements);
    expect(update).toBeDefined();
    expect(update.query).toMatch(
      /"status" = CASE\s+WHEN "verifications"\."status" IN \('confirmed', 'canceled'\) THEN "verifications"\."status"/,
    );
    expect(update.params).toEqual(
      expect.arrayContaining([
        JSON.stringify({ reason: 'provider_not_accepted', kind: 'initial' }),
      ]),
    );
  });
});

/**
 * A Standalone dispatch on prepaid credits, with the credit account and its
 * invariant check answered so the accounting lock succeeds.
 */
function buildPrepaidRepository(overrides: DispatchOverrides = {}) {
  const statements: { query: string; params: unknown[] }[] = [];
  const execute = jest.fn((query: string, params: unknown[]) => {
    statements.push({ query, params });
    if (!query.trimStart().startsWith('select')) {
      return Promise.resolve({ rows: [] });
    }
    if (query.includes('from "integrations"')) {
      return Promise.resolve({
        rows: [integrationRow({ platform_type: 'standalone' })],
      });
    }
    // The invariant report is a projection, not `select *`; it is the only
    // credit-account read that aggregates the ledger and the held reservations.
    if (query.includes('COALESCE(sum(')) {
      return Promise.resolve({ rows: [['org-1', 0, 1, '0', '1']] });
    }
    if (query.includes('from "credit_accounts"')) {
      return Promise.resolve({ rows: [creditAccountRow()] });
    }
    return Promise.resolve({
      rows: [dispatchRow({ accountingMode: 'prepaid_credit', ...overrides })],
    });
  });
  const session = drizzle(execute as never, { schema });
  const db = Object.assign(session, {
    transaction: (callback: (tx: typeof session) => unknown) =>
      callback(session),
  });
  const repository = new VerificationMessageDispatchesRepository(
    db as never,
    new UsageAccountingRouter(
      new PrepaidCreditAccounting(
        new CreditAccountingRepository(session as never),
      ),
      new PeriodicPlanAccounting(),
      {} as never,
    ),
  );
  return { repository, statements };
}

function creditWrites(statements: { query: string; params: unknown[] }[]) {
  return statements.filter(
    (statement) =>
      statement.query.includes('insert into "credit_ledger_entries"') ||
      statement.query.includes('update "credit_reservations" set') ||
      statement.query.includes('update "credit_accounts" set'),
  );
}

/**
 * A send whose acceptance could not be persisted is salvaged at
 * `outcome_unknown` while keeping its provider message id and its credit hold
 * (see `VerificationSendService.salvageAcceptance`). Meta still reports on that
 * message id. Refusing those receipts threw out of the status handler, which
 * abandoned the rest of the batch and left Meta retrying the same payload.
 */
describe('VerificationMessageDispatchesRepository prepaid provider statuses', () => {
  it.each(['delivered', 'read'] as const)(
    'records a %s receipt for a salvaged dispatch without moving credits',
    async (status) => {
      const { repository, statements } = buildPrepaidRepository({
        state: 'outcome_unknown',
        providerMessageId: 'wamid-salvaged',
      });

      await expect(
        repository.recordProviderStatus(
          'dispatch-1',
          status,
          '2026-05-15T03:00:00.000Z',
        ),
      ).resolves.toBeDefined();

      expect(creditWrites(statements)).toHaveLength(0);
      expect(verificationUpdates(statements)).toHaveLength(1);
    },
  );

  it('records a failed receipt for a salvaged dispatch without reversing an unposted consumption', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'outcome_unknown',
      providerMessageId: 'wamid-salvaged',
    });

    await expect(
      repository.recordProviderStatus(
        'dispatch-1',
        'failed',
        '2026-05-15T03:00:00.000Z',
      ),
    ).resolves.toBeDefined();

    expect(creditWrites(statements)).toHaveLength(0);
    const [dispatchUpdate] = dispatchUpdates(statements);
    expect(dispatchUpdate.params).toContain('2026-05-15T03:00:00.000Z');
  });

  it('still fails closed for a state that cannot hold a provider message id', async () => {
    const { repository } = buildPrepaidRepository({
      state: 'rejected',
      providerMessageId: 'wamid-impossible',
    });

    await expect(
      repository.recordProviderStatus(
        'dispatch-1',
        'delivered',
        '2026-05-15T03:00:00.000Z',
      ),
    ).rejects.toMatchObject({
      response: { code: 'PAYMENT_PENDING_RECONCILIATION' },
    });
  });

  it('skips the projection when a parked dispatch has no provider message id', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'outcome_unknown',
    });

    await expect(
      repository.recordProviderStatus(
        'dispatch-1',
        'delivered',
        '2026-05-15T03:00:00.000Z',
      ),
    ).resolves.toEqual({ verificationRows: [] });

    expect(verificationUpdates(statements)).toHaveLength(0);
  });
});

/**
 * A number that cannot receive WhatsApp (Meta 131026) moves the verification
 * to `no_whatsapp`. Usage follows the failed-message rules already in place:
 * returned once, never twice, and not at all once a message was delivered.
 */
describe('VerificationMessageDispatchesRepository no-WhatsApp receipts', () => {
  const periodStart = '2026-05-01';
  const noWhatsapp = { code: 131026, title: 'Message undeliverable' };

  function usageUpdates(statements: { query: string; params: unknown[] }[]) {
    return statements.filter((statement) =>
      statement.query.includes('update "integration_monthly_usage" set'),
    );
  }

  it('returns the periodic-plan usage exactly once', async () => {
    const { repository, statements } = buildRepository({
      state: 'accepted',
      usageReserved: true,
      usagePeriodStart: periodStart,
      providerMessageId: 'wamid-1',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
      noWhatsapp,
    );

    expect(usageUpdates(statements)).toHaveLength(1);
    expect(usageUpdates(statements)[0].query).toContain('GREATEST');
    expect(dispatchUpdates(statements)[0].params).toContain(
      '{"providerErrorCode":"131026"}',
    );
  });

  it('returns nothing for a duplicate periodic-plan receipt', async () => {
    const { repository, statements } = buildRepository({
      state: 'accepted',
      usageReserved: false,
      usagePeriodStart: periodStart,
      providerMessageId: 'wamid-1',
      failedAt: '2026-05-15T03:00:00.000Z',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:05.000Z',
      noWhatsapp,
    );

    expect(usageUpdates(statements)).toHaveLength(0);
  });

  // The credit reversal itself is exercised against Postgres by the
  // credit-usage contract suite; this pins the projection's SQL.
  it('projects no_whatsapp on a prepaid row, guarded on delivery', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'outcome_unknown',
      providerMessageId: 'wamid-1',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
      noWhatsapp,
    );

    const [update] = verificationUpdates(statements);
    expect(update.query).toContain("'no_whatsapp'::verification_status");
    expect(update.query).toContain(
      '("verifications"."delivered_at" IS NULL AND "verifications"."read_at" IS NULL)',
    );
    expect(update.query).toContain(
      'COALESCE("verifications"."no_whatsapp_at",',
    );
    expect(update.query).toMatch(/"status" not in \([^)]*\$\d+[^)]*\)/);
    expect(update.params).toEqual(
      expect.arrayContaining(['no_reply', 'no_whatsapp', '131026']),
    );
  });

  it('moves no credit and no status for a duplicate prepaid receipt', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'accepted',
      providerMessageId: 'wamid-1',
      failedAt: '2026-05-15T03:00:00.000Z',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:05.000Z',
      noWhatsapp,
    );

    expect(creditWrites(statements)).toHaveLength(0);
    expect(verificationUpdates(statements)).toHaveLength(0);
  });

  it('ignores a report that arrives after the message was delivered', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'accepted',
      providerMessageId: 'wamid-1',
      deliveredAt: '2026-05-15T02:30:00.000Z',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
      noWhatsapp,
    );

    expect(creditWrites(statements)).toHaveLength(0);
    expect(verificationUpdates(statements)).toHaveLength(0);
  });

  it('keeps the generic failure projection for other codes', async () => {
    const { repository, statements } = buildPrepaidRepository({
      state: 'outcome_unknown',
      providerMessageId: 'wamid-1',
    });

    await repository.recordProviderStatus(
      'dispatch-1',
      'failed',
      '2026-05-15T03:00:00.000Z',
      { code: 131049, title: 'Not delivered' },
    );

    const [update] = verificationUpdates(statements);
    expect(update.query.split(' returning ')[0]).not.toContain('no_whatsapp');
    expect(update.params).toEqual(
      expect.arrayContaining([
        'failed',
        expect.stringContaining('provider_delivery_failed'),
      ]),
    );
  });

  it('releases the usage of a send the provider refused with 131026', async () => {
    const { repository, statements } = buildRepository({
      state: 'sending',
      usageReserved: true,
      usagePeriodStart: periodStart,
    });

    await repository.resolveNotAccepted(
      'dispatch-1',
      undefined,
      true,
      '131026',
    );

    expect(usageUpdates(statements)).toHaveLength(1);
    const [update] = verificationUpdates(statements);
    expect(update.query).toContain("'no_whatsapp'::verification_status");
    expect(update.params).toEqual(
      expect.arrayContaining(['131026', 'no_whatsapp']),
    );
    expect(update.params).not.toContain(
      JSON.stringify({ reason: 'provider_not_accepted', kind: 'initial' }),
    );
  });
});
