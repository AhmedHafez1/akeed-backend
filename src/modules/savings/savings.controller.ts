import {
  Body,
  Controller,
  HttpCode,
  Put,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CurrentUser } from '../auth/guards/current-user.decorator';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import { SetRefusedOrderCostDto } from './dto/set-refused-order-cost.dto';
import { SavingsService } from './savings.service';

@Controller('api/savings')
@UseGuards(DualAuthGuard)
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class SavingsController {
  constructor(private readonly savings: SavingsService) {}

  @Put('refused-order-cost')
  @HttpCode(200)
  setRefusedOrderCost(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: SetRefusedOrderCostDto,
  ) {
    return this.savings.setRefusedOrderCost(user, payload);
  }
}
