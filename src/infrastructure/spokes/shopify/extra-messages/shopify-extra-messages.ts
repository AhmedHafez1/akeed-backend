import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IntegrationsRepository } from '../../../database/repositories/integrations.repository';
import { ShopifyOverageAuthorizationsRepository } from '../../../database/repositories/shopify-overage-authorizations.repository';
import {
  continuesPastPlanLimit,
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
import type { ExtraMessagesPort } from '../../../../shared/ports/extra-messages.port';

/**
 * Extra messages for Shopify App Pricing stores in the rollout. Any other
 * store, and a Shopify store whose plan, subscription or meter cannot bill
 * extra messages, stops at its plan limit.
 */
@Injectable()
export class ShopifyExtraMessages implements ExtraMessagesPort {
  constructor(
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly authorizations: ShopifyOverageAuthorizationsRepository,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  async continuesPastPlanLimit(
    store: { id: string; orgId: string },
    planId: string | null,
  ): Promise<boolean> {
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
      return false;
    const rateMicros = resolveOverageRateMicros(
      planId,
      resolveAllowanceCountry(row),
    );
    if (rateMicros === null) return false;
    const authorization = await this.authorizations.find({
      integrationId: row.id,
      orgId: row.orgId,
    });
    const state = overageStoreState(row, authorization);
    return continuesPastPlanLimit({
      subscriptionActive: state.subscriptionActive,
      authorized: state.authorized,
      rateMicros,
      consentedRateMicros: state.consentedRateMicros,
    });
  }
}
