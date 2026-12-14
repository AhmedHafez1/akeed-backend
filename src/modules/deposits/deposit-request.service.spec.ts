import { DEFAULT_DEPOSIT_SETTINGS } from '../../shared/deposits/deposit.types';
import { DepositRequestService } from './deposit-request.service';

const JOB = {
  verificationId: 'ver-1',
  orgId: 'org-1',
  confirmationCycle: 2,
  repliedAt: '2026-12-03T10:00:00.000Z',
};

const pendingDeposit = {
  id: 'dep-1',
  orgId: 'org-1',
  integrationId: 'int-1',
  state: 'pending',
  amountMinor: 5000,
  currency: 'EGP',
  overdueHours: 12,
};

function setup(
  overrides: {
    deposit?: unknown;
    settings?: Partial<typeof DEFAULT_DEPOSIT_SETTINGS>;
    outcome?: unknown;
    claimed?: unknown;
  } = {},
) {
  const deposits = {
    findForCycle: jest
      .fn()
      .mockResolvedValue(
        'deposit' in overrides ? overrides.deposit : pendingDeposit,
      ),
    markRequested: jest.fn().mockResolvedValue(true),
    markRequestFailed: jest.fn().mockResolvedValue(true),
  };
  const settings = {
    find: jest.fn().mockResolvedValue({
      ...DEFAULT_DEPOSIT_SETTINGS,
      enabled: true,
      amountType: 'fixed',
      amountValue: 5000,
      accountHolderName: 'Ahmed',
      instapayUrl: 'https://ipn.eg/S/x',
      walletNumber: null,
      note: null,
      ...overrides.settings,
    }),
  };
  const serviceMessages = {
    findClaimed: jest.fn().mockResolvedValue(
      'claimed' in overrides
        ? overrides.claimed
        : {
            state: 'sent',
            dispatchId: 'dis-1',
            sentAt: '2026-12-03T10:00:05.000Z',
            createdAt: '2026-12-03T10:00:01.000Z',
            skipReason: null,
          },
    ),
  };
  const followUps = {
    handle: jest
      .fn()
      .mockResolvedValue(
        overrides.outcome ?? { outcome: 'sent', providerMessageId: 'wamid.1' },
      ),
  };
  const service = new DepositRequestService(
    deposits as never,
    settings as never,
    serviceMessages as never,
    followUps as never,
  );
  return { service, deposits, followUps };
}

describe('DepositRequestService.send', () => {
  it('sends the request with the frozen amount and records it', async () => {
    const { service, deposits, followUps } = setup();
    await service.send({
      ...JOB,
      receivingSender: { connectionId: 'c' } as never,
    });
    expect(followUps.handle).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'deposit_request',
        confirmationCycle: 2,
        receivingSender: { connectionId: 'c' },
        deposit: {
          amountMinor: 5000,
          currency: 'EGP',
          holder: 'Ahmed',
          wallet: null,
          note: null,
          overdueHours: null,
          instapayUrl: 'https://ipn.eg/S/x',
        },
      }),
    );
    expect(deposits.markRequested).toHaveBeenCalledWith({
      orgId: 'org-1',
      depositId: 'dep-1',
      dispatchId: 'dis-1',
      requestedAt: '2026-12-03T10:00:05.000Z',
    });
  });

  it.each([true, false])(
    'keeps a queued deadline when automatic cancellation is on and new requests enabled is %s',
    async (enabled) => {
      const { service, followUps } = setup({
        deposit: { ...pendingDeposit, autoCancelRevision: 1 },
        settings: { enabled, autoCancelUnpaid: true },
      });
      await service.send(JOB);
      const [request] = followUps.handle.mock.calls[0] as [
        { deposit: { overdueHours: number | null } },
      ];
      expect(request.deposit.overdueHours).toBe(12);
    },
  );

  it('sends nothing once the record moved on', async () => {
    const { service, followUps } = setup({
      deposit: { ...pendingDeposit, state: 'requested' },
    });
    await service.send(JOB);
    expect(followUps.handle).not.toHaveBeenCalled();
  });

  it('records text_unavailable when the payment details were cleared', async () => {
    const { service, deposits, followUps } = setup({
      settings: { instapayUrl: null, walletNumber: null },
    });
    await service.send(JOB);
    expect(followUps.handle).not.toHaveBeenCalled();
    expect(deposits.markRequestFailed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'text_unavailable' }),
    );
  });

  it.each([
    ['billing_unavailable', 'no_allowance'],
    ['outside_window', 'window_closed'],
    ['window_closed', 'window_closed'],
    ['text_unavailable', 'text_unavailable'],
    ['provider_rejected', 'send_failed'],
    ['provider_error', 'send_failed'],
  ])('maps %s to %s', async (reason, failure) => {
    const { service, deposits } = setup({
      outcome: { outcome: 'failed', reason },
      claimed: { state: 'failed', dispatchId: 'dis-1', skipReason: reason },
    });
    await service.send(JOB);
    expect(deposits.markRequestFailed).toHaveBeenCalledWith({
      orgId: 'org-1',
      depositId: 'dep-1',
      reason: failure,
      dispatchId: 'dis-1',
    });
  });

  it('marks send_failed when sending is switched off', async () => {
    const { service, deposits } = setup({
      outcome: { outcome: 'ineligible', reason: 'switch_off' },
    });
    await service.send(JOB);
    expect(deposits.markRequestFailed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'send_failed' }),
    );
  });

  it('copies an earlier run that sent the request', async () => {
    const { service, deposits } = setup({
      outcome: { outcome: 'ineligible', reason: 'already_handled' },
    });
    await service.send(JOB);
    expect(deposits.markRequested).toHaveBeenCalledWith(
      expect.objectContaining({ dispatchId: 'dis-1' }),
    );
  });

  it('leaves a fresh claim alone and fails a stale unanswered one', async () => {
    const fresh = setup({
      outcome: { outcome: 'ineligible', reason: 'already_handled' },
      claimed: {
        state: 'claimed',
        dispatchId: null,
        sentAt: null,
        createdAt: new Date().toISOString(),
      },
    });
    await fresh.service.send(JOB);
    expect(fresh.deposits.markRequestFailed).not.toHaveBeenCalled();
    expect(fresh.deposits.markRequested).not.toHaveBeenCalled();

    const stale = setup({
      outcome: { outcome: 'ineligible', reason: 'already_handled' },
      claimed: {
        state: 'claimed',
        dispatchId: 'dis-1',
        sentAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await stale.service.send(JOB);
    expect(stale.deposits.markRequestFailed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'send_failed', dispatchId: 'dis-1' }),
    );
  });
});
