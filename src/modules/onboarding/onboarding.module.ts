import { SUBSCRIPTION_BILLING_PORT } from '../../shared/ports/subscription-billing.port';
import { ShopifyBillingAdapter } from '../../infrastructure/spokes/shopify/services/shopify-billing.adapter';
import { DepositsModule } from '../deposits/deposits.module';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { MerchantAppOpensService } from './merchant-app-opens.service';
import { ShopifyModule } from '../../infrastructure/spokes/shopify/shopify.module';
import { OnboardingBillingCallbackController } from './onboarding-billing-callback.controller';
import { OnboardingController } from './onboarding.controller';
import { SettingsController } from './settings.controller';
import { ExtraMessagesController } from './extra-messages.controller';
import { ExtraMessagesService } from './extra-messages.service';
import { OnboardingService } from './onboarding.service';
import { OnboardingStateService } from './onboarding-state.service';
import { BillingService } from './billing.service';
import { BillingConfigService } from './billing-config.service';
import { BillingCallbackRateLimitGuard } from '../../shared/guards/billing-callback-rate-limit.guard';
import { ShopifyBillingCallbackValidationGuard } from '../../infrastructure/spokes/shopify/guards/shopify-billing-callback-validation.guard';
import { STORE_PLATFORM_PORT } from '../../shared/ports/store-platform.port';
import { ShopifyApiService } from '../../infrastructure/spokes/shopify/services/shopify-api.service';
import { AuthModule } from '../auth/auth.module';
import { PhoneService } from '../../shared/services/phone.service';
import { SOURCE_SETUP_CONTRIBUTORS } from '../../shared/commerce/source-setup';
import { EasyOrdersIngestionModule } from '../../infrastructure/spokes/easyorders/easyorders-ingestion.module';
import { EasyOrdersSetupContributor } from '../../infrastructure/spokes/easyorders/easyorders-setup.contributor';
import { WooCommerceIngestionModule } from '../../infrastructure/spokes/woocommerce/woocommerce-ingestion.module';
import { WooCommerceSetupContributor } from '../../infrastructure/spokes/woocommerce/woocommerce-setup.contributor';
import { SourceSetupService } from './source-setup.service';
import { SendingAvailabilityService } from './sending-availability.service';
import { PlanRequiredNoticesService } from './plan-required-notices.service';
import {
  PlanRequiredNoticesQueueModule,
  PlanRequiredNoticesScheduler,
  PlanRequiredNoticesProcessor,
} from './plan-required-notices.queue';

@Module({
  imports: [
    DatabaseModule,
    PlanRequiredNoticesQueueModule,
    AuthModule,
    ShopifyModule,
    EasyOrdersIngestionModule,
    WooCommerceIngestionModule,
    DepositsModule,
  ],
  controllers: [
    OnboardingController,
    OnboardingBillingCallbackController,
    SettingsController,
    ExtraMessagesController,
  ],
  providers: [
    OnboardingService,
    MerchantAppOpensService,
    SendingAvailabilityService,
    PlanRequiredNoticesService,
    PlanRequiredNoticesScheduler,
    PlanRequiredNoticesProcessor,
    OnboardingStateService,
    BillingService,
    BillingConfigService,
    BillingCallbackRateLimitGuard,
    ShopifyBillingCallbackValidationGuard,
    PhoneService,
    { provide: SUBSCRIPTION_BILLING_PORT, useExisting: ShopifyBillingAdapter },
    { provide: STORE_PLATFORM_PORT, useExisting: ShopifyApiService },
    // One contributor per source whose connection has state of its own. A
    // new source adds its contributor here; the services never name one.
    {
      provide: SOURCE_SETUP_CONTRIBUTORS,
      inject: [EasyOrdersSetupContributor, WooCommerceSetupContributor],
      useFactory: (
        easyOrders: EasyOrdersSetupContributor,
        wooCommerce: WooCommerceSetupContributor,
      ) => [easyOrders, wooCommerce],
    },
    SourceSetupService,
    ExtraMessagesService,
  ],
  exports: [
    OnboardingService,
    OnboardingStateService,
    BillingService,
    BillingConfigService,
  ],
})
export class OnboardingModule {}
