export const EXTRA_MESSAGES_PORT = Symbol('EXTRA_MESSAGES_PORT');

/**
 * Extra messages past a plan's allowance, billed by the store platform. The
 * platform's spoke answers for its stores; any store it does not serve
 * stops at its plan limit as before.
 */
export interface ExtraMessagesPort {
  /**
   * Whether the store's orders keep confirming as extra messages once its
   * plan allowance is used: switched on, at an agreed rate, on a billable
   * subscription. The plan's "paused" email would then be wrong.
   */
  continuesPastPlanLimit(
    store: { id: string; orgId: string },
    planId: string | null,
  ): Promise<boolean>;
}
