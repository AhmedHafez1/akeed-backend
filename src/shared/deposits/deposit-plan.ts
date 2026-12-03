import type { DepositAmountType } from './deposit.types';

/**
 * A deposit to open when the customer's Confirm is saved, computed before the
 * answer's transaction and written inside it. Money in minor units.
 */
export interface DepositPlan {
  orgId: string;
  integrationId: string;
  verificationId: string;
  orderId: string;
  /** The cycle the plan was computed for; the answer must still be in it. */
  confirmationCycle: number;
  amountMinor: number;
  currency: string;
  orderTotalMinor: number;
  amountType: DepositAmountType;
  amountValue: number;
  overdueHours: number;
}

/** What opening the deposit did inside the answer's transaction. */
export type DepositOpenResult =
  /** A new `pending` record: the request message is owed. */
  | { outcome: 'opened'; depositId: string }
  /** This cycle already has its record (a replayed answer). */
  | { outcome: 'exists'; depositId: string }
  /** A deposit was already received for the order: nothing is asked again. */
  | { outcome: 'carried'; depositId: string };
