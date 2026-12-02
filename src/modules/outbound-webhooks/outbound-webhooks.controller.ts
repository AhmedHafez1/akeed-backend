import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
  ValidationPipe,
  type ValidationError,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  DualAuthGuard,
  type AuthenticatedUser,
} from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { SaveOutboundWebhookDto } from './dto/save-outbound-webhook.dto';
import {
  OutboundWebhooksService,
  type OutboundWebhookConfigDto,
  type OutboundWebhookDeliveryDto,
} from './outbound-webhooks.service';

/** Answers OUTBOUND_WEBHOOK_VALIDATION_FAILED with per-field errors. */
export const saveOutboundWebhookPipe = new ValidationPipe({
  expectedType: SaveOutboundWebhookDto,
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  exceptionFactory: (errors: ValidationError[]) =>
    new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: 'The webhook settings are invalid.',
      code: 'OUTBOUND_WEBHOOK_VALIDATION_FAILED',
      fieldErrors: Object.fromEntries(
        errors.map((error) => [
          error.property,
          Object.values(error.constraints ?? {})[0] ??
            `${error.property} is invalid.`,
        ]),
      ),
    }),
});

/** The organization's outbound webhook, for signed-in members. */
@Controller('api/outbound-webhooks')
@UseGuards(DualAuthGuard)
export class OutboundWebhooksController {
  constructor(private readonly webhooks: OutboundWebhooksService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ config: OutboundWebhookConfigDto | null }> {
    return { config: await this.webhooks.get(user) };
  }

  /** The secret appears in this response only when the endpoint is created. */
  @Put()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  save(
    @CurrentUser() user: AuthenticatedUser,
    // A plain object so the app-wide ValidationPipe skips it and this
    // route's pipe answers with OUTBOUND_WEBHOOK_VALIDATION_FAILED.
    @Body(saveOutboundWebhookPipe) body: object,
  ): Promise<{ config: OutboundWebhookConfigDto; signingSecret?: string }> {
    return this.webhooks.save(user, body as SaveOutboundWebhookDto);
  }

  @Post('rotate-secret')
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  rotateSecret(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ config: OutboundWebhookConfigDto; signingSecret: string }> {
    return this.webhooks.rotateSecret(user);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    return this.webhooks.remove(user);
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  sendTest(@CurrentUser() user: AuthenticatedUser) {
    return this.webhooks.sendTest(user);
  }

  @Get('deliveries')
  @Header('Cache-Control', 'no-store')
  async deliveries(
    @CurrentUser() user: AuthenticatedUser,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
  ): Promise<{ deliveries: OutboundWebhookDeliveryDto[] }> {
    return { deliveries: await this.webhooks.listDeliveries(user, limit) };
  }
}
