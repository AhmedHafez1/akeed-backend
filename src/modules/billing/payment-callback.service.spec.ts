import { Logger } from '@nestjs/common';
import { standaloneCreditBillingConfigService } from '../../../test/contracts/standalone-credit-billing-config';
import {
  CreditAccountingRepository,
  CreditInvariantError,
} from '../../infrastructure/database/repositories/credit-accounting.repository';
import type {
  DisputeStatus,
  NormalizedProviderEvent,
  PurchaseStatus,
} from '../../shared/ports/payments.port';
import { parseStandaloneCreditBillingConfig } from '../../shared/config/standalone-credit-billing.config';
import {
  PaymentCallbackService,
  paymentEventMismatch,
} from './payment-callback.service';

interface PurchaseRow {
  id: string;
  orgId: string;
  reference: string;
  provider: string;
  mode: string;
  status: PurchaseStatus;
  disputeStatus: DisputeStatus;
  quantity: number;
  bonusQuantity: number;
  unitPriceMinor: number;
  totalMinor: number;
  currency: string;
  refundedMinor: number;
  providerIntentionId: string | null;
  providerOrderId: string | null;
  providerTransactionId: string | null;
}

const environment = {
  STANDALONE_CREDIT_BILLING_ENABLED: 'true',
  PAYMOB_MODE: 'test',
  PAYMOB_BASE_URL: 'http://localhost:9000',
  PAYMOB_CALLBACK_URL: 'http://localhost:9000/api/webhooks/payments/paymob',
  PAYMOB_RETURN_URL: 'http://localhost:9000',
  PAYMOB_SECRET_KEY: 'sandbox-secret',
  PAYMOB_API_KEY: 'sandbox-api-key',
  PAYMOB_PUBLIC_KEY: 'sandbox-public',
  PAYMOB_HMAC_SECRET: 'sandbox-hmac',
  PAYMOB_CARD_INTEGRATION_ID: 'card1',
  PAYMOB_WALLET_INTEGRATION_ID: 'wallet1',
  PAYMOB_CHECKOUT_EXPIRATION_SECONDS: '900',
};
const config = standaloneCreditBillingConfigService(environment);

const purchase: PurchaseRow = {
  id: 'purchase-1',
  orgId: 'org-1',
  reference: 'akd_1111111111111111111111111111aaaa',
  provider: 'paymob',
  mode: 'test',
  status: 'pending',
  disputeStatus: 'none',
  quantity: 100,
  bonusQuantity: 0,
  unitPriceMinor: 200,
  totalMinor: 20000,
  currency: 'EGP',
  refundedMinor: 0,
  providerIntentionId: null,
  providerOrderId: null,
  providerTransactionId: null,
};

function event(
  overrides: Partial<NormalizedProviderEvent> = {},
): NormalizedProviderEvent {
  return {
    provider: 'paymob',
    source: 'callback',
    reference: purchase.reference,
    signal: 'success',
    payment: {
      reference: purchase.reference,
      providerOrderId: 'ord_1',
      providerTransactionId: 'txn_1',
    },
    amountMinor: 20000,
    currency: 'EGP',
    integrationId: 'card1',
    mode: 'test',
    fingerprint: 'a'.repeat(64),
    payloadHash: 'b'.repeat(64),
    ...overrides,
  };
}

type UpdateCall = [unknown, string, string, string, Record<string, unknown>];

function setup(
  overrides: {
    purchase?: Partial<PurchaseRow> | null;
    recordEvent?: jest.Mock;
    reversals?: Record<string, number>;
  } = {},
) {
  const account = {
    orgId: 'org-1',
    status: 'active' as const,
    postedBalance: 30,
    heldCredits: 0,
    version: 2,
  };
  const credits = {
    lockAccount: jest.fn().mockResolvedValue(account),
    insertLedgerEntry: jest.fn().mockResolvedValue({ id: 'ledger-1' }),
    updateProjection: jest.fn().mockResolvedValue(account),
    checkInvariant: jest.fn().mockResolvedValue({ consistent: true }),
    readPurchaseReversals: jest.fn().mockResolvedValue(
      overrides.reversals ?? {
        refundReversedCredits: 0,
        chargebackReversedCredits: 0,
        chargebackReinstatedCredits: 0,
      },
    ),
    findPurchaseLedgerEntry: jest
      .fn()
      .mockResolvedValue({ id: 'ledger-purchase', quantity: 100 }),
  };
  // The real posting sequence, over the mocked primitives above, so these
  // specs keep asserting the entry and the projection the service produces.
  const repository = Object.assign(
    Object.create(CreditAccountingRepository.prototype) as object,
    credits,
  );
  const locked =
    overrides.purchase === null
      ? undefined
      : { ...purchase, ...overrides.purchase };
  const purchases = {
    lockByReference: jest.fn().mockResolvedValue(locked),
    lockForOrganization: jest.fn().mockResolvedValue(locked),
    recordEvent:
      overrides.recordEvent ?? jest.fn().mockResolvedValue({ id: 'event-1' }),
    updatePurchase: jest.fn().mockResolvedValue(purchase),
  };
  const commits: string[] = [];
  const db = {
    transaction: async (work: (tx: unknown) => unknown) => {
      const result = await work({});
      commits.push('commit');
      return result;
    },
  };
  const capacityRecovery = {
    request: jest.fn(() => {
      commits.push('recovery');
      return Promise.resolve();
    }),
  };
  const service = new PaymentCallbackService(
    db as never,
    config,
    repository as never,
    purchases as never,
    capacityRecovery as never,
  );
  return { service, credits, purchases, capacityRecovery, commits };
}

describe('PaymentCallbackService.ingest', () => {
  it('grants the purchased credits exactly once on a verified success', async () => {
    const { service, credits } = setup();
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'granted',
      resultCode: 'granted',
    });
    expect(credits.insertLedgerEntry).toHaveBeenCalledTimes(1);
    const [, entry] = credits.insertLedgerEntry.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(entry).toMatchObject({
      type: 'purchase',
      quantity: 100,
      purchaseId: 'purchase-1',
      idempotencyKey: `purchase:${purchase.reference}:v1`,
      postedBalanceBefore: 30,
      postedBalanceAfter: 130,
    });
  });

  it('grants the bonus in the same purchase entry as the paid credits', async () => {
    const { service, credits } = setup({ purchase: { bonusQuantity: 8 } });
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'granted',
    });
    expect(credits.insertLedgerEntry).toHaveBeenCalledTimes(1);
    const [, entry] = credits.insertLedgerEntry.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(entry).toMatchObject({
      type: 'purchase',
      quantity: 108,
      purchaseId: 'purchase-1',
      postedBalanceBefore: 30,
      postedBalanceAfter: 138,
    });
  });

  it('treats a redelivered event as a no-op without granting again', async () => {
    // The unique (provider, fingerprint) index absorbs the insert.
    const { service, credits, purchases } = setup({
      recordEvent: jest.fn().mockResolvedValue(undefined),
    });
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'duplicate',
      resultCode: 'duplicate_event',
    });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
    expect(purchases.updatePurchase).not.toHaveBeenCalled();
  });

  it('quarantines an event whose reference matches nothing, and grants nothing', async () => {
    const { service, credits, purchases } = setup({ purchase: null });
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'quarantined',
      resultCode: 'unmatched_reference',
    });
    const [, row] = purchases.recordEvent.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    // Null on both, which `payment_event_tenant_check` allows: the event
    // genuinely belongs to no tenant.
    expect(row).toMatchObject({
      orgId: null,
      purchaseId: null,
      verified: true,
    });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
  });

  it.each([
    ['amount', { amountMinor: 19999 }, 'amount_mismatch'],
    ['currency', { currency: 'USD' }, 'currency_mismatch'],
    ['integration', { integrationId: 'someone-else' }, 'integration_mismatch'],
    ['mode', { mode: 'live' as const }, 'mode_mismatch'],
    ['provider', { provider: 'other' }, 'ownership_mismatch'],
  ])(
    'quarantines a %s mismatch and grants nothing',
    async (_l, patch, code) => {
      const { service, credits, purchases } = setup();
      await expect(service.ingest(event(patch))).resolves.toMatchObject({
        outcome: 'quarantined',
        resultCode: 'trusted_data_mismatch',
        errorCode: code,
      });
      expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
      const [, , , , changes] = purchases.updatePurchase.mock.calls[0] as [
        unknown,
        string,
        string,
        string,
        Record<string, unknown>,
      ];
      expect(changes).toMatchObject({
        reconciliationRequired: true,
        reconciliationCode: 'callback_mismatch',
      });
    },
  );

  it('accepts only the card integration in a card-only sandbox', () => {
    const cardOnly = parseStandaloneCreditBillingConfig({
      ...environment,
      PAYMOB_WALLET_INTEGRATION_ID: '',
    });
    const row = purchase as never;
    expect(paymentEventMismatch(event(), row, cardOnly)).toBeNull();
    // Checkout never offered a wallet, so a wallet callback is not ours.
    expect(
      paymentEventMismatch(event({ integrationId: 'wallet1' }), row, cardOnly),
    ).toBe('integration_mismatch');
    expect(
      paymentEventMismatch(event({ integrationId: '' }), row, cardOnly),
    ).toBe('integration_mismatch');
  });

  it('quarantines an event naming a provider transaction the purchase is not bound to', async () => {
    const { service } = setup({ purchase: { providerTransactionId: 'txn_9' } });
    await expect(service.ingest(event())).resolves.toMatchObject({
      errorCode: 'ownership_mismatch',
    });
  });

  it.each([
    ['decline', { signal: 'decline' as const }],
    ['pending', { signal: 'pending' as const }],
    [
      'refund',
      {
        signal: 'refund' as const,
        refundedMinorTotal: 20000,
        sourceReference: 'txn_refund',
      },
    ],
    [
      'chargeback',
      { signal: 'chargeback_open' as const, sourceReference: 'dispute-1' },
    ],
  ])(
    'accepts a %s carrying its own provider transaction id',
    async (_label, patch) => {
      const { service } = setup({
        purchase: {
          status: 'successful',
          providerOrderId: 'ord_1',
          providerTransactionId: 'txn_paid',
        },
      });
      const result = await service.ingest(
        event({
          ...patch,
          payment: {
            reference: purchase.reference,
            providerOrderId: 'ord_1',
            providerTransactionId: 'txn_other',
          },
        }),
      );
      expect(result).not.toMatchObject({ outcome: 'quarantined' });
    },
  );

  it('still quarantines an attempt naming a different order', async () => {
    const { service } = setup({
      purchase: { providerOrderId: 'ord_1', providerTransactionId: 'txn_paid' },
    });
    await expect(
      service.ingest(
        event({
          signal: 'decline',
          payment: {
            reference: purchase.reference,
            providerOrderId: 'ord_9',
            providerTransactionId: 'txn_other',
          },
        }),
      ),
    ).resolves.toMatchObject({ errorCode: 'ownership_mismatch' });
  });

  it('binds the transaction id only from a success, so a retry after a decline can grant', async () => {
    const { service, purchases } = setup();
    await service.ingest(event({ signal: 'decline' }));
    const declineBind = (
      purchases.updatePurchase.mock.calls as UpdateCall[]
    ).find((call) => 'providerOrderId' in call[4]);
    expect(declineBind?.[4]).toEqual({ providerOrderId: 'ord_1' });
  });

  it('binds provider identifiers the purchase does not have yet', async () => {
    const { service, purchases } = setup();
    await service.ingest(event());
    const [, , , , changes] = purchases.updatePurchase.mock.calls[0] as [
      unknown,
      string,
      string,
      string,
      Record<string, unknown>,
    ];
    expect(changes).toMatchObject({
      providerOrderId: 'ord_1',
      providerTransactionId: 'txn_1',
    });
  });

  it('does not rebind an identifier that is already set', async () => {
    const { service, purchases } = setup({
      purchase: { providerOrderId: 'ord_1', providerTransactionId: 'txn_1' },
    });
    await service.ingest(event());
    const bindCalls = (
      purchases.updatePurchase.mock.calls as UpdateCall[]
    ).filter((call) =>
      Object.keys(call[4]).some((key) => key.startsWith('provider')),
    );
    expect(bindCalls).toHaveLength(0);
  });

  it('applies a decline without touching the ledger', async () => {
    const { service, credits } = setup();
    await expect(
      service.ingest(event({ signal: 'decline' })),
    ).resolves.toMatchObject({ outcome: 'transitioned' });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
  });

  it('records a late decline after a success as no change', async () => {
    const { service, credits, purchases } = setup({
      purchase: { status: 'successful' },
    });
    await expect(
      service.ingest(event({ signal: 'decline' })),
    ).resolves.toMatchObject({ outcome: 'no_change', resultCode: 'no_change' });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
    const statusChanges = (
      purchases.updatePurchase.mock.calls as UpdateCall[]
    ).filter((call) => call[4].status !== undefined);
    expect(statusChanges).toHaveLength(0);
  });

  it('reverses a full refund against the purchase ledger entry', async () => {
    const { service, credits } = setup({ purchase: { status: 'successful' } });
    await service.ingest(
      event({
        signal: 'refund',
        refundedMinorTotal: 20000,
        sourceReference: 'refund-1',
      }),
    );
    const [, entry] = credits.insertLedgerEntry.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(entry).toMatchObject({
      type: 'refund_reversal',
      quantity: -100,
      sourceLedgerEntryId: 'ledger-purchase',
      sourceReference: 'refund-1',
      postedBalanceAfter: -70,
    });
  });

  it('reinstates exactly the quantity the chargeback reversal took', async () => {
    // Not the policy's arithmetic: the database requires the reinstatement to
    // be exactly opposite the reversal row carrying the same reference.
    const { service, credits } = setup({
      purchase: { status: 'successful', disputeStatus: 'lost' },
      reversals: {
        refundReversedCredits: 0,
        chargebackReversedCredits: 100,
        chargebackReinstatedCredits: 0,
      },
    });
    credits.findPurchaseLedgerEntry.mockResolvedValue({
      id: 'ledger-chargeback',
      quantity: -90,
    });
    await service.ingest(
      event({ signal: 'chargeback_won', sourceReference: 'dispute-1' }),
    );
    expect(credits.findPurchaseLedgerEntry).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'purchase-1',
      'chargeback_reversal',
      'dispute-1',
    );
    const [, entry] = credits.insertLedgerEntry.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(entry).toMatchObject({
      type: 'chargeback_reinstatement',
      quantity: 90,
      sourceLedgerEntryId: 'ledger-chargeback',
    });
  });

  it('refuses to reverse when there is no source entry to point at', async () => {
    const { service, credits } = setup({ purchase: { status: 'successful' } });
    credits.findPurchaseLedgerEntry.mockResolvedValue(undefined);
    await expect(
      service.ingest(
        event({
          signal: 'refund',
          refundedMinorTotal: 20000,
          sourceReference: 'refund-1',
        }),
      ),
    ).rejects.toThrow(/no purchase entry to point at/);
  });

  it('rethrows a transient database failure so the provider retries', async () => {
    const { service, credits } = setup();
    credits.updateProjection.mockRejectedValue(new Error('connection lost'));
    await expect(service.ingest(event())).rejects.toThrow('connection lost');
  });

  it('freezes rather than loops when the projection no longer matches the ledger', async () => {
    // Retrying forever against a broken account only buries the alert.
    const { service, credits } = setup();
    credits.lockAccount.mockRejectedValue(
      new CreditInvariantError({
        orgId: 'org-1',
        postedBalance: 30,
        heldCredits: 0,
        ledgerBalance: '20',
        reservationHolds: '0',
        consistent: false,
      }),
    );
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'frozen',
      resultCode: 'credit_invariant_frozen',
    });
  });

  it('refuses to leave a projection that stopped matching the ledger', async () => {
    const { service, credits } = setup();
    credits.checkInvariant.mockResolvedValue({ consistent: false });
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'frozen',
    });
  });

  it('promotes a delayed success and grants once', async () => {
    const { service, credits } = setup({ purchase: { status: 'expired' } });
    await expect(service.ingest(event())).resolves.toMatchObject({
      outcome: 'granted',
    });
    expect(credits.insertLedgerEntry).toHaveBeenCalledTimes(1);
  });

  it('never expires a purchase from a callback, only from an inquiry', async () => {
    const { service, purchases } = setup();
    await expect(
      service.ingest(event({ signal: 'expiry_confirmed' })),
    ).resolves.toMatchObject({ outcome: 'no_change' });
    const statusChanges = (
      purchases.updatePurchase.mock.calls as UpdateCall[]
    ).filter((call) => call[4].status !== undefined);
    expect(statusChanges).toHaveLength(0);
  });

  it('expires a stale purchase when an inquiry confirms it', async () => {
    const { service, purchases } = setup();
    await expect(
      service.ingest(
        event({
          provider: 'akeed',
          signal: 'expiry_confirmed',
          source: 'inquiry',
          payment: { reference: purchase.reference },
          amountMinor: 0,
          integrationId: 'akeed_inquiry',
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'transitioned' });
    const [, , , , changes] = purchases.updatePurchase.mock.calls.at(-1) as [
      unknown,
      string,
      string,
      string,
      Record<string, unknown>,
    ];
    expect(changes).toMatchObject({ status: 'expired' });
  });

  it('quarantines a malformed internal expiry confirmation', async () => {
    const { service } = setup();
    await expect(
      service.ingest(
        event({
          provider: 'akeed',
          signal: 'expiry_confirmed',
          source: 'inquiry',
          payment: {
            reference: purchase.reference,
            providerTransactionId: 'unexpected-provider-id',
          },
          amountMinor: 0,
          integrationId: 'akeed_inquiry',
        }),
      ),
    ).resolves.toMatchObject({
      outcome: 'quarantined',
      errorCode: 'ownership_mismatch',
    });
  });
});

describe('PaymentCallbackService alerts', () => {
  afterEach(() => jest.restoreAllMocks());

  function alerts(warn: jest.SpyInstance) {
    return warn.mock.calls
      .map(([line]) => JSON.parse(line as string) as Record<string, unknown>)
      .filter((line) => line.action === 'standalone-billing-alert');
  }

  it.each([
    [
      'a quarantined trusted-field mismatch',
      () => setup({ purchase: null }),
      'trusted_data_mismatch',
      'critical',
    ],
    [
      'a redelivered event',
      () => setup({ recordEvent: jest.fn().mockResolvedValue(undefined) }),
      'duplicate_grant_attempt',
      'attention',
    ],
  ] as const)(
    'raises one alert for %s',
    async (_label, arrange, alertCode, severity) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      jest.spyOn(Logger.prototype, 'log').mockImplementation();
      await arrange().service.ingest(event());
      expect(alerts(warn)).toEqual([
        expect.objectContaining({
          alertCode,
          severity,
          reference: purchase.reference,
        }),
      ]);
    },
  );

  it('raises a callback-failure alert and still rethrows for a provider retry', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service, credits } = setup();
    credits.updateProjection.mockRejectedValue(
      new Error('connection to postgres://user:secret@db lost'),
    );
    await expect(service.ingest(event())).rejects.toThrow('connection');
    const [alert] = alerts(warn);
    expect(alert).toMatchObject({
      alertCode: 'callback_failure',
      severity: 'critical',
      errorName: 'Error',
    });
    expect(JSON.stringify(alert)).not.toContain('secret');
  });

  it('raises a projection-mismatch alert when the account freezes', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service, credits } = setup();
    credits.checkInvariant.mockResolvedValue({ consistent: false });
    await service.ingest(event());
    expect(alerts(warn)).toEqual([
      expect.objectContaining({
        alertCode: 'projection_mismatch',
        severity: 'critical',
      }),
    ]);
  });

  it('stays quiet on an ordinary grant', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    await setup().service.ingest(event());
    expect(alerts(warn)).toEqual([]);
  });
});

describe('PaymentCallbackService.recordStaffEvidence', () => {
  const staff = {
    orgId: 'org-1',
    reference: purchase.reference,
    currency: 'EGP',
    actorId: '00000000-0000-4000-8000-000000000001',
  };

  it('locks the purchase by organization and reference, never by reference alone', async () => {
    const { service, purchases } = setup({ purchase: null });
    const audit = jest.fn();
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          orgId: 'org-2',
          action: 'refund',
          providerReference: 'rf-1',
          amountMinor: 20000,
        },
        audit,
      ),
    ).resolves.toMatchObject({ outcome: 'not_found' });
    expect(purchases.lockForOrganization).toHaveBeenCalledWith(
      {},
      'org-2',
      purchase.reference,
    );
    expect(purchases.lockByReference).not.toHaveBeenCalled();
    expect(purchases.recordEvent).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('reverses an exact full refund once, attributed to the staff member', async () => {
    const { service, credits, purchases } = setup({
      purchase: { status: 'successful' },
    });
    const audit = jest.fn();
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'refund',
          providerReference: 'rf-1',
          amountMinor: 20000,
        },
        audit,
      ),
    ).resolves.toMatchObject({
      outcome: 'reversed',
      reversal: { type: 'refund_reversal', quantity: -100 },
      purchase: { status: 'refunded', refundedMinor: 20000 },
    });
    const [, entry] = credits.insertLedgerEntry.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(entry).toMatchObject({
      type: 'refund_reversal',
      quantity: -100,
      actorId: staff.actorId,
      sourceReference: 'rf-1',
      idempotencyKey: `refund_reversal:${purchase.reference}:rf-1`,
      postedBalanceBefore: 30,
      postedBalanceAfter: -70,
    });
    const [, eventRow] = purchases.recordEvent.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(eventRow).toMatchObject({
      provider: 'akeed_staff',
      verified: false,
      resultCode: 'transitioned',
    });
    expect(eventRow.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('treats re-submitted evidence as a no-op', async () => {
    const { service, credits, purchases } = setup({
      purchase: { status: 'successful' },
      recordEvent: jest.fn().mockResolvedValue(undefined),
    });
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'refund',
          providerReference: 'rf-1',
          amountMinor: 20000,
        },
        jest.fn(),
      ),
    ).resolves.toMatchObject({ outcome: 'duplicate' });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
    expect(purchases.updatePurchase).not.toHaveBeenCalled();
  });

  it.each([
    ['currency_mismatch', { currency: 'USD', amountMinor: 20000 }],
    ['amount_mismatch', { amountMinor: 20001 }],
  ])(
    'quarantines evidence with %s and reverses nothing',
    async (errorCode, override) => {
      const { service, credits, purchases } = setup({
        purchase: { status: 'successful' },
      });
      await expect(
        service.recordStaffEvidence(
          {
            ...staff,
            action: 'refund',
            providerReference: 'rf-1',
            ...override,
          },
          jest.fn(),
        ),
      ).resolves.toMatchObject({
        outcome: 'quarantined',
        errorCode,
        reconciliationCode: 'staff_evidence_mismatch',
      });
      expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
      const [, , , , changes] = purchases.updatePurchase.mock
        .calls[0] as UpdateCall;
      expect(changes).toEqual({
        reconciliationRequired: true,
        reconciliationCode: 'staff_evidence_mismatch',
      });
    },
  );

  it('quarantines a partial dispute rather than approximating it', async () => {
    const { service, credits } = setup({ purchase: { status: 'successful' } });
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'chargeback_open',
          providerReference: 'cb-1',
          amountMinor: 10000,
        },
        jest.fn(),
      ),
    ).resolves.toMatchObject({
      outcome: 'quarantined',
      errorCode: 'dispute_amount_mismatch',
    });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
  });

  it('leaves a non-whole partial refund quarantined without reversing credits', async () => {
    const { service, credits } = setup({ purchase: { status: 'successful' } });
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'refund',
          providerReference: 'rf-2',
          amountMinor: 250,
        },
        jest.fn(),
      ),
    ).resolves.toMatchObject({
      outcome: 'quarantined',
      reconciliationCode: 'partial_refund_not_whole_credit',
      errorCode: 'partial_refund_not_whole_credit',
      reversal: null,
    });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
  });

  it('quarantines a refund with no provider identifier', async () => {
    const { service, credits } = setup({ purchase: { status: 'successful' } });
    await expect(
      service.recordStaffEvidence(
        { ...staff, action: 'refund', amountMinor: 20000 },
        jest.fn(),
      ),
    ).resolves.toMatchObject({
      outcome: 'quarantined',
      reconciliationCode: 'refund_reference_missing',
    });
    expect(credits.insertLedgerEntry).not.toHaveBeenCalled();
  });

  it('reinstates what a lost dispute took when it is won', async () => {
    const { service, credits } = setup({
      purchase: { status: 'successful', disputeStatus: 'lost' },
      reversals: {
        refundReversedCredits: 0,
        chargebackReversedCredits: 100,
        chargebackReinstatedCredits: 0,
      },
    });
    credits.findPurchaseLedgerEntry.mockResolvedValue({
      id: 'ledger-chargeback',
      quantity: -100,
    });
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'chargeback_won',
          providerReference: 'cb-1',
          amountMinor: 20000,
        },
        jest.fn(),
      ),
    ).resolves.toMatchObject({
      outcome: 'reversed',
      reversal: { type: 'chargeback_reinstatement', quantity: 100 },
      purchase: { disputeStatus: 'won' },
    });
  });

  it('rolls the audit back with the ledger when the audit write fails', async () => {
    const { service } = setup({ purchase: { status: 'successful' } });
    await expect(
      service.recordStaffEvidence(
        {
          ...staff,
          action: 'refund',
          providerReference: 'rf-1',
          amountMinor: 20000,
        },
        jest.fn().mockRejectedValue(new Error('audit down')),
      ),
    ).rejects.toThrow('audit down');
  });
});

describe('PaymentCallbackService capacity recovery', () => {
  it('resumes blocked orders only after a grant has committed', async () => {
    const { service, capacityRecovery, commits } = setup();

    await service.ingest(event());

    expect(capacityRecovery.request).toHaveBeenCalledWith(
      'org-1',
      'credit_purchase',
    );
    expect(commits).toEqual(['commit', 'recovery']);
  });

  it('resumes nothing on a redelivered event', async () => {
    const { service, capacityRecovery } = setup({
      recordEvent: jest.fn().mockResolvedValue(undefined),
    });

    await service.ingest(event());

    expect(capacityRecovery.request).not.toHaveBeenCalled();
  });

  it('resumes nothing when no credits were granted', async () => {
    const { service, capacityRecovery } = setup({ purchase: null });

    await service.ingest(event());

    expect(capacityRecovery.request).not.toHaveBeenCalled();
  });
});
