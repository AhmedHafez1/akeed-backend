import { ChangeRequestPreparationRepository } from './repositories/change-request-preparation.repository';
import { WhatsappSenderAlertsRepository } from './repositories/whatsapp-sender-alerts.repository';
import { WhatsappSenderReadRepository } from './repositories/whatsapp-sender-read.repository';
import { CreditUsageRepository } from './repositories/credit-usage.repository';
import { PeriodicPlanAccounting } from './repositories/periodic-plan-accounting';
import { PrepaidCreditAccounting } from './repositories/prepaid-credit-accounting';
import { UsageAccountingRouter } from './repositories/usage-accounting.router';
import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { databasePoolProvider, drizzleProvider } from './database.provider';
import {
  DATABASE_POOL_CONTROL,
  DatabasePoolControl,
} from './database-pool-control';
import { DatabaseLatencyProbe } from './database-latency-probe';
import { DatabasePoolWatchdog } from './database-pool-watchdog';
import { CreditAccountingRepository } from './repositories/credit-accounting.repository';
import { PaymentPurchasesRepository } from './repositories/payment-purchases.repository';

import { OrdersRepository } from './repositories/orders.repository';
import { VerificationsRepository } from './repositories/verifications.repository';
import { VerificationAutoCancellationsRepository } from './repositories/verification-auto-cancellations.repository';
import { CustomerCancellationsRepository } from './repositories/customer-cancellations.repository';
import { VerificationChangeRequestsRepository } from './repositories/verification-change-requests.repository';
import { ShippingNotificationsRepository } from './repositories/shipping-notifications.repository';
import { IntegrationsRepository } from './repositories/integrations.repository';
import { OrganizationsRepository } from './repositories/organizations.repository';
import { MembershipsRepository } from './repositories/memberships.repository';
import { IntegrationMonthlyUsageRepository } from './repositories/integration-monthly-usage.repository';
import { WebhookEventsRepository } from './repositories/webhook-events.repository';
import { StoreDataDeletionRepository } from './repositories/store-data-deletion.repository';
import { WebhookEventsRetentionRepository } from './repositories/webhook-events-retention.repository';
import { OrderIntakeRepository } from './repositories/order-intake.repository';
import { BillingFreePlanClaimsRepository } from './repositories/billing-free-plan-claims.repository';
import { AdminStoreLifecyclesRepository } from './repositories/admin-store-lifecycles.repository';
import { MerchantAppOpensRepository } from './repositories/merchant-app-opens.repository';
import { ProductEventsRepository } from './repositories/product-events.repository';
import { AdminAccessAuditRepository } from './repositories/admin-access-audit.repository';
import { StandaloneOrganizationProvisioningRepository } from './repositories/standalone-organization-provisioning.repository';
import { ManualOrderIngestionRepository } from './repositories/manual-order-ingestion.repository';
import { VerificationMessageDispatchesRepository } from './repositories/verification-message-dispatches.repository';
import { OrderImportsRepository } from './repositories/order-imports.repository';
import { OrderImportReleaseRepository } from './repositories/order-import-release.repository';
import { IntegrationApiKeysRepository } from './repositories/integration-api-keys.repository';
import { ShopifyOfflineCredentialsRepository } from './repositories/shopify-offline-credentials.repository';
import { EasyOrdersConnectionsRepository } from './repositories/easyorders-connections.repository';
import { WooCommerceConnectionsRepository } from './repositories/woocommerce-connections.repository';
import { CommerceOutcomeSyncsRepository } from './repositories/commerce-outcome-syncs.repository';
import { WhatsappTemplatesRepository } from './repositories/whatsapp-templates.repository';
import { WhatsappMessageTextsRepository } from './repositories/whatsapp-message-texts.repository';
import { VerificationServiceMessagesRepository } from './repositories/verification-service-messages.repository';
import { DepositSettingsRepository } from './repositories/deposit-settings.repository';
import { DepositWorkflowRepository } from './repositories/deposit-workflow.repository';
import { DepositReceiptsRepository } from './repositories/deposit-receipts.repository';
import { VerificationDepositsRepository } from './repositories/verification-deposits.repository';
import { WhatsappTemplateSyncRepository } from './repositories/whatsapp-template-sync.repository';
import { WhatsappTemplateDraftsRepository } from './repositories/whatsapp-template-drafts.repository';
import { WhatsappTemplateLifecycleRepository } from './repositories/whatsapp-template-lifecycle.repository';
import { ReviewPromptsRepository } from './repositories/review-prompts.repository';
import { UsageAlertsRepository } from './repositories/usage-alerts.repository';
import { PlanRequiredNoticesRepository } from './repositories/plan-required-notices.repository';
import { TipsCampaignsRepository } from './repositories/tips-campaigns.repository';
import { MetaWebhookEventsRepository } from './repositories/meta-webhook-events.repository';
import { CustomerInquiriesRepository } from './repositories/customer-inquiries.repository';
import { CustomerMessagesRepository } from './repositories/customer-messages.repository';
import { CustomerMessageRepliesRepository } from './repositories/customer-message-replies.repository';
import { ShopifyOverageReportsRepository } from './repositories/shopify-overage-reports.repository';
import { ShopifyOverageAuthorizationsRepository } from './repositories/shopify-overage-authorizations.repository';
import { CustomerOrderOutcomesRepository } from './repositories/customer-order-outcomes.repository';
import { CustomerPhoneArchiveRepository } from './repositories/customer-phone-archive.repository';
import { CustomerPhoneExclusionsRepository } from './repositories/customer-phone-exclusions.repository';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';

@Module({
  imports: [ConfigModule],
  providers: [
    CreditUsageRepository,
    WhatsappSenderReadRepository,
    CustomerMessagesRepository,
    CustomerMessageRepliesRepository,
    CustomerOrderOutcomesRepository,
    CustomerPhoneArchiveRepository,
    CustomerPhoneExclusionsRepository,
    CustomerPhoneHasher,
    CustomerInquiriesRepository,
    CreditAccountingRepository,
    PeriodicPlanAccounting,
    PrepaidCreditAccounting,
    UsageAccountingRouter,
    PaymentPurchasesRepository,
    databasePoolProvider,
    drizzleProvider,
    DatabaseLatencyProbe,
    DatabasePoolWatchdog,
    OrdersRepository,
    VerificationsRepository,
    VerificationAutoCancellationsRepository,
    CustomerCancellationsRepository,
    VerificationChangeRequestsRepository,
    ShippingNotificationsRepository,
    IntegrationsRepository,
    OrganizationsRepository,
    MembershipsRepository,
    IntegrationMonthlyUsageRepository,
    WebhookEventsRepository,
    StoreDataDeletionRepository,
    WebhookEventsRetentionRepository,
    OrderIntakeRepository,
    BillingFreePlanClaimsRepository,
    AdminStoreLifecyclesRepository,
    ProductEventsRepository,
    MerchantAppOpensRepository,
    AdminAccessAuditRepository,
    StandaloneOrganizationProvisioningRepository,
    ManualOrderIngestionRepository,
    VerificationMessageDispatchesRepository,
    OrderImportsRepository,
    OrderImportReleaseRepository,
    IntegrationApiKeysRepository,
    ShopifyOfflineCredentialsRepository,
    EasyOrdersConnectionsRepository,
    WooCommerceConnectionsRepository,
    CommerceOutcomeSyncsRepository,
    WhatsappTemplatesRepository,
    WhatsappMessageTextsRepository,
    VerificationServiceMessagesRepository,
    DepositSettingsRepository,
    VerificationDepositsRepository,
    DepositReceiptsRepository,
    DepositWorkflowRepository,
    WhatsappTemplateSyncRepository,
    ChangeRequestPreparationRepository,
    WhatsappTemplateDraftsRepository,
    WhatsappTemplateLifecycleRepository,
    ReviewPromptsRepository,
    WhatsappSenderAlertsRepository,
    UsageAlertsRepository,
    PlanRequiredNoticesRepository,
    TipsCampaignsRepository,
    MetaWebhookEventsRepository,
    ShopifyOverageReportsRepository,
    ShopifyOverageAuthorizationsRepository,
  ],
  exports: [
    ShopifyOverageReportsRepository,
    ShopifyOverageAuthorizationsRepository,
    CreditUsageRepository,
    WhatsappSenderReadRepository,
    WhatsappSenderAlertsRepository,
    CustomerMessagesRepository,
    CustomerMessageRepliesRepository,
    CustomerOrderOutcomesRepository,
    CustomerPhoneArchiveRepository,
    CustomerPhoneExclusionsRepository,
    CustomerPhoneHasher,
    CustomerInquiriesRepository,
    CreditAccountingRepository,
    PeriodicPlanAccounting,
    PrepaidCreditAccounting,
    UsageAccountingRouter,
    PaymentPurchasesRepository,
    drizzleProvider,
    OrdersRepository,
    VerificationsRepository,
    VerificationAutoCancellationsRepository,
    CustomerCancellationsRepository,
    VerificationChangeRequestsRepository,
    ShippingNotificationsRepository,
    IntegrationsRepository,
    OrganizationsRepository,
    MembershipsRepository,
    IntegrationMonthlyUsageRepository,
    WebhookEventsRepository,
    StoreDataDeletionRepository,
    WebhookEventsRetentionRepository,
    OrderIntakeRepository,
    BillingFreePlanClaimsRepository,
    AdminStoreLifecyclesRepository,
    ProductEventsRepository,
    MerchantAppOpensRepository,
    AdminAccessAuditRepository,
    StandaloneOrganizationProvisioningRepository,
    ManualOrderIngestionRepository,
    VerificationMessageDispatchesRepository,
    OrderImportsRepository,
    OrderImportReleaseRepository,
    IntegrationApiKeysRepository,
    ShopifyOfflineCredentialsRepository,
    EasyOrdersConnectionsRepository,
    WooCommerceConnectionsRepository,
    CommerceOutcomeSyncsRepository,
    WhatsappTemplatesRepository,
    WhatsappMessageTextsRepository,
    VerificationServiceMessagesRepository,
    DepositSettingsRepository,
    VerificationDepositsRepository,
    DepositReceiptsRepository,
    DepositWorkflowRepository,
    WhatsappTemplateSyncRepository,
    ChangeRequestPreparationRepository,
    WhatsappTemplateDraftsRepository,
    WhatsappTemplateLifecycleRepository,
    ReviewPromptsRepository,
    UsageAlertsRepository,
    PlanRequiredNoticesRepository,
    TipsCampaignsRepository,
    MetaWebhookEventsRepository,
  ],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(
    @Inject(DATABASE_POOL_CONTROL)
    private readonly pool: DatabasePoolControl,
  ) {}

  // Give pooler slots back as soon as the process stops, instead of when the
  // server notices the dead socket. Clients still draining after a pool
  // replacement are ended too.
  async onApplicationShutdown(): Promise<void> {
    await this.pool.endAll(5);
  }
}
