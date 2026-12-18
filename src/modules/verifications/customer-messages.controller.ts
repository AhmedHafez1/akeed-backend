import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import { PhoneService } from '../../shared/services/phone.service';
import { CustomerMessagesService } from './customer-messages.service';
import { CustomerRepliesService } from './customer-replies.service';
import { merchantReplyStatus } from '../../shared/messaging/merchant-reply.policy';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import {
  DualAuthGuard,
  type AuthenticatedUser,
} from '../auth/guards/dual-auth.guard';
import {
  encodeCursor,
  decodeMessageCursor,
} from '../orders/services/pagination.helpers';

export class MessageHistoryQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsString() @MaxLength(512) cursor?: string;
}
export class ReadMessagesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  message_ids!: string[];
}
export class SendReplyDto {
  // Length is checked by the service, after trimming, with its own code.
  @IsString() @MaxLength(4000) body!: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{8,100}$/) idempotency_key!: string;
}

@Controller('api/verifications')
@UseGuards(DualAuthGuard)
export class CustomerMessagesController {
  constructor(
    private readonly inquiries: CustomerInquiriesRepository,
    private readonly phones: PhoneService,
    private readonly messages: CustomerMessagesService,
    private readonly replies: CustomerRepliesService,
  ) {}
  @Get('customer-messages/summary')
  @Header('Cache-Control', 'private, no-store')
  async summary(@CurrentUser() user: AuthenticatedUser) {
    return this.inquiries.summary(user.orgId);
  }

  private async requireOrder(orgId: string, id: string) {
    if (!(await this.inquiries.ownsVerification(orgId, id)))
      throw new NotFoundException({
        code: 'VERIFICATION_NOT_FOUND',
        message: 'Order not found',
      });
  }

  @Get(':id/customer-messages')
  @Header('Cache-Control', 'private, no-store')
  async history(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MessageHistoryQuery,
  ) {
    await this.requireOrder(user.orgId, id);
    const limit = query.limit ?? 20;
    const { latest, items } = await this.inquiries.history(
      user.orgId,
      id,
      limit,
      decodeMessageCursor(query.cursor),
    );
    const data = items.slice(0, limit);
    const last = data.at(-1);
    const sender = latest?.phone ? this.phones.parse('+' + latest.phone) : null;
    const current = latest?.current_phone
      ? this.phones.parse(
          latest.current_phone.startsWith('+')
            ? latest.current_phone
            : '+' + latest.current_phone,
        )
      : null;
    const availability =
      sender?.ok && current?.ok && sender.e164 === current.e164
        ? await this.replies.availability(user, id)
        : null;
    const reply =
      sender?.ok &&
      current?.ok &&
      sender.e164 === current.e164 &&
      sender.e164 === '+' + latest.phone
        ? {
            phone: sender.e164,
            language: latest.language,
            shared: latest.shared,
            window_open: availability?.window_open ?? false,
            window_closes_at: availability?.window_closes_at ?? null,
            can_send: availability?.can_send ?? false,
            cost: availability?.cost ?? null,
          }
        : null;
    return {
      data: data.map(({ dispatch, ...row }) => ({
        ...row,
        received_at: new Date(row.received_at).toISOString(),
        merchant_read_at: row.merchant_read_at
          ? new Date(row.merchant_read_at).toISOString()
          : null,
        status: row.direction === 'out' ? merchantReplyStatus(dispatch) : null,
      })),
      unread_count: latest?.unread_count ?? 0,
      reply,
      next_cursor:
        items.length > limit && last
          ? encodeCursor({ id: last.id, createdAt: last.received_at })
          : null,
    };
  }

  // Owners and admins only; the service checks the role and the window.
  @Post(':id/customer-messages/replies')
  @HttpCode(201)
  async sendReply(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendReplyDto,
  ) {
    await this.requireOrder(user.orgId, id);
    return this.replies.send(user, id, {
      body: dto.body,
      idempotencyKey: dto.idempotency_key,
    });
  }

  // Acknowledging displayed inquiries is shared by all members, including viewers.
  // This does not grant any order-management permission.
  @Post(':id/customer-messages/read')
  @HttpCode(200)
  async markRead(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReadMessagesDto,
  ) {
    await this.requireOrder(user.orgId, id);
    await this.messages.markRead(user.orgId, id, dto.message_ids);
    return { acknowledged: true };
  }
}
