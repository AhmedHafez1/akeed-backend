import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../database/database.module';
import { AuthModule } from '../../../modules/auth/auth.module';
import { WebhookQueueModule } from '../../../modules/webhook-queue/webhook-queue.module';
import { PhoneService } from '../../../shared/services/phone.service';
import { EasyOrdersAuthService } from './easyorders-auth.service';
import { EasyOrdersConnectionController } from './easyorders-connection.controller';
import { EasyOrdersExistingOrderController } from './easyorders-existing-order.controller';
import { EasyOrdersExistingOrderService } from './easyorders-existing-order.service';
import { EasyOrdersIngestionModule } from './easyorders-ingestion.module';
import { EasyOrdersInstallCallbackController } from './easyorders-install-callback.controller';
import { EasyOrdersWebhookController } from './easyorders-webhook.controller';
import { EasyOrdersWebhookService } from './easyorders-webhook.service';

/**
 * The EasyOrders spoke: the authorized connection with its disconnect and
 * reconnect and the webhook routes that feed the common
 * queue. The order normalizer, the eligibility strategy, the
 * outcome adapter and the setup contributor live in
 * `EasyOrdersIngestionModule`.
 */
@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    AuthModule,
    WebhookQueueModule,
    EasyOrdersIngestionModule,
  ],
  controllers: [
    EasyOrdersConnectionController,
    EasyOrdersExistingOrderController,
    EasyOrdersInstallCallbackController,
    EasyOrdersWebhookController,
  ],
  providers: [
    EasyOrdersAuthService,
    EasyOrdersExistingOrderService,
    EasyOrdersWebhookService,
    PhoneService,
  ],
})
export class EasyOrdersModule {}
