import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { COMMERCE_OUTCOME_SYNC_QUEUE_NAME } from './commerce-outcome-sync.constants';
import { CommerceOutcomeSyncProducer } from './commerce-outcome-sync.producer';
import { CustomerMessageMarkerScheduler } from './customer-message-marker.scheduler';

@Module({
  imports: [
    BullModule.registerQueue({ name: COMMERCE_OUTCOME_SYNC_QUEUE_NAME }),
  ],
  providers: [CommerceOutcomeSyncProducer, CustomerMessageMarkerScheduler],
  exports: [CommerceOutcomeSyncProducer],
})
export class CommerceOutcomeSyncQueueModule {}
