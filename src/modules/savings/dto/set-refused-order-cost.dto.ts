import { Type } from 'class-transformer';
import { IsNumber, IsString, Matches, Max, Min } from 'class-validator';
import { MAX_REFUSED_ORDER_COST } from '../../../shared/savings/refused-order-cost.policy';

/** What one refused COD order costs the store, in its order currency. */
export class SetRefusedOrderCostDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3, allowNaN: false, allowInfinity: false })
  @Min(0.001)
  @Max(MAX_REFUSED_ORDER_COST)
  amount!: number;

  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency!: string;
}
