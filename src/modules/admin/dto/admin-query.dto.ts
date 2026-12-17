import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  ADMIN_HEALTH_SIGNALS,
  type AdminHealthSignal,
} from '../admin-health-rule.service';

const PLANS = ['starter', 'lite', 'basic', 'pro', 'business'] as const;
const LIFECYCLES = [
  'installed',
  'onboarding',
  'active',
  'inactive',
  'uninstalled',
] as const;
const HEALTH = ['healthy', 'attention_required', 'critical'] as const;
const ONBOARDING = ['pending', 'completed'] as const;
export const PLATFORMS = [
  'shopify',
  'salla',
  'zid',
  'woocommerce',
  'standalone',
  'easyorders',
] as const;
export const VERIFICATION_STATUSES = [
  'pending',
  'sent',
  'delivered',
  'read',
  'confirmed',
  'canceled',
  'expired',
  'failed',
  'no_reply',
  'no_whatsapp',
  'blocked',
  'awaiting_deposit',
  'on_hold',
] as const;
const SORTS = [
  'installed_at',
  'store_name',
  'last_activity',
  'last_opened',
  'usage_percent',
  'activation_date',
  'next_charge',
  'health',
] as const;

export class AdminStoresQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(PLANS)
  plan?: (typeof PLANS)[number];

  /** Stores on a paid plan whose billing is live. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  paying?: boolean;

  @IsOptional()
  @IsIn(PLATFORMS)
  platform?: (typeof PLATFORMS)[number];

  @IsOptional()
  @IsIn(LIFECYCLES)
  lifecycle_status?: (typeof LIFECYCLES)[number];

  @IsOptional()
  @IsIn(ONBOARDING)
  onboarding_status?: (typeof ONBOARDING)[number];

  @IsOptional()
  @IsIn(HEALTH)
  health_status?: (typeof HEALTH)[number];

  /** Stores that currently carry this health signal. */
  @IsOptional()
  @IsIn(ADMIN_HEALTH_SIGNALS)
  signal?: AdminHealthSignal;

  @IsOptional()
  @IsString()
  country?: string;

  /** Stores whose customers' phones are mostly from this country. */
  @IsOptional()
  @Matches(/^[A-Za-z]{2}$/)
  customer_country?: string;

  @IsOptional()
  @IsDateString()
  installed_from?: string;

  @IsOptional()
  @IsDateString()
  installed_to?: string;

  @IsOptional()
  @IsDateString()
  last_activity_from?: string;

  @IsOptional()
  @IsDateString()
  last_activity_to?: string;

  @IsOptional()
  @IsIn(SORTS)
  sort?: (typeof SORTS)[number];

  @IsOptional()
  @IsIn(['asc', 'desc'])
  direction?: 'asc' | 'desc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;
}

export class AdminStoreVerificationsQueryDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((status) => status.trim().toLowerCase())
          .filter(Boolean)
      : value,
  )
  @IsArray()
  @IsIn(VERIFICATION_STATUSES, { each: true })
  status?: (typeof VERIFICATION_STATUSES)[number][];

  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  include_test?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class AdminTemplateMetricsQueryDto {
  /** First UTC day of sends to include, as YYYY-MM-DD. */
  @Matches(CALENDAR_DATE)
  from!: string;

  /** Last UTC day of sends to include, as YYYY-MM-DD. */
  @Matches(CALENDAR_DATE)
  to!: string;

  /** Anything other than `true` or `false` is refused, not read as false. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  include_test?: boolean;
}

export class AdminFunnelQueryDto {
  @IsOptional()
  @IsDateString()
  installed_from?: string;

  @IsOptional()
  @IsDateString()
  installed_to?: string;

  @IsOptional()
  @IsIn(PLANS)
  plan?: (typeof PLANS)[number];

  @IsOptional()
  @IsString()
  country?: string;
}
