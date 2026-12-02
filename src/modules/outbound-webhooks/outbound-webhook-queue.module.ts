import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { OUTBOUND_WEBHOOK_QUEUE } from './outbound-webhooks.constants';
import { OutboundWebhookProducer } from './outbound-webhook.producer';

@Module({
  imports: [BullModule.registerQueue({ name: OUTBOUND_WEBHOOK_QUEUE })],
  providers: [OutboundWebhookProducer],
  exports: [OutboundWebhookProducer, BullModule],
})
export class OutboundWebhookQueueModule {}
