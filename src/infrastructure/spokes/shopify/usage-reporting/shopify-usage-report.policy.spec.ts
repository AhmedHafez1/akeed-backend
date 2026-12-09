import { overageReportDueAt } from '../../../database/repositories/periodic-plan-accounting';
import {
  decideReportStep,
  reportRetryDelayMs,
  type ClaimedReport,
} from './shopify-usage-report.policy';

const store = {
  shopGid: 'gid://shopify/Shop/1',
  cycleStartAt: '2026-12-01T00:00:00.000Z',
  cycleEndAt: '2026-12-31T00:00:00.000Z',
};
const now = new Date('2026-12-10T12:00:00.000Z');
const pending: ClaimedReport = {
  reportStatus: 'pending',
  reportKey: 'akeed-ovg-1',
  reversalKey: 'akeed-ovr-1',
  settledAt: '2026-12-10T11:00:00.000Z',
  reportedAt: null,
  reportAttempts: 1,
};

describe('decideReportStep', () => {
  it('reports a charge sent in the current cycle at its send time', () => {
    expect(decideReportStep(pending, store, now)).toEqual({
      kind: 'send',
      onSuccess: 'reported',
      events: [
        {
          idempotencyKey: 'akeed-ovg-1',
          value: 1,
          timestamp: '2026-12-10T11:00:00.000Z',
        },
      ],
    });
  });

  it('sends the timestamp in ISO 8601 whatever format the database used', () => {
    const step = decideReportStep(
      { ...pending, settledAt: '2026-12-10 11:00:00.472+00' },
      store,
      now,
    );
    expect(step.kind === 'send' && step.events[0].timestamp).toBe(
      '2026-12-10T11:00:00.472Z',
    );
  });

  it('absorbs a charge whose Shopify cycle has closed', () => {
    expect(
      decideReportStep(
        { ...pending, settledAt: '2026-11-30T23:59:00.000Z' },
        store,
        now,
      ),
    ).toEqual({ kind: 'absorb', code: 'period_closed' });
  });

  it('waits while the stored cycle is behind', () => {
    expect(
      decideReportStep(pending, store, new Date('2026-12-31T00:00:01Z')),
    ).toMatchObject({ kind: 'hold', code: 'cycle_stale' });
  });

  it.each([
    ['no shop id', { ...store, shopGid: null }, 'no_shop_gid'],
    ['no cycle', { ...store, cycleStartAt: null }, 'cycle_unknown'],
  ])('holds a charge with %s', (_name, override, code) => {
    expect(decideReportStep(pending, override, now)).toMatchObject({
      kind: 'hold',
      code,
    });
  });

  it('reverses a confirmed report now', () => {
    expect(
      decideReportStep(
        {
          ...pending,
          reportStatus: 'reversal_pending',
          reportedAt: '2026-12-10T11:30:00.000Z',
        },
        store,
        now,
      ),
    ).toEqual({
      kind: 'send',
      onSuccess: 'reversed',
      events: [
        {
          idempotencyKey: 'akeed-ovr-1',
          value: -1,
          timestamp: now.toISOString(),
        },
      ],
    });
  });

  it('re-sends an unanswered original before its reversal', () => {
    const step = decideReportStep(
      { ...pending, reportStatus: 'reversal_pending' },
      store,
      now,
    );
    expect(step).toMatchObject({ kind: 'send', onSuccess: 'reversed' });
    expect(
      step.kind === 'send' &&
        step.events.map((e) => [e.idempotencyKey, e.value]),
    ).toEqual([
      ['akeed-ovg-1', 1],
      ['akeed-ovr-1', -1],
    ]);
  });

  it('leaves an unanswered original from a closed cycle to reconciliation', () => {
    expect(
      decideReportStep(
        {
          ...pending,
          reportStatus: 'reversal_pending',
          settledAt: '2026-11-20T00:00:00.000Z',
        },
        store,
        now,
      ),
    ).toEqual({ kind: 'absorb', code: 'reversal_unknown' });
  });
});

describe('report timing', () => {
  it('backs off from a minute to an hour', () => {
    expect([1, 2, 3, 7, 20].map(reportRetryDelayMs)).toEqual([
      60_000, 120_000, 240_000, 3_600_000, 3_600_000,
    ]);
  });

  it('reports after the delay, or before the Shopify cycle ends', () => {
    const delay = 30 * 60_000;
    expect(
      overageReportDueAt('2026-12-10T11:00:00.000Z', delay, store.cycleEndAt),
    ).toBe('2026-12-10T11:30:00.000Z');
    expect(
      overageReportDueAt('2026-12-30T23:40:00.000Z', delay, store.cycleEndAt),
    ).toBe('2026-12-30T23:45:00.000Z');
    expect(
      overageReportDueAt('2026-12-30T23:50:00.000Z', delay, store.cycleEndAt),
    ).toBe('2026-12-30T23:50:00.000Z');
    expect(overageReportDueAt('2026-12-10T11:00:00.000Z', delay, null)).toBe(
      '2026-12-10T11:30:00.000Z',
    );
  });
});
