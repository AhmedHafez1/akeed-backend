import type { CancelOrderResponse } from '../../shared/commerce/commerce-outcome';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import {
  VerificationsService,
  type HoldReleaseResponse,
  type ManualConfirmationResponse,
  type OutcomeSyncRetryResponse,
} from './verifications.service';
import { TestVerificationService } from './test-verification.service';
import { SendTestVerificationDto } from './dto/send-test-verification.dto';
import {
  ExportVerificationsQueryDto,
  GetVerificationOverviewQueryDto,
  GetVerificationStatsQueryDto,
  GetVerificationsQueryDto,
  VerificationProgressQueryDto,
  PaginatedResponse,
  VerificationListItemDto,
  VerificationOverviewDto,
  VerificationStatsDto,
} from '../orders/dto/dashboard.dto';
import { canWriteOrganization } from '../auth/organization-role';
import { AutoCancellationService } from '../auto-cancellation/auto-cancellation.service';

@Controller('api/verifications')
@UseGuards(DualAuthGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
  }),
)
export class VerificationsController {
  constructor(
    private readonly verificationsService: VerificationsService,
    private readonly testVerificationService: TestVerificationService,
    private readonly autoCancellation: AutoCancellationService,
  ) {}

  @Get('stats')
  async getVerificationStats(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetVerificationStatsQueryDto,
  ): Promise<{ stats: VerificationStatsDto }> {
    const stats = await this.verificationsService.getStatsByOrg(
      user.orgId,
      query,
    );

    return { stats };
  }

  @Get('overview')
  async getVerificationOverview(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetVerificationOverviewQueryDto,
  ): Promise<{ overview: VerificationOverviewDto }> {
    const overview = await this.verificationsService.getOverview(
      user.orgId,
      query,
    );
    return {
      overview: {
        ...overview,
        needs_action: {
          ...overview.needs_action,
          items: overview.needs_action.items.map((item) =>
            item.deposit && !canWriteOrganization(user.role)
              ? { ...item, deposit: { ...item.deposit, allowedActions: [] } }
              : item,
          ),
        },
        permissions: {
          can_confirm_orders: canWriteOrganization(user.role),
          can_edit_settings: canWriteOrganization(user.role),
        },
      },
    };
  }

  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="confirmations.csv"')
  async exportVerifications(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ExportVerificationsQueryDto,
  ): Promise<string> {
    return this.verificationsService.exportByOrg(user.orgId, query);
  }

  @Get('progress')
  @Header('Cache-Control', 'private, no-store')
  async progress(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: VerificationProgressQueryDto,
  ) {
    const result = await this.verificationsService.progress(user.orgId, query);
    return { ...result, data: this.visibleRows(result.data, user) };
  }

  private visibleRows(
    rows: VerificationListItemDto[],
    user: AuthenticatedUser,
  ) {
    return rows.map((item) =>
      item.deposit && !canWriteOrganization(user.role)
        ? { ...item, deposit: { ...item.deposit, allowedActions: [] } }
        : item,
    );
  }

  @Get()
  async listVerifications(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetVerificationsQueryDto,
  ): Promise<PaginatedResponse<VerificationListItemDto>> {
    const result = await this.verificationsService.listByOrg(user.orgId, query);
    const canWrite = canWriteOrganization(user.role);
    return {
      ...result,
      data: this.visibleRows(result.data, user),
      page_context: result.page_context
        ? {
            ...result.page_context,
            permissions: {
              can_send_test_verification: canWrite,
              can_cancel_orders: canWrite,
              can_create_manual_order: canWrite,
              can_retry_verifications: canWrite,
            },
          }
        : undefined,
    };
  }

  @Post('test')
  async sendTestVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: SendTestVerificationDto,
  ): Promise<{
    success: boolean;
    skipped?: boolean;
    reason?: string;
    orderId?: string;
    verificationId?: string;
  }> {
    const result = await this.testVerificationService.sendTestVerification(
      user,
      body.customerPhone,
    );

    if (result.skipped) {
      return {
        success: true,
        skipped: true,
        reason: result.reason,
      };
    }

    return {
      success: true,
      orderId: result.orderId,
      verificationId: result.verificationId,
    };
  }

  @Post(':id/confirm')
  @HttpCode(200)
  async confirmManually(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) verificationId: string,
  ): Promise<ManualConfirmationResponse> {
    return this.verificationsService.confirmManually(user, verificationId);
  }

  @Post(':id/hold/release')
  @HttpCode(200)
  async releaseHeldOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) verificationId: string,
  ): Promise<HoldReleaseResponse> {
    return this.verificationsService.releaseHeldOrder(user, verificationId);
  }

  @Post(':id/outcome-sync/retry')
  @HttpCode(200)
  async retryOutcomeSync(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) verificationId: string,
  ): Promise<OutcomeSyncRetryResponse> {
    return this.verificationsService.retryOutcomeSync(user, verificationId);
  }

  @Post(':id/auto-cancel/exclude')
  @HttpCode(200)
  async excludeFromAutoCancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) verificationId: string,
  ): Promise<{ verificationId: string; excluded: boolean }> {
    return this.autoCancellation.exclude(user, verificationId);
  }

  @Post(':id/auto-cancel/include')
  @HttpCode(200)
  async includeInAutoCancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) verificationId: string,
  ): Promise<{ verificationId: string; excluded: boolean }> {
    return this.autoCancellation.include(user, verificationId);
  }

  @Post(':id/cancel')
  async cancelNoReplyOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') verificationId: string,
  ): Promise<CancelOrderResponse & { shopifyJobId?: string }> {
    const result = await this.verificationsService.cancelNoReplyOrder(
      user,
      verificationId,
    );
    return {
      ...result,
      ...(result.providerOperationId
        ? { shopifyJobId: result.providerOperationId }
        : {}),
    };
  }
}
