import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { CommerceOutcomeModule } from '../commerce-outcomes/commerce-outcome.module';
import { VerificationAutomationQueueModule } from '../verification-automation/verification-automation-queue.module';
import { ChangeRequestLifecycleService } from './change-request-lifecycle.service';
import { ChangeRequestAcknowledgmentService } from './change-request-acknowledgment.service';
import { ChangeRequestEffectsService } from './change-request-effects.service';
import { CustomerOrderEditorService } from './customer-order-editor.service';
import { CustomerOrderEditorController } from './customer-order-editor.controller';
import { CustomerOrderEditorRepository } from '../../infrastructure/database/repositories/customer-order-editor.repository';
import { DepositConfirmPlanner } from '../deposits/deposit-confirm-planner';

/**
 * Customer change requests: the domain commands later stories call from the
 * WhatsApp webhook, the dashboard and the resend flow.
 */
@Global()
@Module({
  imports: [
    DatabaseModule,
    CommerceOutcomeModule,
    VerificationAutomationQueueModule,
  ],
  controllers: [CustomerOrderEditorController],
  providers: [
    ChangeRequestLifecycleService,
    ChangeRequestAcknowledgmentService,
    ChangeRequestEffectsService,
    CustomerOrderEditorRepository,
    CustomerOrderEditorService,
    DepositConfirmPlanner,
  ],
  exports: [
    ChangeRequestLifecycleService,
    ChangeRequestAcknowledgmentService,
    ChangeRequestEffectsService,
    CustomerOrderEditorService,
  ],
})
export class ChangeRequestsModule {}
