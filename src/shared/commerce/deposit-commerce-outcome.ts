import type {
  DepositBalance,
  DepositEditAttempt,
} from '../deposits/deposit-handoff';
import type { DepositStoreTag } from '../deposits/deposit.types';

export interface DepositOrderSnapshot {
  revision: string;
  currency: string;
  totalMinor: number;
  outstandingMinor: number;
  unpaid: boolean;
  paid: boolean;
  canceled: boolean;
  unshipped: boolean;
  hasDepositDiscount: boolean;
  preAdjustmentTotalMinor?: number;
}

export type DepositCommerceOperation =
  | { kind: 'inspect'; marker: string; reprice?: boolean }
  | { kind: 'stage'; marker: string; balance: DepositBalance }
  | { kind: 'commit'; attempt: DepositEditAttempt; balance: DepositBalance }
  | { kind: 'publish'; balance: DepositBalance | null }
  | {
      kind: 'tags';
      tag: DepositStoreTag | null;
      verified: boolean;
      readyBalance?: DepositBalance;
    };

export type DepositCommerceResult =
  | { outcome: 'inspected'; order: DepositOrderSnapshot | null }
  | { outcome: 'staged'; attempt: DepositEditAttempt }
  | { outcome: 'applied' }
  | { outcome: 'unavailable' }
  | { outcome: 'rejected' };
