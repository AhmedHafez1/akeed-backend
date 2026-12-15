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
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import { PhoneService } from '../../shared/services/phone.service';
import { CustomerMessagesService } from './customer-messages.service';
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

@Controller('api/verifications')
@UseGuards(DualAuthGuard)
export class CustomerMessagesController {
  constructor(
    private readonly inquiries: CustomerInquiriesRepository,
    private readonly phones: PhoneService,
    private readonly messages: CustomerMessagesService,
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
    const reply =
      sender?.ok &&
      current?.ok &&
      sender.e164 === current.e164 &&
      sender.e164 === '+' + latest.phone
        ? {
            phone: sender.e164,
            language: latest.language,
            shared: latest.shared,
          }
        : null;
    return {
      data: data.map((row) => ({
        ...row,
        received_at: new Date(row.received_at).toISOString(),
        merchant_read_at: row.merchant_read_at
          ? new Date(row.merchant_read_at).toISOString()
          : null,
      })),
      unread_count: latest?.unread_count ?? 0,
      reply,
      next_cursor:
        items.length > limit && last
          ? encodeCursor({ id: last.id, createdAt: last.received_at })
          : null,
    };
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
