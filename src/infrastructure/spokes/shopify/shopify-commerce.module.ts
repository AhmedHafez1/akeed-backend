import { ShopifyBillingAdapter } from './services/shopify-billing.adapter';
import { ShopifyOrderEligibilityStrategy } from './services/shopify-order-eligibility.strategy';
import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { PhoneService } from '../../../shared/services/phone.service';
import { ShopifyApiService } from './services/shopify-api.service';
import { ShopifyOrderNormalizer } from './services/shopify-order.normalizer';
import { ShopifyOutcomeAdapter } from './services/shopify-outcome.adapter';
import { ShopifyCurrentOrderSource } from './services/shopify-current-order.source';
import { ShopifyShippingEventSource } from './services/shopify-shipping-event.source';
import { ShopifyCredentialService } from './services/shopify-credential.service';
import { ShopifyTokenClient } from './services/shopify-token.client';
import { ShopifyOrderEditorAdapter } from './services/shopify-order-editor.adapter';
import { DatabaseModule } from '../../database/database.module';

/**
 * What the workers and the registries need from the Shopify spoke: the API
 * service, the billing adapter, the outcome adapter, the eligibility strategy
 * and the order normalizer. Kept apart from `ShopifyModule`, which imports
 * the webhook queue for its routes, so the queue and the outcome registry can
 * import this without a cycle. The credential service renews expiring
 * offline tokens for every Admin API call.
 */
@Module({
  imports: [HttpModule, DatabaseModule],
  providers: [
    ShopifyTokenClient,
    ShopifyCredentialService,
    ShopifyApiService,
    ShopifyOrderEditorAdapter,
    ShopifyBillingAdapter,
    ShopifyOutcomeAdapter,
    ShopifyOrderEligibilityStrategy,
    ShopifyOrderNormalizer,
    ShopifyCurrentOrderSource,
    ShopifyShippingEventSource,
    PhoneService,
  ],
  exports: [
    ShopifyTokenClient,
    ShopifyCredentialService,
    ShopifyApiService,
    ShopifyOrderEditorAdapter,
    ShopifyBillingAdapter,
    ShopifyOutcomeAdapter,
    ShopifyOrderEligibilityStrategy,
    ShopifyOrderNormalizer,
    ShopifyCurrentOrderSource,
    ShopifyShippingEventSource,
  ],
})
export class ShopifyCommerceModule {}
