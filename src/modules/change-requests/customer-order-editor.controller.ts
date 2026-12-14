import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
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

class EditorCatalogQuery {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  after?: string;
}

class AddedVariantDto {
  @Matches(/^gid:\/\/shopify\/ProductVariant\/\d+$/)
  @MaxLength(160)
  variantId!: string;

  @IsInt()
  @Min(1)
  @Max(99)
  quantity!: number;
}

class ProductEditDraftDto {
  @Matches(/^[0-9a-f]{64}$/)
  revision!: string;

  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => VariantEditDto)
  variants!: VariantEditDto[];

  @IsArray()
  @ArrayMaxSize(12)
  @MaxLength(160, { each: true })
  @Matches(/^gid:\/\/shopify\/LineItem\/\d+$/, { each: true })
  removals!: string[];

  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => AddedVariantDto)
  additions!: AddedVariantDto[];
}

class ProductEditSubmissionDto extends ProductEditDraftDto {
  @IsUUID('4')
  submissionId!: string;

  @IsString()
  @MaxLength(550)
  reviewToken!: string;
}

function strictBody(expectedType: new () => object) {
  return new ValidationPipe({
    expectedType,
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
}

const submissionValidation = strictBody(EditorSubmissionDto);
const reviewValidation = strictBody(ProductEditDraftDto);
const confirmValidation = strictBody(ProductEditSubmissionDto);

@Controller('api/customer-order-edit')
export class CustomerOrderEditorController {
  constructor(private readonly editor: CustomerOrderEditorService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  load(@Headers('authorization') authorization?: string) {
    return this.editor.load(this.token(authorization));
  }

  @Get('catalog')
  @Header('Cache-Control', 'no-store')
  catalog(
    @Headers('authorization') authorization: string | undefined,
    @Query() query: EditorCatalogQuery,
  ) {
    return this.editor.catalog(
      this.token(authorization),
      query.search?.trim() ?? '',
      query.after,
    );
  }

  @Post('review')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  review(
    @Headers('authorization') authorization: string | undefined,
    @Body(reviewValidation) body: object,
  ) {
    return this.editor.review(
      this.token(authorization),
      body as ProductEditDraftDto,
    );
  }

  @Post('confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  confirm(
    @Headers('authorization') authorization: string | undefined,
    @Body(confirmValidation) body: object,
  ) {
    const { submissionId, reviewToken, ...draft } =
      body as ProductEditSubmissionDto;
    return this.editor.submitProductEdit(
      this.token(authorization),
      submissionId,
      draft,
      reviewToken,
    );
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
