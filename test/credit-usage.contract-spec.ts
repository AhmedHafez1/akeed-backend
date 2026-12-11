import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { creditUsageHarness } from './contracts/credit-usage-harness';
import type { PrepaidCreditAccounting } from '../src/infrastructure/database/repositories/prepaid-credit-accounting';
import {
  creditAccounts,
  creditLedgerEntries,
  verificationMessageDispatches,
  verifications,
  adminAccessAudit,
  integrationMonthlyUsage,
  providerMessageReceipts,
} from '../src/infrastructure/database/schema';

const harness = creditUsageHarness();
const { db, dispatches, merchant, verification, acceptance, balance } = harness;

async function claim(input: Awaited<ReturnType<typeof verification>>) {
  const result = await dispatches.claim(input);
  if (result.outcome !== 'claimed')
    throw new Error(`Expected claim, received ${result.outcome}`);
  return result.dispatch;
}

describe('PostgreSQL usage accounting', () => {
  beforeAll(harness.setup);
  afterAll(harness.teardown);
  afterEach(() => jest.restoreAllMocks());

  it('serializes the last credit across distinct sends and isolates organizations', async () => {
    const source = await merchant(1);
    const inputs = await Promise.all([
      verification(source),
      verification(source),
    ]);
    const results = await Promise.all(
      inputs.map((input) => dispatches.claim(input)),
    );
    expect(results.map((result) => result.outcome).sort()).toEqual([
      'blocked',
      'claimed',
    ]);
    expect(
      results.find((result) => result.outcome === 'blocked'),
    ).toMatchObject({ reason: 'INSUFFICIENT_CREDITS' });
    await balance(source.orgId, 1, 1);
    const other = await merchant(1);
    await claim(await verification(other));
    await balance(other.orgId, 1, 1);
  });

  it('reuses a duplicate dispatch and consumes initial/follow-up separately exactly once', async () => {
    const source = await merchant(3);
    const input = await verification(source);
    const results = await Promise.all([
      dispatches.claim(input),
      dispatches.claim(input),
    ]);
    expect(results.map((result) => result.outcome).sort()).toEqual([
      'busy',
      'claimed',
    ]);
    const claimed = results.find((result) => result.outcome === 'claimed')!;
    if (claimed.outcome !== 'claimed') throw new Error('Missing claim');
    const messageId = randomUUID();
    await Promise.all([
      acceptance(claimed.dispatch, messageId),
      acceptance(claimed.dispatch, messageId),
    ]);
    await balance(source.orgId, 2, 0);
    const follow = await dispatches.claim({ ...input, kind: 'follow_up' });
    if (follow.outcome !== 'claimed') throw new Error('Missing follow-up');
    const followMessageId = randomUUID();
    await acceptance(follow.dispatch, followMessageId);
    await acceptance(follow.dispatch, followMessageId);
    await balance(source.orgId, 1, 0);
    const [result] = await db
      .select()
      .from(verifications)
      .where(eq(verifications.id, input.verificationId));
    expect(result.followUpAttempts).toBe(1);
    await db
      .update(verifications)
      .set({ status: 'no_reply' })
      .where(eq(verifications.id, input.verificationId));
    await balance(source.orgId, 1, 0);
  });

  it('keeps exception/missing-id ambiguity held and never resends an expired lease', async () => {
    const source = await merchant(2);
    const input = await verification(source);
    const first = await claim({ ...input, leaseUntil: '2000-01-01T00:00:00Z' });
    expect(await dispatches.claim(input)).toMatchObject({
      outcome: 'outcome_unknown',
    });
    expect(await dispatches.claim(input)).toMatchObject({
      outcome: 'outcome_unknown',
    });
    await balance(source.orgId, 2, 1);
    const second = await claim(await verification(source));
    await dispatches.markFailedProviderOutcome(
      second.id,
      'missing_provider_message_id',
    );
    await balance(source.orgId, 2, 2);
    await acceptance(first);
    await balance(source.orgId, 1, 1);
  });

  it('records receipts for salvaged ambiguous sends without moving credits', async () => {
    const source = await merchant(2);
    const input = await verification(source);
    const dispatch = await claim(input);
    const providerMessageId = randomUUID();
    // Reproduce `VerificationSendService.salvageAcceptance`: the provider
    // returned a message id, persisting the acceptance failed, so the dispatch
    // parks at `outcome_unknown` while the credit stays held. Meta still
    // reports delivery on that message id, and refusing those receipts threw
    // out of the status handler and stalled the whole webhook batch.
    expect(
      await dispatches.markOutcomeUnknown(
        dispatch.id,
        'acceptance_persistence_failed',
        providerMessageId,
      ),
    ).toBe(1);
    await dispatches.projectAcceptanceWithoutLedger({
      verificationId: input.verificationId,
      kind: input.kind,
      providerMessageId,
      sentAt: new Date().toISOString(),
    });

    const delivered = await dispatches.recordProviderStatus(
      dispatch.id,
      'delivered',
      new Date().toISOString(),
    );
    expect(delivered?.verificationRows).toHaveLength(1);

    const failedInput = await verification(source);
    const failedDispatch = await claim(failedInput);
    const failedProviderMessageId = randomUUID();
    expect(
      await dispatches.markOutcomeUnknown(
        failedDispatch.id,
        'acceptance_persistence_failed',
        failedProviderMessageId,
      ),
    ).toBe(1);
    await dispatches.projectAcceptanceWithoutLedger({
      verificationId: failedInput.verificationId,
      kind: failedInput.kind,
      providerMessageId: failedProviderMessageId,
      sentAt: new Date().toISOString(),
    });
    const failed = await dispatches.recordProviderStatus(
      failedDispatch.id,
      'failed',
      new Date().toISOString(),
    );
    expect(failed?.verificationRows).toHaveLength(1);
    const [recordedFailedDispatch] = await db
      .select({ failedAt: verificationMessageDispatches.failedAt })
      .from(verificationMessageDispatches)
      .where(eq(verificationMessageDispatches.id, failedDispatch.id));
    expect(recordedFailedDispatch.failedAt).not.toBeNull();
    // Nothing was ever posted, so there is nothing to reverse: the hold stands
    // and the ledger carries only the opening grant.
    await balance(source.orgId, 2, 2);
    expect(
      await db
        .select()
        .from(creditLedgerEntries)
        .where(eq(creditLedgerEntries.orgId, source.orgId)),
    ).toMatchObject([{ type: 'free_grant' }]);

    // Staff resolution is still the only thing that settles either hold. The
    // delivered send can be accepted; the failed receipt remains held for a
    // separate evidence-backed resolution instead of being guessed away.
    await acceptance(dispatch, providerMessageId);
    await balance(source.orgId, 1, 1);
  });

  describe('receipts that beat the acceptance commit', () => {
    // Meta can report a message delivered before the transaction that stores
    // its wamid has committed. Those receipts used to match nothing and be
    // dropped, leaving the verification at `sent` for good.
    function gateTransition(action: 'consume' | 'reverse') {
      type TransitionArgs = Parameters<PrepaidCreditAccounting['transition']>;
      const prepaid: PrepaidCreditAccounting = harness.prepaid;
      const original = prepaid.transition.bind(prepaid) as (
        ...args: TransitionArgs
      ) => Promise<void>;
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const inFlight = new Promise<void>((resolve) => (reached = resolve));
      jest
        .spyOn(prepaid, 'transition')
        .mockImplementation(async (...args: TransitionArgs) => {
          if (args[2] === action) {
            reached();
            await gate;
          }
          return original(...args);
        });
      return { release, inFlight };
    }

    async function receiptsFor(providerMessageId: string) {
      return db
        .select()
        .from(providerMessageReceipts)
        .where(
          eq(providerMessageReceipts.providerMessageId, providerMessageId),
        );
    }

    it('parks a receipt that arrives mid-acceptance and applies it on commit', async () => {
      const source = await merchant(2);
      const input = await verification(source);
      const dispatch = await claim(input);
      const providerMessageId = randomUUID();
      const { release, inFlight } = gateTransition('consume');

      const accepting = acceptance(dispatch, providerMessageId);
      await inFlight;
      await expect(
        dispatches.resolveOrParkReceipt({
          providerMessageId,
          status: 'delivered',
          occurredAt: new Date(Date.now() + 1000).toISOString(),
        }),
      ).resolves.toEqual({ outcome: 'parked' });
      release();
      await expect(accepting).resolves.toMatchObject({ outcome: 'accepted' });

      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(row).toMatchObject({
        status: 'delivered',
        waMessageId: providerMessageId,
      });
      expect(row.deliveredAt).not.toBeNull();
      const [receipt] = await receiptsFor(providerMessageId);
      expect(receipt.appliedAt).not.toBeNull();
      await balance(source.orgId, 1, 0);
    });

    it('applies parked delivered and read receipts in order', async () => {
      const source = await merchant(1);
      const input = await verification(source);
      const dispatch = await claim(input);
      const providerMessageId = randomUUID();
      const later = (seconds: number) =>
        new Date(Date.now() + seconds * 1000).toISOString();
      // Arrival order is the reverse of the order they happened in.
      for (const [status, occurredAt] of [
        ['read', later(2)],
        ['delivered', later(1)],
      ] as const)
        expect(
          await dispatches.resolveOrParkReceipt({
            providerMessageId,
            status,
            occurredAt,
          }),
        ).toEqual({ outcome: 'parked' });

      await acceptance(dispatch, providerMessageId);

      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(row.status).toBe('read');
      expect(row.deliveredAt).not.toBeNull();
      expect(row.readAt).not.toBeNull();
      const [ledger] = await db
        .select()
        .from(verificationMessageDispatches)
        .where(eq(verificationMessageDispatches.id, dispatch.id));
      expect(ledger.deliveredAt).not.toBeNull();
      expect(ledger.readAt).not.toBeNull();
      expect(
        (await receiptsFor(providerMessageId)).every(
          (receipt) => receipt.appliedAt !== null,
        ),
      ).toBe(true);
    });

    it('holds a receipt behind an acceptance in flight, then resolves it to the dispatch', async () => {
      const source = await merchant(2);
      const input = await verification(source);
      const dispatch = await claim(input);
      const providerMessageId = randomUUID();
      await dispatches.resolveOrParkReceipt({
        providerMessageId,
        status: 'failed',
        occurredAt: new Date(Date.now() + 60000).toISOString(),
        failureInfo: { code: 131026, title: 'Message undeliverable' },
      });
      // The drain reverses the credit for the parked failure while holding the
      // wamid lock; a receipt arriving now must wait, then see the dispatch.
      const { release, inFlight } = gateTransition('reverse');
      const accepting = acceptance(dispatch, providerMessageId);
      await inFlight;
      let settled = false;
      const waiting = dispatches
        .resolveOrParkReceipt({
          providerMessageId,
          status: 'delivered',
          occurredAt: new Date().toISOString(),
        })
        .finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      release();
      await accepting;
      await expect(waiting).resolves.toMatchObject({
        outcome: 'dispatch',
        dispatch: { id: dispatch.id, verificationId: input.verificationId },
      });

      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      // 131026: the number cannot receive WhatsApp.
      expect(row.status).toBe('no_whatsapp');
      expect(row.noWhatsappAt).not.toBeNull();
      expect(row.deliveryErrorCode).toBe('131026');
      expect(row.metadata).toMatchObject({ providerErrorCode: '131026' });
      expect(row.metadata).not.toHaveProperty('reason');
      // Consumed on acceptance, reversed once by the parked failure.
      await balance(source.orgId, 2, 0);
      expect(await receiptsFor(providerMessageId)).toHaveLength(1);

      // A duplicate report moves no credit and no timestamp.
      await dispatches.recordProviderStatus(
        dispatch.id,
        'failed',
        new Date(Date.now() + 120000).toISOString(),
        { code: 131026, title: 'Message undeliverable' },
      );
      await balance(source.orgId, 2, 0);
      const [again] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(again.status).toBe('no_whatsapp');
      expect(again.noWhatsappAt).toBe(row.noWhatsappAt);
    });

    it('applies parked receipts to periodic-plan sends too', async () => {
      const source = await merchant(1, 'shopify');
      const input = await verification(source);
      const claimed = await harness.disabled.claim(input);
      if (claimed.outcome !== 'claimed')
        throw new Error('Expected periodic claim');
      const providerMessageId = randomUUID();
      await harness.disabled.resolveOrParkReceipt({
        providerMessageId,
        status: 'read',
        occurredAt: new Date(Date.now() + 1000).toISOString(),
      });

      await harness.disabled.markAccepted({
        dispatchId: claimed.dispatch.id,
        providerMessageId,
        sentAt: new Date().toISOString(),
      });

      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(row.status).toBe('read');
      expect(row.readAt).not.toBeNull();
      const [receipt] = await receiptsFor(providerMessageId);
      expect(receipt.appliedAt).not.toBeNull();
    });

    async function periodicUsage(orgId: string) {
      const [usage] = await db
        .select()
        .from(integrationMonthlyUsage)
        .where(eq(integrationMonthlyUsage.orgId, orgId));
      return usage.consumedCount;
    }

    async function parkUndeliverable(providerMessageId: string) {
      await harness.disabled.resolveOrParkReceipt({
        providerMessageId,
        status: 'failed',
        occurredAt: new Date(Date.now() + 1000).toISOString(),
        failureInfo: { code: 131026, title: 'Message undeliverable' },
      });
    }

    // 2026-10-29 03:10:04 UTC (40P01): a duplicate `claim` held the source FOR
    // UPDATE and waited on the dispatch, while the acceptance held the
    // dispatch and its drained failure receipt's second write re-checked the
    // source foreign key (KEY SHARE).
    it('accepts a periodic send with a parked failure while a duplicate claim races it', async () => {
      const source = await merchant(1, 'shopify');
      const input = await verification(source);
      const claimed = await harness.disabled.claim(input);
      if (claimed.outcome !== 'claimed')
        throw new Error('Expected periodic claim');
      expect(await periodicUsage(source.orgId)).toBe(1);
      const providerMessageId = randomUUID();
      await parkUndeliverable(providerMessageId);

      // The duplicate claim, statement for statement, on its own connection.
      const duplicate = await harness.client.reserve();
      try {
        await duplicate`BEGIN`;
        await duplicate`SELECT id FROM integrations WHERE id = ${source.integrationId} AND org_id = ${source.orgId} FOR UPDATE`;

        const accepting = harness.disabled.markAccepted({
          dispatchId: claimed.dispatch.id,
          providerMessageId,
          sentAt: new Date().toISOString(),
          verificationId: input.verificationId,
          kind: input.kind,
        });
        for (let waited = 0; ; waited += 20) {
          const [{ count }] = await harness.client<[{ count: number }]>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (count > 0) break;
          if (waited > 5000) throw new Error('Acceptance never blocked');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const duplicateClaim = (async () => {
          await duplicate`
            INSERT INTO verification_message_dispatches
              (org_id, integration_id, verification_id, dispatch_key, kind, state, template_name, language_code)
            VALUES (${source.orgId}, ${source.integrationId}, ${input.verificationId},
              ${claimed.dispatch.dispatchKey}, 'initial', 'ready', 'cod_verification', 'en')
            ON CONFLICT (dispatch_key) DO NOTHING`;
          await duplicate`SELECT id FROM verification_message_dispatches WHERE dispatch_key = ${claimed.dispatch.dispatchKey} FOR UPDATE`;
          await duplicate`COMMIT`;
        })();

        const [accepted, raced] = await Promise.allSettled([
          accepting,
          duplicateClaim,
        ]);
        expect(raced.status).toBe('fulfilled');
        expect(accepted).toMatchObject({
          status: 'fulfilled',
          value: { outcome: 'accepted' },
        });
      } finally {
        await duplicate`ROLLBACK`.catch(() => undefined);
        duplicate.release();
      }

      const [ledger] = await db
        .select()
        .from(verificationMessageDispatches)
        .where(eq(verificationMessageDispatches.id, claimed.dispatch.id));
      expect(ledger).toMatchObject({
        state: 'accepted',
        providerMessageId,
        usageReserved: false,
      });
      expect(ledger.failedAt).not.toBeNull();
      expect(await periodicUsage(source.orgId)).toBe(0);
      const [receipt] = await receiptsFor(providerMessageId);
      expect(receipt.appliedAt).not.toBeNull();
      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(row.status).toBe('no_whatsapp');
      // The retried send finds the acceptance and sends nothing.
      expect(await harness.disabled.claim(input)).toMatchObject({
        outcome: 'accepted',
      });
      expect(await periodicUsage(source.orgId)).toBe(0);
    });

    it('applies a parked failure when a send is salvaged without its ledger', async () => {
      const source = await merchant(1, 'shopify');
      const input = await verification(source);
      const claimed = await harness.disabled.claim(input);
      if (claimed.outcome !== 'claimed')
        throw new Error('Expected periodic claim');
      const providerMessageId = randomUUID();
      await parkUndeliverable(providerMessageId);

      // `VerificationSendService.salvageAcceptance`, in its order.
      await harness.disabled.projectAcceptanceWithoutLedger({
        verificationId: input.verificationId,
        kind: input.kind,
        providerMessageId,
        sentAt: new Date().toISOString(),
      });
      expect(
        await harness.disabled.markOutcomeUnknown(
          claimed.dispatch.id,
          'acceptance_persistence_failed',
          providerMessageId,
        ),
      ).toBe(1);

      const [ledger] = await db
        .select()
        .from(verificationMessageDispatches)
        .where(eq(verificationMessageDispatches.id, claimed.dispatch.id));
      expect(ledger).toMatchObject({
        state: 'outcome_unknown',
        providerMessageId,
        usageReserved: false,
      });
      expect(ledger.failedAt).not.toBeNull();
      expect(await periodicUsage(source.orgId)).toBe(0);
      const [receipt] = await receiptsFor(providerMessageId);
      expect(receipt.appliedAt).not.toBeNull();
      const [row] = await db
        .select()
        .from(verifications)
        .where(eq(verifications.id, input.verificationId));
      expect(row).toMatchObject({
        status: 'no_whatsapp',
        waMessageId: providerMessageId,
      });
      expect(await harness.disabled.claim(input)).toMatchObject({
        outcome: 'outcome_unknown',
      });
    });

    it('resolves a wamid recorded only on a pre-ledger verification', async () => {
      const source = await merchant(1);
      const input = await verification(source);
      const providerMessageId = randomUUID();
      await db
        .update(verifications)
        .set({ waMessageId: providerMessageId, status: 'sent' })
        .where(eq(verifications.id, input.verificationId));

      await expect(
        dispatches.resolveOrParkReceipt({
          providerMessageId,
          status: 'delivered',
          occurredAt: new Date().toISOString(),
        }),
      ).resolves.toEqual({ outcome: 'verification' });
      expect(await receiptsFor(providerMessageId)).toHaveLength(0);
    });
  });

  it('releases confirmed rejection without posting and advances the immutable generation', async () => {
    const source = await merchant(1);
    const input = await verification(source);
    const first = await claim(input);
    await dispatches.resolveNotAccepted(first.id, undefined, true);
    await dispatches.resolveNotAccepted(first.id, undefined, true);
    await balance(source.orgId, 1, 0);
    const next = await claim(input);
    expect(next).toMatchObject({
      generation: 2,
      dispatchKey: `${input.verificationId}:initial:2`,
    });
    expect(next.id).not.toBe(first.id);
    await balance(source.orgId, 1, 1);
    expect(
      await dispatches.markAccepted({
        dispatchId: first.id,
        providerMessageId: randomUUID(),
        sentAt: new Date().toISOString(),
      }),
    ).toMatchObject({ outcome: 'unacceptable_state' });
  });

  it('reverses delivery failure once, rejects stale receipts, and keeps prior acceptance facts', async () => {
    const source = await merchant(1);
    const input = await verification(source);
    const first = await claim(input);
    await acceptance(first);
    const failedAt = new Date(Date.now() + 1000).toISOString();
    await Promise.all([
      dispatches.recordProviderStatus(first.id, 'failed', failedAt),
      dispatches.recordProviderStatus(first.id, 'failed', failedAt),
    ]);
    await balance(source.orgId, 1, 0);
    const next = await claim(input);
    expect(next.generation).toBe(2);
    await acceptance(next);
    await dispatches.recordProviderStatus(first.id, 'failed', failedAt);
    await acceptance(first);
    await balance(source.orgId, 0, 0);
    const [old] = await db
      .select()
      .from(verificationMessageDispatches)
      .where(eq(verificationMessageDispatches.id, first.id));
    expect(old.acceptedAt).not.toBeNull();
    expect(old.state).toBe('accepted');
    const entries = await db
      .select()
      .from(creditLedgerEntries)
      .where(eq(creditLedgerEntries.orgId, source.orgId));
    expect(
      entries.filter((entry) => entry.type === 'failure_reversal'),
    ).toHaveLength(1);
  });

  it('does not reverse a stale failure predating acceptance or a delivered/read message', async () => {
    const source = await merchant(1);
    const first = await claim(await verification(source));
    await acceptance(first);
    await dispatches.recordProviderStatus(
      first.id,
      'failed',
      '2000-01-01T00:00:00Z',
    );
    await dispatches.recordProviderStatus(
      first.id,
      'read',
      new Date().toISOString(),
    );
    await dispatches.recordProviderStatus(
      first.id,
      'failed',
      new Date(Date.now() + 1000).toISOString(),
    );
    await balance(source.orgId, 0, 0);
  });

  it.each(['accepted', 'not_accepted'] as const)(
    'commits %s staff resolution and audit exactly once',
    async (resolution) => {
      const source = await merchant(1);
      const first = await claim(await verification(source));
      await dispatches.markFailedProviderOutcome(
        first.id,
        'provider_exception',
      );
      const staffAudit = {
        userId: randomUUID(),
        reason: 'Synthetic reviewed provider evidence',
      };
      const apply = () =>
        resolution === 'accepted'
          ? dispatches.markAccepted({
              dispatchId: first.id,
              providerMessageId: `wamid-${first.id}`,
              sentAt: new Date().toISOString(),
              staffAudit,
            })
          : dispatches.resolveNotAccepted(first.id, staffAudit);
      await Promise.all([apply(), apply()]);
      await balance(source.orgId, resolution === 'accepted' ? 0 : 1, 0);
      const audit = await db
        .select()
        .from(adminAccessAudit)
        .where(eq(adminAccessAudit.userId, staffAudit.userId));
      expect(audit).toHaveLength(1);
    },
  );

  it('finishes holds despite later debt, suspension and feature disablement', async () => {
    const source = await merchant(2);
    const first = await claim(await verification(source));
    const secondInput = await verification(source);
    const second = await claim(secondInput);
    await harness.adjust(source.orgId, -3);
    const input = await verification(source);
    expect(await dispatches.claim(input)).toMatchObject({
      outcome: 'blocked',
      reason: 'CREDIT_DEBT_OUTSTANDING',
    });
    await db
      .update(creditAccounts)
      .set({ status: 'suspended', version: sql`${creditAccounts.version} + 1` })
      .where(eq(creditAccounts.orgId, source.orgId));
    await harness.disabled.markAccepted({
      dispatchId: first.id,
      providerMessageId: randomUUID(),
      sentAt: new Date().toISOString(),
    });
    await harness.disabled.resolveNotAccepted(second.id, undefined, true);
    await balance(source.orgId, -2, 0);
    // Rolling the feature back returns a Standalone source to the periodic plan
    // rules it shipped with rather than blocking it behind a reconciliation
    // code. This source was provisioned for credits and holds no plan, so the
    // periodic rule refuses a fresh send as unbilled and takes no hold.
    expect(await harness.disabled.claim(input)).toMatchObject({
      outcome: 'blocked',
      reason: 'billing_not_active',
    });
    // A dispatch already bound to credits is never re-billed on the monthly
    // plan; it stays parked for reconciliation instead.
    expect(await harness.disabled.claim(secondInput)).toMatchObject({
      outcome: 'blocked',
      reason: 'PAYMENT_PENDING_RECONCILIATION',
    });
    await balance(source.orgId, -2, 0);
  });

  it('blocks cutover until legacy ambiguity is reviewed without retroactive charging', async () => {
    const source = await merchant(2);
    const legacyInput = await verification(source);
    const [legacy] = await db
      .insert(verificationMessageDispatches)
      .values({
        ...source,
        verificationId: legacyInput.verificationId,
        dispatchKey: `${legacyInput.verificationId}:initial:1`,
        kind: 'initial',
        state: 'outcome_unknown',
        accountingMode: 'periodic_plan',
      })
      .returning();
    const input = await verification(source);
    expect(await dispatches.claim(input)).toMatchObject({
      outcome: 'blocked',
      reason: 'PAYMENT_PENDING_RECONCILIATION',
    });
    await dispatches.resolveNotAccepted(legacy.id, {
      userId: randomUUID(),
      reason: 'Reviewed historical rejection',
    });
    await claim(input);
    await balance(source.orgId, 2, 1);
  });

  it('fails closed on a projection mismatch', async () => {
    const source = await merchant(2);
    await db
      .update(creditAccounts)
      .set({ postedBalance: 3, version: 2 })
      .where(eq(creditAccounts.orgId, source.orgId));
    await expect(
      dispatches.claim(await verification(source)),
    ).rejects.toMatchObject({
      response: { code: 'PAYMENT_PENDING_RECONCILIATION' },
    });
  });

  it.each(['ledger', 'reservation', 'projection'] as const)(
    'rolls back acceptance after an injected %s failure',
    async (boundary) => {
      const source = await merchant(1);
      const first = await claim(await verification(source));
      const method =
        boundary === 'ledger'
          ? 'insertLedgerEntry'
          : boundary === 'reservation'
            ? 'resolveReservation'
            : 'updateProjection';
      jest
        .spyOn(harness.credits, method)
        .mockRejectedValueOnce(new Error('Injected database write failure'));
      await expect(acceptance(first)).rejects.toThrow(
        'Injected database write failure',
      );
      await balance(source.orgId, 1, 1);
      const [row] = await db
        .select()
        .from(verificationMessageDispatches)
        .where(eq(verificationMessageDispatches.id, first.id));
      expect(row.state).toBe('sending');
      await acceptance(first);
      await balance(source.orgId, 0, 0);
    },
  );

  it('rolls back accounting and verification when the audit insert fails', async () => {
    const source = await merchant(1);
    const first = await claim(await verification(source));
    await dispatches.markFailedProviderOutcome(first.id, 'provider_exception');
    await harness.client.unsafe(
      "ALTER TABLE admin_access_audit ADD CONSTRAINT injected_audit_failure CHECK (action <> 'message-dispatch.resolve') NOT VALID",
    );
    try {
      await expect(
        dispatches.markAccepted({
          dispatchId: first.id,
          providerMessageId: randomUUID(),
          sentAt: new Date().toISOString(),
          staffAudit: { userId: randomUUID(), reason: 'Fault injection' },
        }),
      ).rejects.toBeDefined();
      await balance(source.orgId, 1, 1);
    } finally {
      await harness.client.unsafe(
        'ALTER TABLE admin_access_audit DROP CONSTRAINT injected_audit_failure',
      );
    }
  });

  it('keeps Shopify periodic accounting independent of credit tables and flags', async () => {
    const source = await merchant(1, 'shopify');
    const input = await verification(source);
    jest
      .spyOn(harness.credits, 'lockAccount')
      .mockRejectedValue(new Error('Shopify must never access credits'));
    const first = await harness.disabled.claim(input);
    if (first.outcome !== 'claimed') throw new Error('Expected periodic claim');
    expect(first.dispatch.accountingMode).toBe('periodic_plan');
    await harness.disabled.markFailedProviderOutcome(
      first.dispatch.id,
      'provider_exception',
    );
    const [usage] = await db
      .select()
      .from(integrationMonthlyUsage)
      .where(eq(integrationMonthlyUsage.orgId, source.orgId));
    expect(usage.consumedCount).toBe(0);
    await harness.disabled.markAccepted({
      dispatchId: first.dispatch.id,
      providerMessageId: randomUUID(),
      sentAt: new Date().toISOString(),
    });
    const [restored] = await db
      .select()
      .from(integrationMonthlyUsage)
      .where(eq(integrationMonthlyUsage.orgId, source.orgId));
    expect(restored.consumedCount).toBe(1);
  });
});
