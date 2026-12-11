import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  ValidationPipe,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { CustomerOrderEditorService } from './customer-order-editor.service';

class VariantEditDto {
  @IsString()
  @MaxLength(160)
  lineId!: string;

  @IsString()
  @MaxLength(160)
  variantId!: string;
}

class EditorSubmissionIdDto {
  @IsUUID('4')
  submissionId!: string;
}

class EditorSubmissionDto extends EditorSubmissionIdDto {
  @Matches(/^[0-9a-f]{64}$/)
  revision!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => VariantEditDto)
  variants!: VariantEditDto[];
}

const submissionValidation = new ValidationPipe({
  expectedType: EditorSubmissionDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

@Controller('api/customer-order-edit')
export class CustomerOrderEditorController {
  constructor(private readonly editor: CustomerOrderEditorService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  load(@Headers('authorization') authorization?: string) {
    return this.editor.load(this.token(authorization));
  }

  @Post('submit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(
    @Headers('authorization') authorization: string | undefined,
    // Let the route pipe reject extra fields before global whitelisting can strip them.
    @Body(submissionValidation) body: object,
  ) {
    const { submissionId, revision, variants } = body as EditorSubmissionDto;
    return this.editor.submit(this.token(authorization), submissionId, {
      revision,
      variants,
    });
  }

  @Post('status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  status(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: EditorSubmissionIdDto,
  ) {
    return this.editor.status(this.token(authorization), body.submissionId);
  }

  @Post('cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  cancel(@Headers('authorization') authorization?: string) {
    return this.editor.cancel(this.token(authorization));
  }

  private token(authorization?: string) {
    return authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
  }
}
