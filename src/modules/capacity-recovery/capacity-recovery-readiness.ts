import type { integrations } from '../../infrastructure/database/schema';
import { isCapacityBlockReason } from '../../shared/verification/capacity-block';
import type {
  BillingEntitlementService,
  EntitlementReads,
} from '../verification-core/billing-entitlement.service';

type IntegrationRecord = typeof integrations.$inferSelect;

/** Advisory check only. The send path reserves capacity through its ledger. */
export async function capacityRecoveryReadiness(
  source: IntegrationRecord,
  entitlements: BillingEntitlementService,
  reads?: EntitlementReads,
): Promise<'ready' | 'exhausted' | 'waiting'> {
  if (
    source.isActive !== true ||
    source.isAutoVerifyEnabled !== true ||
    source.onboardingStatus !== 'completed' ||
    entitlements.evaluateAccess(source).reason !== null
  ) {
    return 'waiting';
  }
  const slot = await entitlements.hasAvailableSlot(source, reads);
  if (slot.available) return 'ready';
  return isCapacityBlockReason(slot.reason ?? 'plan_limit_reached')
    ? 'exhausted'
    : 'waiting';
}
