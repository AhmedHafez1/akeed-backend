import { DepositReplyService } from './deposit-reply.service';
import { DepositPreviewService } from './deposit-preview.service';
import { AuthModule } from '../auth/auth.module';
import { DepositWorkflowController } from './deposit-workflow.controller';
import { DepositWorkflowService } from './deposit-workflow.service';
import { DEPOSIT_RECEIPT_STORAGE } from '../../shared/ports/deposit-receipt-storage.port';
import { SupabaseDepositReceiptStorage } from '../../infrastructure/storage/supabase-deposit-receipt.storage';
import { DepositReceiptService } from './deposit-receipt.service';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { VerificationRepliesModule } from '../verification-replies/verification-replies.module';
import { DepositConfirmPlanner } from './deposit-confirm-planner';
import {
  DepositMaintenanceProcessor,
  DepositMaintenanceScheduler,
} from './deposit-maintenance';
import {
  DEPOSIT_MAINTENANCE_QUEUE,
  DepositDeadlineQueue,
} from './deposit-queue';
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
    AuthModule,
    DatabaseModule,
    VerificationRepliesModule,
    BullModule.registerQueue({ name: DEPOSIT_MAINTENANCE_QUEUE }),
  ],
  controllers: [DepositWorkflowController],
  providers: [
    DepositWorkflowService,
    DepositPreviewService,
    {
      provide: DEPOSIT_RECEIPT_STORAGE,
      useClass: SupabaseDepositReceiptStorage,
    },
    DepositReceiptService,
    DepositReplyService,
    DepositConfirmPlanner,
    DepositRequestService,
    DepositSettingsService,
    DepositMaintenanceScheduler,
    DepositDeadlineQueue,
    DepositMaintenanceProcessor,
  ],
  exports: [
    DepositConfirmPlanner,
    DepositPreviewService,
    DepositRequestService,
    DepositSettingsService,
  ],
})
export class DepositsModule {}
