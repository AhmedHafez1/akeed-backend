import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsString,
  MaxLength,
} from 'class-validator';
import { TrimString } from '../../../shared/validation/trim.transform';

/**
 * Shape only. The service checks the URL (HTTPS, port 443, public address)
 * and the event names, each with its own error code.
 */
export class SaveOutboundWebhookDto {
  @TrimString()
  @IsString()
  @MaxLength(2048)
  url!: string;

  @IsBoolean()
  enabled!: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  events!: string[];
}
