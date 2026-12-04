import type { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import {
  resolveFallbackActiveIntegration,
  resolveShopifyLinkedIntegration,
} from '../../shared/commerce/current-integration-resolver';
import {
  resolvePlanFeatureAccess,
  type PlanFeatureAccess,
} from '../../shared/billing/plan-features.policy';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';

const OPEN: PlanFeatureAccess = { available: true, requiredPlanId: null };

/**
 * Whether the current store's plan lets it connect its own number. A store
 * that can't be resolved is not refused here: the connect flow's own checks
 * decide, and sending checks the plan per order.
 */
export async function resolveOwnNumberPlanAccess(
  integrations: IntegrationsRepository,
  user: Pick<AuthenticatedUser, 'orgId' | 'shop'>,
): Promise<PlanFeatureAccess> {
  const source = user.shop
    ? await resolveShopifyLinkedIntegration(integrations, {
        orgId: user.orgId,
        shopDomain: user.shop,
        requireActive: false,
      })
    : await resolveFallbackActiveIntegration(integrations, user.orgId);
  if (source.outcome !== 'found') return OPEN;
  return resolvePlanFeatureAccess(source.integration, 'own_number');
}
