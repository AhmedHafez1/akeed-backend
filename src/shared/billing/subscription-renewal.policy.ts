import type { BillingPlanId } from './billing-plan';

export const RENEWAL_CHECKOUT_METADATA_KEY = 'subscriptionRenewalCheckout';
const CANCELLATION_WINDOW_MS = 2 * 60_000;

export function isSubscriptionCancellation(status: string | null): boolean {
  return ['cancelled', 'canceled'].includes(status?.trim().toLowerCase() ?? '');
}

export interface SubscriptionRenewalCheckout {
  previousSubscriptionId: string;
  replacementSubscriptionId: string;
  planId: BillingPlanId;
  initiatedAt: string;
}

export function isCancelledSubscriptionReplacement(params: {
  previousSubscriptionId: string | null;
  replacementSubscriptionId: string;
  planId: BillingPlanId;
  previousPlanId: BillingPlanId | null;
  status: string | null;
  initiatedAt: string | null;
  canceledAt: string | null;
  metadata: unknown;
  now: Date;
}): boolean {
  if (
    !isSubscriptionCancellation(params.status) ||
    !params.previousSubscriptionId ||
    params.previousSubscriptionId === params.replacementSubscriptionId ||
    params.previousPlanId !== params.planId ||
    !params.initiatedAt ||
    !params.canceledAt ||
    !params.metadata ||
    typeof params.metadata !== 'object'
  ) {
    return false;
  }
  const checkout = (params.metadata as Record<string, unknown>)[
    RENEWAL_CHECKOUT_METADATA_KEY
  ] as Partial<SubscriptionRenewalCheckout> | null | undefined;
  const initiated = Date.parse(params.initiatedAt);
  const canceled = Date.parse(params.canceledAt);
  const elapsed = params.now.getTime() - canceled;
  return (
    checkout?.previousSubscriptionId === params.previousSubscriptionId &&
    checkout.replacementSubscriptionId === params.replacementSubscriptionId &&
    checkout.planId === params.planId &&
    Date.parse(checkout.initiatedAt ?? '') === initiated &&
    canceled >= initiated &&
    elapsed >= 0 &&
    elapsed <= CANCELLATION_WINDOW_MS
  );
}
