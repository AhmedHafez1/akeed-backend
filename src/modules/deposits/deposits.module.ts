import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { VerificationRepliesModule } from '../verification-replies/verification-replies.module';
import { DepositConfirmPlanner } from './deposit-confirm-planner';
import {
  DEPOSIT_MAINTENANCE_QUEUE,
  DepositMaintenanceProcessor,
  DepositMaintenanceScheduler,
} from './deposit-maintenance';
import { DepositRequestService } from './deposit-request.service';
import { DepositSettingsService } from './deposit-settings.service';

/**
 * COD deposits: the store's settings, the decision at Confirm and the request
 * message. The webhook path provides `DepositConfirmPlanner` itself, since
 * the Meta spoke sits under the global verification core.
 */
@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    VerificationRepliesModule,
    BullModule.registerQueue({ name: DEPOSIT_MAINTENANCE_QUEUE }),
  ],
  providers: [
    DepositConfirmPlanner,
    DepositRequestService,
    DepositSettingsService,
    DepositMaintenanceScheduler,
    DepositMaintenanceProcessor,
  ],
  exports: [
    DepositConfirmPlanner,
    DepositRequestService,
    DepositSettingsService,
  ],
})
export class DepositsModule {}
