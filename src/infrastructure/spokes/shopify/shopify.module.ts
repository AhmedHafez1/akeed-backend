import { ShopifyExtraMessages } from './extra-messages/shopify-extra-messages';
import { Module } from '@nestjs/common';
import { CapacityRecoveryQueueModule } from '../../../modules/capacity-recovery/capacity-recovery-queue.module';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { ShopifyController } from './shopify.controller';
import { WebhookQueueModule } from '../../../modules/webhook-queue/webhook-queue.module';
import { DatabaseModule } from '../../database/database.module';
import { HttpModule } from '@nestjs/axios';
import { ShopifyCommerceModule } from './shopify-commerce.module';
import { ShopifyAuthService } from './services/shopify-auth.service.js';
import { ShopifyBillingWebhookService } from './services/shopify-billing-webhook.service';
import { ShopifyGdprWebhookService } from './services/shopify-gdpr-webhook.service';
import { ShopifyAuthController } from './shopify-auth.controller.js';
import { ShopifyOrderWebhookService } from './services/shopify-order-webhook.service';
import { DepositQueueModule } from '../../../modules/deposits/deposit-queue';
import { ShopifyHmacGuard } from './guards/shopify-hmac.guard';
import { PhoneService } from '../../../shared/services/phone.service';
import { SHOPIFY_SUBSCRIPTION_SYNC_QUEUE } from './subscription-sync/shopify-subscription-sync.constants';
import { ShopifySubscriptionSyncProcessor } from './subscription-sync/shopify-subscription-sync.processor';
import { ShopifySubscriptionSyncScheduler } from './subscription-sync/shopify-subscription-sync.scheduler';
import { ShopifySubscriptionSyncService } from './subscription-sync/shopify-subscription-sync.service';
import { ShopifyHostedBillingService } from './services/shopify-hosted-billing.service';
import { ShopifyPartnerSubscriptionClient } from './services/shopify-partner-subscription.client';
import { SHOPIFY_UNINSTALL_RETENTION_QUEUE } from './uninstall-retention/shopify-uninstall-retention.constants';
import { ShopifyUninstallRetentionProcessor } from './uninstall-retention/shopify-uninstall-retention.processor';
import { ShopifyUninstallRetentionScheduler } from './uninstall-retention/shopify-uninstall-retention.scheduler';
import { ShopifyUninstallRetentionService } from './uninstall-retention/shopify-uninstall-retention.service';
import { SHOPIFY_OFFLINE_CREDENTIALS_QUEUE } from './offline-credentials/shopify-offline-credentials.constants';
import { ShopifyOfflineCredentialsProcessor } from './offline-credentials/shopify-offline-credentials.processor';
import { ShopifyOfflineCredentialsScheduler } from './offline-credentials/shopify-offline-credentials.scheduler';
import { ShopifyOfflineCredentialsService } from './offline-credentials/shopify-offline-credentials.service';
import { SHOPIFY_USAGE_REPORTING_QUEUE } from './usage-reporting/shopify-usage-reporting.constants';
import { ShopifyAppEventsClient } from './usage-reporting/shopify-app-events.client';
import { ShopifyUsageReportingProcessor } from './usage-reporting/shopify-usage-reporting.processor';
import { ShopifyUsageReportingScheduler } from './usage-reporting/shopify-usage-reporting.scheduler';
import { ShopifyUsageReportingService } from './usage-reporting/shopify-usage-reporting.service';

@Module({
  imports: [
    WebhookQueueModule,
    CapacityRecoveryQueueModule,
    DatabaseModule,
    HttpModule,
    ShopifyCommerceModule,
    ConfigModule,
    DepositQueueModule,
    BullModule.registerQueue({ name: SHOPIFY_SUBSCRIPTION_SYNC_QUEUE }),
    BullModule.registerQueue({ name: SHOPIFY_UNINSTALL_RETENTION_QUEUE }),
    BullModule.registerQueue({ name: SHOPIFY_OFFLINE_CREDENTIALS_QUEUE }),
    BullModule.registerQueue({ name: SHOPIFY_USAGE_REPORTING_QUEUE }),
  ],
  controllers: [ShopifyController, ShopifyAuthController],
  providers: [
    ShopifyAuthService,
    ShopifyBillingWebhookService,
    ShopifyOrderWebhookService,
    ShopifyGdprWebhookService,
    ShopifyHmacGuard,
    PhoneService,
    ShopifySubscriptionSyncService,
    ShopifyHostedBillingService,
    ShopifyPartnerSubscriptionClient,
    ShopifyAppEventsClient,
    ShopifyUsageReportingService,
    ShopifyExtraMessages,
    ShopifyUsageReportingProcessor,
    ShopifyUsageReportingScheduler,
    ShopifySubscriptionSyncProcessor,
    ShopifySubscriptionSyncScheduler,
    ShopifyUninstallRetentionService,
    ShopifyUninstallRetentionProcessor,
    ShopifyUninstallRetentionScheduler,
    ShopifyOfflineCredentialsService,
    ShopifyOfflineCredentialsProcessor,
    ShopifyOfflineCredentialsScheduler,
  ],
  exports: [
    ShopifyCommerceModule,
    ShopifyAuthService,
    ShopifyHostedBillingService,
    ShopifyExtraMessages,
  ],
})
export class ShopifyModule {}
