import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import {
  CompleteOnboardingSetupDto,
  OnboardingClientEventDto,
  OnboardingBillingPlansResponseDto,
  OnboardingBillingRequestDto,
  OnboardingBillingResponseDto,
  OnboardingStateDto,
  UpdateOnboardingSettingsDto,
} from './dto/onboarding.dto';
import { OnboardingService } from './onboarding.service';
import type { ChangeRequestReadiness } from '../change-requests/change-request-templates.service';

@Controller('api/onboarding')
@UseGuards(DualAuthGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
  }),
)
export class OnboardingController {
  constructor(private readonly onboardingService: OnboardingService) {}

  @Get('state')
  async getState(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ state: OnboardingStateDto }> {
    const state = await this.onboardingService.getState(user);
    return { state };
  }

  @Get('change-request-readiness')
  async getChangeRequestReadiness(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ readiness: ChangeRequestReadiness }> {
    const readiness =
      await this.onboardingService.getChangeRequestReadiness(user);
    return { readiness };
  }

  @Post('setup')
  async completeSetup(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CompleteOnboardingSetupDto,
  ): Promise<{ state: OnboardingStateDto }> {
    const state = await this.onboardingService.completeSetup(user, payload);
    return { state };
  }

  @Post('events')
  @HttpCode(HttpStatus.NO_CONTENT)
  async recordClientEvent(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: OnboardingClientEventDto,
  ): Promise<void> {
    await this.onboardingService.recordClientEvent(user, payload);
  }

  @Patch('settings')
  async updateSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: UpdateOnboardingSettingsDto,
  ): Promise<{ state: OnboardingStateDto }> {
    const state = await this.onboardingService.updateSettings(user, payload);
    return { state };
  }

  @Post('billing')
  async initiateBilling(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: OnboardingBillingRequestDto,
  ): Promise<OnboardingBillingResponseDto> {
    const billingResponse: OnboardingBillingResponseDto =
      await this.onboardingService.initiateBilling(
        user,
        payload.planId,
        payload.host,
        { renew: payload.renew === true },
      );
    return billingResponse;
  }

  @Post('complete')
  async completeStandaloneOnboarding(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ state: OnboardingStateDto }> {
    return this.onboardingService.completeStandaloneOnboarding(user);
  }

  @Get('billing/plans')
  async getBillingPlans(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<OnboardingBillingPlansResponseDto> {
    const plansResponse: OnboardingBillingPlansResponseDto =
      await this.onboardingService.getBillingPlans(user);
    return plansResponse;
  }
}
