import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { CUSTOMER_HISTORY_QUEUE } from './customer-history.constants';
import { CustomerHistoryProcessor } from './customer-history.processor';
import { CustomerHistoryScheduler } from './customer-history.scheduler';
import { CustomerHistoryService } from './customer-history.service';
import { CustomerPhoneExclusionsService } from './customer-phone-exclusions.service';

/**
 * Saves how each real order ended, per customer phone, and which phones are
 * merchants' own. No routes.
 */
@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    BullModule.registerQueue({ name: CUSTOMER_HISTORY_QUEUE }),
  ],
  providers: [
    CustomerHistoryService,
    CustomerPhoneExclusionsService,
    CustomerHistoryProcessor,
    CustomerHistoryScheduler,
  ],
})
export class CustomerHistoryModule {}
