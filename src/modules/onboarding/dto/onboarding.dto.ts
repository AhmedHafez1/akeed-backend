import type { CreditAccountStatus } from '../../../shared/ports/credit-accounting.port';
import type {
  PlanFeature,
  PlanFeatureAccess,
} from '../../../shared/billing/plan-features.policy';
import type { UsagePools } from '../../../shared/billing/usage-pools';
import {
  CUSTOMER_ORDER_EDIT_MODES,
  type CustomerOrderEditMode,
} from '../../../shared/ports/customer-order-editor.port';
import { BILLING_PLAN_IDS } from '../../../shared/billing/billing-plan';
import type { BillingManagement } from '../../../shared/billing/entitlement';
import type { SourceSetupDto } from '../../../shared/commerce/source-setup';
import {
  CUSTOMER_CANCELLATION_MODES,
  type CustomerCancellationMode,
} from '../../../shared/verification/customer-cancellation';
import {
  IsArray,
  IsObject,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { DepositSettingsView } from '../../deposits/deposit-settings.policy';
import type {
  TemplateLanguage,
  TemplateParameterFormat,
  TemplatePreview,
  TemplateVariableKey,
} from '../../../shared/messaging/template-registry.types';
import type { TemplateMessageLines } from '../../../shared/messaging/template-text.types';
import type { MerchantBrandingDto } from '../../merchant-branding/merchant-branding.types';
import type { TemplateAwaitingReason } from '../../../shared/messaging/template-selector';
import { CANONICAL_ORDER_CURRENCIES } from '../../../shared/commerce/canonical-order.rules';
import {
  CLIENT_PRODUCT_EVENT_NAMES,
  type ClientProductEventName,
} from '../../../shared/analytics/product-events';
import { TrimString } from '../../../shared/validation/trim.transform';

export const ONBOARDING_LANGUAGES = [
  'auto',
  'en',
  'ar',
  'ur',
  'es',
  'fr',
  'tr',
  'storefront',
] as const;
export type OnboardingLanguage = (typeof ONBOARDING_LANGUAGES)[number];
/** The canonical order currency list; defined once in the shared rules. */
export const ONBOARDING_SHIPPING_CURRENCIES = CANONICAL_ORDER_CURRENCIES;
export type OnboardingShippingCurrency =
  (typeof ONBOARDING_SHIPPING_CURRENCIES)[number];

export const ONBOARDING_STATUSES = ['pending', 'completed'] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const ONBOARDING_BILLING_PLAN_IDS = BILLING_PLAN_IDS;
export type OnboardingBillingPlanId = (typeof BILLING_PLAN_IDS)[number];

export const AUTOMATION_TIMEZONES = [
  'Asia/Riyadh',
  'Asia/Dubai',
  'Asia/Qatar',
  'Asia/Kuwait',
  'Asia/Bahrain',
  'Asia/Muscat',
  'Asia/Amman',
  'Africa/Cairo',
  'Africa/Casablanca',
  'Africa/Tripoli',
  'UTC',
] as const;
export type AutomationTimezone = (typeof AUTOMATION_TIMEZONES)[number];

/**
 * Store names fill a WhatsApp template variable on every message; 60 fits any
 * real shop name and keeps the rendered bubble readable.
 */
export const STORE_NAME_MAX_LENGTH = 60;

/** A style id is a registry value, checked against the registry on write. */
export const TEMPLATE_STYLE_MAX_LENGTH = 64;

export const STANDALONE_SETUP_BLOCKED_REASONS = [
  'source_invalid',
  'account_suspended',
  'pilot_entitlement_missing',
  'merchant_name_missing',
  'language_invalid',
  'cod_default_invalid',
  'automation_invalid',
  'timezone_invalid',
] as const;
export type StandaloneSetupBlockedReason =
  (typeof STANDALONE_SETUP_BLOCKED_REASONS)[number];

export class UpdateOnboardingSettingsDto {
  @TrimString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(STORE_NAME_MAX_LENGTH)
  storeName!: string;

  @IsString()
  @IsIn(ONBOARDING_LANGUAGES)
  defaultLanguage!: OnboardingLanguage;

  @IsBoolean()
  isAutoVerifyEnabled!: boolean;

  @IsOptional()
  @IsBoolean()
  assumeCodWhenPaymentMissing?: boolean;

  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsBoolean()
  acknowledgmentEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  changeRequestsEnabled?: boolean;

  @IsOptional()
  @IsIn(CUSTOMER_ORDER_EDIT_MODES)
  changeRequestMode?: CustomerOrderEditMode;

  /** Shipping notifications. Refused while SHIPPING_NOTIFICATIONS_ENABLED is off. */
  @IsOptional()
  @IsBoolean()
  shippingNotificationsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  shippingFulfillmentTriggerEnabled?: boolean;

  /** Checked and tidied by the service, which returns a coded error. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  shippingTags?: string[];

  /**
   * COD deposit settings; only while the store is offered deposits. Checked
   * field by field by the service, which returns a coded error.
   */
  @IsOptional()
  @IsObject()
  deposit?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @IsIn(ONBOARDING_SHIPPING_CURRENCIES)
  shippingCurrency?: OnboardingShippingCurrency;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  avgShippingCost?: number;

  @IsOptional()
  @IsBoolean()
  followUpEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 0 })
  @Min(0)
  @Max(10080)
  followUpDelayMinutes?: number;

  @IsOptional()
  @IsBoolean()
  escalationEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 0 })
  @Min(0)
  @Max(10080)
  escalationDelayMinutes?: number;

  /** Cancel an order in its store once it reaches no reply. Needs escalation. */
  @IsOptional()
  @IsBoolean()
  autoCancelEnabled?: boolean;

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(CUSTOMER_CANCELLATION_MODES)
  customerCancellationMode?: CustomerCancellationMode;

  /** Restock the items of an automatically canceled order (Shopify). */
  @IsOptional()
  @IsBoolean()
  autoCancelRestock?: boolean;

  /** Let the store tell the customer about the cancellation (Shopify). */
  @IsOptional()
  @IsBoolean()
  autoCancelNotifyCustomer?: boolean;

  @IsOptional()
  @IsBoolean()
  quietHoursEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'quietHoursStart must be in HH:mm format',
  })
  quietHoursStart?: string;

  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'quietHoursEnd must be in HH:mm format',
  })
  quietHoursEnd?: string;

  /** A curated zone or the store's own Shopify zone; checked in the service. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  timezone?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 0 })
  @Min(0)
  @Max(1440)
  sendDelayMinutes?: number;

  /** The style of an active Arabic template; checked in the service. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateArVariant?: string;

  /** The style of an active English template; checked in the service. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateEnVariant?: string;

  /**
   * The style of an active Arabic reminder template, or null for "same as the
   * first message". Accepted only while the reminder switch is
   * on; checked in the service.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderArVariant?: string | null;

  /** As `codReminderArVariant`, for English. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderEnVariant?: string | null;

  /** As `codTemplateArVariant`, for Urdu. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateUrVariant?: string;

  /** As `codTemplateArVariant`, for Spanish. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateEsVariant?: string;

  /** As `codTemplateArVariant`, for French. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateFrVariant?: string;

  /** As `codTemplateArVariant`, for Turkish. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codTemplateTrVariant?: string;

  /** As `codReminderArVariant`, for Urdu. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderUrVariant?: string | null;

  /** As `codReminderArVariant`, for Spanish. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderEsVariant?: string | null;

  /** As `codReminderArVariant`, for French. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderFrVariant?: string | null;

  /** As `codReminderArVariant`, for Turkish. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEMPLATE_STYLE_MAX_LENGTH)
  codReminderTrVariant?: string | null;

  /**
   * The Arabic style follows the customer's calling code.
   * `true` is accepted only while the switch is on.
   */
  @IsOptional()
  @IsBoolean()
  codTemplateArAuto?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  merchantWhatsappPhone?: string;
}

export class CompleteOnboardingSetupDto {
  @TrimString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(STORE_NAME_MAX_LENGTH)
  storeName!: string;

  @IsString()
  @IsIn(ONBOARDING_LANGUAGES)
  defaultLanguage!: OnboardingLanguage;

  @IsBoolean()
  isAutoVerifyEnabled!: boolean;

  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  merchantWhatsappPhone!: string;
}

export class OnboardingClientEventDto {
  @IsString()
  @IsIn(CLIENT_PRODUCT_EVENT_NAMES)
  name!: ClientProductEventName;

  @IsOptional()
  @IsString()
  @IsIn(['setup', 'plans', 'test', 'success'])
  step?: 'setup' | 'plans' | 'test' | 'success';
}

export interface OnboardingActivationDto {
  setupCompletedAt: string | null;
  testSentAt: string | null;
  testConfirmedAt: string | null;
  testSkippedAt: string | null;
  firstRealConfirmedAt: string | null;
  /** The organization has at least one real (non-test) order. */
  hasRealOrders: boolean;
  isLive: boolean;
  needsPlan: boolean;
}

export interface OnboardingUsageDto {
  pools?: UsagePools | null;
  used: number;
  limit: number;
  remaining: number;
}

export interface OnboardingStateDto {
  /** Shopify automatic-confirmation readiness; absent for other platforms. */
  sendingAvailability?: import('../../../shared/billing/sending-availability').SendingAvailability;
  integrationId: string;
  source: {
    platformType: string;
    identity: string;
  };
  onboardingStatus: OnboardingStatus;
  isOnboardingComplete: boolean;
  storeName: string | null;
  defaultLanguage: OnboardingLanguage;
  isAutoVerifyEnabled: boolean;
  assumeCodWhenPaymentMissing: boolean;
  acknowledgmentEnabled: boolean;
  changeRequestsEnabled?: boolean;
  /** Present only while SHIPPING_NOTIFICATIONS_ENABLED is on and the store's platform has shipping notifications. */
  shippingNotificationsEnabled?: boolean;
  /** Present only with `shippingNotificationsEnabled`. */
  shippingFulfillmentTriggerEnabled?: boolean;
  /** Present only with `shippingNotificationsEnabled`. */
  shippingTags?: string[];
  changeRequestReadiness?: import('../../change-requests/change-request-templates.service').ChangeRequestReadiness;
  changeRequestMode?: CustomerOrderEditMode;
  automaticOrderEditsAvailable?: boolean;
  shippingCurrency: OnboardingShippingCurrency;
  /**
   * The currency a message preview writes: the latest real order's, else the
   * shipping currency. Absent where the state is built without order lookup.
   */
  messageCurrency?: string;
  avgShippingCost: number;
  billingPlanId: OnboardingBillingPlanId | null;
  billingStatus: string | null;
  /**
   * While the store uses a resumed paid period (`billingStatus` =
   * `paid_through`): when it ends. Null otherwise.
   */
  paidThroughAt: string | null;
  billingManagement: BillingManagement;
  billingCheckoutMode?: 'legacy' | 'paused' | 'hosted';
  followUpEnabled: boolean;
  followUpDelayMinutes: number;
  escalationEnabled: boolean;
  escalationDelayMinutes: number;
  autoCancelEnabled: boolean;
  customerCancellationMode?: CustomerCancellationMode;
  autoCancelRestock: boolean;
  autoCancelNotifyCustomer: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  timezone: string;
  /** The store's Shopify zone, offered first as "store time"; null if unknown. */
  shopTimezone: string | null;
  sendDelayMinutes: number;
  /** The saved number the free test is sent to; null until one is saved. */
  merchantWhatsappPhone: string | null;
  /** The Shopify billing-address phone, offered as a prefill only. */
  shopPhone: string | null;
  /** Template language the merchant's own test message would use. */
  testSendLanguage: TemplateLanguage;
  activation: OnboardingActivationDto;
  usage: OnboardingUsageDto | null;
  permissions: {
    canUpdateConfiguration: boolean;
    canCompleteOnboarding: boolean;
  };
  standaloneSetup: {
    canComplete: boolean;
    blockedReasons: StandaloneSetupBlockedReason[];
    accountStatus: CreditAccountStatus | null;
  } | null;
  /**
   * The connection of a source whose spoke describes one. The key
   * is absent for every other source.
   */
  sourceSetup?: SourceSetupDto;
}

export interface OnboardingBillingResponseDto {
  confirmationUrl: string;
}

export interface OnboardingBillingPlanDto {
  id: OnboardingBillingPlanId;
  name: string;
  amount: number;
  currencyCode: string;
  includedVerifications: number;
  /**
   * The separate allowance of messages from the merchant's own number, once
   * connected. Set per plan, not as a multiple of the Akeed allowance.
   */
  ownNumberIncludedVerifications: number;
  /**
   * True on a plan whose Akeed-number allowance depends on the merchant's
   * country. `includedVerifications` is already this store's own number.
   */
  allowanceVariesByCountry?: boolean;
  /** The features this plan includes, beyond confirmation. */
  features: PlanFeature[];
  /** Own-number messages are shown as unlimited (Pro and Scale). */
  ownNumberUnlimited: boolean;
  /**
   * The price of one extra message past the allowance, in USD micro-dollars,
   * on a Shopify plan that has one. Shown on plan cards before checkout.
   */
  extraMessageRateMicros?: number;
}

export interface OnboardingBillingPlansResponseDto {
  billingManagement: BillingManagement;
  billingCheckoutMode?: 'legacy' | 'paused' | 'hosted';
  periodEnd?: string | null;
  plans: OnboardingBillingPlanDto[];
  isFreePlanClaimed: boolean;
  /** The plan the store pays for now; null while no plan is active. */
  currentPlanId: OnboardingBillingPlanId | null;
  /**
   * While the store uses the days it paid for before an uninstall: when they
   * end. Subscribing now starts Shopify's first charge then. Null otherwise.
   */
  paidThroughAt: string | null;
}

export interface SettingsResponseDto {
  state: OnboardingStateDto;
  acknowledgment?: {
    available: boolean;
    creditsPerMessage: number;
    ownNumberCreditsPerMessage?: number;
    /** One Akeed message, as money in minor units. */
    akeedMessagePriceMinor: number;
    /** One message from the merchant's own number, as money in minor units. */
    ownNumberMessagePriceMinor: number;
    previews: Record<
      TemplateLanguage,
      Record<string, { confirmed: string | null; canceled: string | null }>
    >;
  };
  /**
   * The Shipped message for the Settings preview. Present only while the
   * state carries the shipping fields (the switch is on and the store's
   * platform has a shipping source).
   */
  shipping?: {
    /** The default Shipped message per language, approved or not; null when none. */
    messages: Record<TemplateLanguage, TemplateMessageLines | null>;
    /** A sample `{{tracking}}` line per language, with a tracking number. */
    trackingSamples: Record<TemplateLanguage, string>;
  };
  /**
   * COD deposit settings. Present only while the store is offered deposits
   * (the switch is on and its platform and country have a deposit flow).
   */
  deposit?: DepositSettingsView;
  /** The store's logo and banner, and whether the banner is sent. */
  branding: MerchantBrandingDto;
  /**
   * Whether the store's plan includes each feature, and which plan to offer
   * when it doesn't. Non-Shopify stores have every feature.
   */
  planFeatures: Record<PlanFeature, PlanFeatureAccess>;
  billing: {
    plans: OnboardingBillingPlanDto[];
    isFreePlanClaimed: boolean;
    /** The plan the store pays for now; null while no plan is active. */
    currentPlanId: OnboardingBillingPlanId | null;
    /** End of the paid-through period in use; null otherwise. */
    paidThroughAt: string | null;
    usage: {
      pools?: UsagePools | null;
      used: number;
      limit: number;
      periodStart: string | null;
      periodEnd: string | null;
    };
    /** Accepted customer messages in the last 30 days (tests excluded). */
    messagesSentLast30Days: number;
    /** The same messages by the plan pool that paid for each. */
    messagesSentLast30DaysByPool: { akeed: number; ownNumber: number };
  };
  template: {
    /** Every message language, live or not, in display order. */
    languages: TemplateLanguage[];
    /**
     * The languages a store can be set to: those with an active default
     * template. Arabic and English are always here. Any other language joins
     * once the provider approved a template and staff made it the default.
     */
    liveLanguages: TemplateLanguage[];
    defaultPreviewLanguage: TemplateLanguage;
    /**
     * Style ids, as listed in `variants`. Null for a language that is not
     * live, here and in `selected`, `previews` and `messages`.
     */
    defaults: Record<TemplateLanguage, string | null>;
    selected: Record<TemplateLanguage, string | null>;
    /**
     * A live language lists the styles a merchant may choose. A language that
     * is not live lists the templates awaiting it, each with an
     * `availability`, and none of them can be chosen.
     */
    variants: Record<TemplateLanguage, TemplateStyleDto[]>;
    previews: Record<TemplateLanguage, MessageTemplatePreviewDto | null>;
    /**
     * The selected message per language as neutral lines. The
     * four-block `previews` are still returned; the frontend does not read them.
     */
    messages: Record<TemplateLanguage, TemplateMessageLines | null>;
    /**
     * The "Request a change" button label as each language sends it, for a
     * preview to add while change requests are on.
     */
    changeButtons: Record<TemplateLanguage, string>;
    /**
     * The reminder styles a merchant may choose. Present only
     * while WHATSAPP_REMINDER_TEMPLATE_ENABLED is on. `selected` is null for
     * "same as the first message".
     */
    reminder?: {
      selected: Record<TemplateLanguage, string | null>;
      variants: Record<TemplateLanguage, TemplateStyleDto[]>;
    };
    /**
     * Whether the Arabic style follows the customer's calling code.
     * Present only while WHATSAPP_ARABIC_STYLE_AUTO_ENABLED is
     * on.
     */
    arabicAuto?: { selected: boolean };
  };
}

export type MessageTemplatePreviewDto = TemplatePreview;

/**
 * One style a merchant may choose. The shape predates the registry and is
 * kept as it was, provider fields included, so the response does not change.
 */
export interface TemplateStyleDto {
  language: TemplateLanguage;
  variant: string;
  metaTemplateName: string;
  metaLanguageCode: string;
  bodyVariableMode: TemplateParameterFormat;
  bodyParameterOrder: TemplateVariableKey[];
  preview: MessageTemplatePreviewDto;
  /** The style's message as neutral lines. */
  message: TemplateMessageLines;
  /**
   * Absent on a style a merchant may choose. `in_review`: the provider has
   * not approved it yet. `not_enabled`: approved, not yet switched on.
   */
  availability?: TemplateAwaitingReason;
  /**
   * On a style a merchant may choose: whether it has a usable
   * change-request version for this store's sender.
   */
  changeRequest?: boolean;
}

/**
 * The settings fields that carry a store's style per language. A language is
 * added to the request by adding its two fields to the DTO and to this map.
 */
export const SETTINGS_TEMPLATE_FIELDS = {
  ar: { style: 'codTemplateArVariant', reminder: 'codReminderArVariant' },
  en: { style: 'codTemplateEnVariant', reminder: 'codReminderEnVariant' },
  ur: { style: 'codTemplateUrVariant', reminder: 'codReminderUrVariant' },
  es: { style: 'codTemplateEsVariant', reminder: 'codReminderEsVariant' },
  fr: { style: 'codTemplateFrVariant', reminder: 'codReminderFrVariant' },
  tr: { style: 'codTemplateTrVariant', reminder: 'codReminderTrVariant' },
} as const satisfies Record<
  TemplateLanguage,
  {
    style: keyof UpdateOnboardingSettingsDto;
    reminder: keyof UpdateOnboardingSettingsDto;
  }
>;

export class OnboardingBillingRequestDto {
  @IsString()
  @IsIn(ONBOARDING_BILLING_PLAN_IDS)
  planId!: OnboardingBillingPlanId;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  host?: string;

  /** Buy the active paid plan again to start a fresh period now. */
  @IsOptional()
  @IsBoolean()
  renew?: boolean;
}
