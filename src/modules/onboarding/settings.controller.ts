import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Patch,
  Post,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import type { SettingsResponseDto } from './dto/onboarding.dto';
import { UpdateOnboardingSettingsDto } from './dto/onboarding.dto';
import { OnboardingService } from './onboarding.service';
import type { SourceHealthDto } from '../../shared/commerce/source-setup';
import type { DepositPreview } from '../deposits/deposit-preview.service';

@Controller('api/settings')
@UseGuards(DualAuthGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
  }),
)
export class SettingsController {
  constructor(private readonly onboardingService: OnboardingService) {}

  @Get()
  async getSettings(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<SettingsResponseDto> {
    return this.onboardingService.getSettings(user);
  }

  @Get('source-health')
  @Header('Cache-Control', 'no-store')
  async getSourceHealth(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<SourceHealthDto> {
    return this.onboardingService.getSourceHealth(user);
  }

  /** Read only: previews the deposit request for unsaved settings. */
  @Post('deposit/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async previewDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: object,
  ): Promise<DepositPreview> {
    return this.onboardingService.previewDeposit(
      user,
      payload as { deposit?: unknown; language?: unknown },
    );
  }

  @Patch()
  async updateSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: UpdateOnboardingSettingsDto,
  ): Promise<SettingsResponseDto> {
    return this.onboardingService.updateSettingsResponse(user, payload);
  }
}
