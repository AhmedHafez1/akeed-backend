import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { IsIn, IsInt, IsUUID, Min } from 'class-validator';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import {
  DualAuthGuard,
  type AuthenticatedUser,
} from '../auth/guards/dual-auth.guard';
import {
  DEPOSIT_ACTIONS,
  type DepositAction,
} from '../../shared/deposits/deposit-handoff';
import { DepositWorkflowService } from './deposit-workflow.service';

class DepositActionDto {
  @IsIn(DEPOSIT_ACTIONS)
  action!: DepositAction;

  @IsInt()
  @Min(1)
  expectedRevision!: number;

  @IsUUID('4')
  idempotencyKey!: string;
}

@Controller('api/verifications/:id/deposit')
@UseGuards(DualAuthGuard)
export class DepositWorkflowController {
  constructor(private readonly deposits: DepositWorkflowService) {}

  @Get()
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.deposits.get(user, id);
  }

  @Post('actions')
  @HttpCode(200)
  decide(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DepositActionDto,
  ) {
    return this.deposits.decide(user, id, body);
  }

  @Get('receipts/:receiptId')
  @Header('Cache-Control', 'no-store')
  receipt(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
  ) {
    return this.deposits.sign(user, id, receiptId);
  }
}
