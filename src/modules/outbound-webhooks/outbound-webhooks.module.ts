import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { AuthModule } from '../auth/auth.module';
import { createRestrictedHttp } from '../../shared/http/restricted-http';
import { OUTBOUND_WEBHOOK_TIMEOUT_MS } from '../../shared/outbound-webhooks/outbound-webhook-delivery.policy';
import { OutboundWebhooksRepository } from '../../infrastructure/database/repositories/outbound-webhooks.repository';
import {
  OUTBOUND_WEBHOOK_HTTP,
  OUTBOUND_WEBHOOK_LOOKUP,
} from './outbound-webhooks.constants';
import { OutboundWebhookQueueModule } from './outbound-webhook-queue.module';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';
import { OutboundWebhookProcessor } from './outbound-webhook.processor';
import { OutboundWebhookScheduler } from './outbound-webhook.scheduler';
import { OutboundWebhooksController } from './outbound-webhooks.controller';
import { OutboundWebhooksService } from './outbound-webhooks.service';

/**
 * Outbound webhooks: the merchant's endpoint settings and delivery of the
 * events customer answers write to the outbox. Platform-neutral: events come
 * from verifications, whatever store or channel the order came from.
 */
@Module({
  imports: [DatabaseModule, AuthModule, OutboundWebhookQueueModule],
  controllers: [OutboundWebhooksController],
  providers: [
    OutboundWebhooksRepository,
    OutboundWebhooksService,
    OutboundWebhookDeliveryService,
    OutboundWebhookProcessor,
    OutboundWebhookScheduler,
    {
      provide: OUTBOUND_WEBHOOK_HTTP,
      useFactory: () =>
        createRestrictedHttp({ timeoutMs: OUTBOUND_WEBHOOK_TIMEOUT_MS }),
    },
    // The system resolver; tests bind their own.
    { provide: OUTBOUND_WEBHOOK_LOOKUP, useValue: null },
  ],
})
export class OutboundWebhooksModule {}
