import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

export class UpdateExtraMessagesDto {
  @IsBoolean()
  enabled!: boolean;

  /** The spending limit per billing period, in USD micro-dollars. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000_000)
  capMicros?: number;
}
