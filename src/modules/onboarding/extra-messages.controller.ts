import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import { UpdateExtraMessagesDto } from './dto/extra-messages.dto';
import {
  ExtraMessagesService,
  type ExtraMessagesView,
} from './extra-messages.service';

/**
 * Extra messages for the session's Shopify store. Reads are open to every
 * member; changes need an owner or admin. The body carries only the switch and
 * the cap: the store, rate and actor come from the session.
 */
@Controller('api/onboarding/extra-messages')
@UseGuards(DualAuthGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
  }),
)
export class ExtraMessagesController {
  constructor(private readonly extraMessages: ExtraMessagesService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async read(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ extraMessages: ExtraMessagesView }> {
    return { extraMessages: await this.extraMessages.read(user) };
  }

  @Put()
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async update(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: UpdateExtraMessagesDto,
  ): Promise<{ extraMessages: ExtraMessagesView }> {
    return {
      extraMessages: await this.extraMessages.update(user, {
        enabled: payload.enabled,
        capMicros: payload.capMicros,
      }),
    };
  }

  @Post('dismiss')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  async dismiss(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ extraMessages: ExtraMessagesView }> {
    return { extraMessages: await this.extraMessages.dismissPrompt(user) };
  }
}
