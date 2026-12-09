import type {
  ExtraMessageAlertLevel,
  ExtraMessagePause,
} from '../billing/overage.policy';

export const EXTRA_MESSAGE_ALERTS_PORT = Symbol('EXTRA_MESSAGE_ALERTS_PORT');

/** What the extra-message emails report, beside the plan figures. */
export interface ExtraMessageAlertFacts {
  /** Per-message rate and the period cap, in USD micro-dollars. */
  rateMicros: number;
  capMicros: number | null;
  /** Extra messages counted this period, and their amount. */
  periodCount: number;
  periodMicros: number;
  pause: ExtraMessagePause | null;
}

export interface ExtraMessageAlertPlan {
  /**
   * The store's extra messages describe what happens at its plan limit, so
   * the plan's own 100% alert is recorded but not emailed.
   */
  replacesPlanLimit: boolean;
  /** Levels reached this period, lowest first; the highest new one is emailed. */
  levels: ExtraMessageAlertLevel[];
  facts: ExtraMessageAlertFacts;
}

/**
 * Extra messages past a plan's allowance, billed by the store platform. The
 * platform's spoke answers for its stores; a store it does not serve gets
 * null and keeps the plan alerts alone.
 */
export interface ExtraMessageAlertsPort {
  evaluate(
    store: { id: string; orgId: string },
    plan: {
      planId: string | null;
      periodStart: string;
      consumedCount: number;
      includedLimit: number;
    },
  ): Promise<ExtraMessageAlertPlan | null>;
}
