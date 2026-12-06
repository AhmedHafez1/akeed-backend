import {
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../../modules/auth/guards/current-user.decorator';
import {
  DualAuthGuard,
  type AuthenticatedUser,
} from '../../../modules/auth/guards/dual-auth.guard';
import { EasyOrdersExistingOrderService } from './easyorders-existing-order.service';

@Controller('api/easyorders/existing-orders')
@UseGuards(DualAuthGuard)
export class EasyOrdersExistingOrderController {
  constructor(
    private readonly existingOrders: EasyOrdersExistingOrderService,
  ) {}

  @Get(':number')
  @Header('Cache-Control', 'no-store')
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('number') number: string,
  ) {
    return this.existingOrders.preview(user, number);
  }

  @Post(':id/send')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  send(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.existingOrders.send(user, id);
  }
}
