import { ForbiddenException } from '@nestjs/common';
import {
  BILLING_PLAN_IDS,
  DEFAULT_BILLING_PLAN_ID,
  isBillingPlanId,
  type BillingPlanId,
} from './billing-plan';

/**
 * Features a Shopify plan unlocks. Confirmation itself is on every plan.
 *
 * - Starter (free): confirmation and the reminder, so a store sees results and
 *   uses its free messages quickly.
 * - Lite: confirmation only.
 * - Basic: adds the reminder, thank-you messages, COD deposits and the
 *   merchant's own number.
 * - Pro and Scale: add shipping notifications.
 *
 * Only Shopify stores are locked. Standalone stores pay per message and keep
 * every feature, even though they carry the `starter` plan id.
 */
export const PLAN_FEATURES = [
  'reminder',
  'thank_you',
  'deposits',
  'own_number',
  'shipping',
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

const FEATURES_BY_PLAN: Readonly<
  Record<BillingPlanId, ReadonlySet<PlanFeature>>
> = {
  starter: new Set(['reminder']),
  lite: new Set(),
  basic: new Set(['reminder', 'thank_you', 'deposits', 'own_number']),
  pro: new Set(PLAN_FEATURES),
  business: new Set(PLAN_FEATURES),
};

export function isPlanFeature(value: string): value is PlanFeature {
  return (PLAN_FEATURES as readonly string[]).includes(value);
}

/** The features a plan includes, in display order. */
export function planFeatures(planId: BillingPlanId): PlanFeature[] {
  return PLAN_FEATURES.filter((feature) =>
    FEATURES_BY_PLAN[planId].has(feature),
  );
}

/** The cheapest paid plan that includes a feature, for the upgrade label. */
export function requiredPlanFor(feature: PlanFeature): BillingPlanId {
  const plan = BILLING_PLAN_IDS.find(
    (planId) => planId !== 'starter' && FEATURES_BY_PLAN[planId].has(feature),
  );
  return plan ?? 'business';
}

export interface PlanFeatureSource {
  platformType: string | null | undefined;
  // Required keys, so a caller holding a partial row fails to compile
  // instead of silently reading the default plan.
  billingPlanId: string | null | undefined;
  /**
   * Features a Starter store had switched on when the locks started. It keeps
   * them while it stays on Starter.
   */
  legacyPlanFeatures: readonly string[] | null | undefined;
}

export interface PlanFeatureAccess {
  available: boolean;
  /** The plan to offer when locked; null when available. */
  requiredPlanId: BillingPlanId | null;
}

export function resolvePlanFeatureAccess(
  source: PlanFeatureSource,
  feature: PlanFeature,
): PlanFeatureAccess {
  if (isPlanFeatureAvailable(source, feature))
    return { available: true, requiredPlanId: null };
  return { available: false, requiredPlanId: requiredPlanFor(feature) };
}

export function isPlanFeatureAvailable(
  source: PlanFeatureSource,
  feature: PlanFeature,
): boolean {
  if (source.platformType !== 'shopify') return true;
  const planId =
    source.billingPlanId && isBillingPlanId(source.billingPlanId)
      ? source.billingPlanId
      : DEFAULT_BILLING_PLAN_ID;
  if (FEATURES_BY_PLAN[planId].has(feature)) return true;
  return (
    planId === 'starter' && (source.legacyPlanFeatures ?? []).includes(feature)
  );
}

export function resolveAllPlanFeatureAccess(
  source: PlanFeatureSource,
): Record<PlanFeature, PlanFeatureAccess> {
  return Object.fromEntries(
    PLAN_FEATURES.map((feature) => [
      feature,
      resolvePlanFeatureAccess(source, feature),
    ]),
  ) as Record<PlanFeature, PlanFeatureAccess>;
}

/** Coded error for a settings write that turns on a locked feature. */
export const PLAN_FEATURE_LOCKED_CODE = 'SETTINGS_PLAN_FEATURE_LOCKED';

/**
 * Refuses a settings write that would switch on a feature the store's plan
 * does not include. Switching a feature off is always allowed.
 */
export function assertPlanFeatureAvailable(
  source: PlanFeatureSource,
  feature: PlanFeature,
): void {
  const access = resolvePlanFeatureAccess(source, feature);
  if (access.available) return;
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    message: 'This feature is not included in the current plan.',
    code: PLAN_FEATURE_LOCKED_CODE,
    feature,
    requiredPlanId: access.requiredPlanId,
  });
}
