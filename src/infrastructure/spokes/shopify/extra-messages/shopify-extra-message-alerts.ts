import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import { ShopifyOverageAuthorizationsRepository } from '../../../database/repositories/shopify-overage-authorizations.repository';
import {
  effectiveOverageCapMicros,
  extraMessageAlertLevels,
  overageStoreState,
} from '../../../../shared/billing/overage.policy';
import {
  resolveAllowanceCountry,
  resolveOverageRateMicros,
} from '../../../../shared/billing/basic-allowance-countries';
import {
  getShopifyOverageConfig,
  isShopifyOverageOpenFor,
} from '../../../../shared/config/shopify-overage.config';
import type {
  ExtraMessageAlertPlan,
  ExtraMessageAlertsPort,
} from '../../../../shared/ports/extra-message-alerts.port';

/**
 * Extra-message alerts for Shopify App Pricing stores in the rollout. Any
 * other store, and a Shopify store whose plan, subscription or meter cannot
 * bill extra messages, gets null and keeps the plan alerts alone.
 */
@Injectable()
export class ShopifyExtraMessageAlerts implements ExtraMessageAlertsPort {
  constructor(
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly authorizations: ShopifyOverageAuthorizationsRepository,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  async evaluate(
    store: { id: string; orgId: string },
    plan: {
      planId: string | null;
      periodStart: string;
      consumedCount: number;
      includedLimit: number;
    },
  ): Promise<ExtraMessageAlertPlan | null> {
    const row = await this.integrationsRepo.findById(store.id);
    if (
      !row ||
      row.orgId !== store.orgId ||
      row.platformType !== 'shopify' ||
      !row.shopifyHostedBilling ||
      !isShopifyOverageOpenFor(
        getShopifyOverageConfig(this.config),
        row.platformStoreUrl,
      )
    )
      return null;
    const rateMicros = resolveOverageRateMicros(
      plan.planId,
      resolveAllowanceCountry(row),
    );
    if (rateMicros === null) return null;
    const scope = { integrationId: row.id, orgId: row.orgId };
    const [authorization, usage] = await Promise.all([
      this.authorizations.find(scope),
      this.authorizations.periodUsage(scope, plan.periodStart),
    ]);
    const capMicros =
      authorization?.capMicros == null
        ? null
        : effectiveOverageCapMicros(plan.planId, authorization.capMicros);
    const decision = extraMessageAlertLevels({
      offered: true,
      subscriptionActive: overageStoreState(row, null).subscriptionActive,
      metered: row.shopifyHostedUsageMetered,
      enabled: authorization?.status === 'on',
      rateMicros,
      consentedRateMicros: authorization?.consentedRateMicros ?? null,
      capMicros,
      allowanceUsedUp: plan.consumedCount >= plan.includedLimit,
      periodCount: usage.consumed,
      periodMicros: usage.micros,
    });
    if (!decision.replacesPlanLimit) return null;
    return {
      replacesPlanLimit: true,
      levels: decision.levels,
      facts: {
        rateMicros,
        capMicros,
        periodCount: usage.consumed,
        periodMicros: usage.micros,
        pause: decision.pause,
      },
    };
  }
}
