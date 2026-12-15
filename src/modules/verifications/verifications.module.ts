import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { CustomerMessagesController } from './customer-messages.controller';
import { CustomerMessagesService } from './customer-messages.service';
import { VerificationsController } from './verifications.controller';
import { ChangeRequestsController } from './change-requests.controller';
import { ShippingNeedsActionController } from './shipping-needs-action.controller';
import { ChangeRequestMerchantService } from './change-request-merchant.service';
import { VerificationsService } from './verifications.service';
import { TestVerificationService } from './test-verification.service';
import { AuthModule } from '../auth/auth.module';
import { PhoneService } from '../../shared/services/phone.service';
import { OnboardingTestController } from './onboarding-test.controller';
import { OnboardingTestService } from './onboarding-test.service';
import { AutoCancellationModule } from '../auto-cancellation/auto-cancellation.module';

@Module({
  imports: [DatabaseModule, AuthModule, AutoCancellationModule],
  controllers: [
    VerificationsController,
    CustomerMessagesController,
    ChangeRequestsController,
    ShippingNeedsActionController,
    OnboardingTestController,
  ],
  providers: [
    VerificationsService,
    ChangeRequestMerchantService,
    TestVerificationService,
    OnboardingTestService,
    PhoneService,
    CustomerMessagesService,
  ],
  exports: [VerificationsService, TestVerificationService],
})
export class VerificationsModule {}
