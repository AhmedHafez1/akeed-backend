import {
  pgTable,
  unique,
  pgPolicy,
  check,
  uuid,
  text,
  varchar,
  timestamp,
  index,
  foreignKey,
  boolean,
  jsonb,
  numeric,
  integer,
  date,
  pgEnum,
  pgSchema,
  uniqueIndex,
  char,
  primaryKey,
  bigint,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AnnouncementEmail } from '../../shared/tips-campaigns/announcement-email.policy';
import type { TipsSecondaryAction } from '../../shared/tips-campaigns/tips-campaign.types';
import type { EmailMessage } from '../../shared/ports/email.port';
import type { SenderAlertKind } from '../../shared/notifications/sender-alert.policy';
import type { SelectedCodTemplate } from '../../shared/messaging/cod-template-selector';
import type { SenderFailure } from '../../shared/ports/sender-recovery.port';
import type {
  DepositAmountType,
  DepositRequestFailure,
  DepositState,
  DepositStoreSyncState,
  DepositStoreTag,
  DepositVoidReason,
} from '../../shared/deposits/deposit.types';
import type { OrderLineItem } from '../../shared/interfaces/order.interface';
import type {
  UsageAlertEmailStatus,
  UsageAlertKind,
  UsageAlertLevel,
} from '../../shared/billing/usage-alert.policy';
import type { BillingPool } from '../../shared/billing/own-number-billing.policy';
import type {
  ShopifyOverageAuthorizationStatus,
  ShopifyOverageChargeStatus,
  ShopifyOverageReportStatus,
} from '../../shared/billing/overage.policy';
import type {
  TemplateHeaderFormat,
  TemplateLanguage,
  TemplateParameterFormat,
  TemplatePreview,
  TemplatePurpose,
  TemplateVariableKey,
} from '../../shared/messaging/template-registry.types';
import type {
  AutoCancelEvent,
  AutoCancelStatus,
} from '../../shared/verification/auto-cancel.policy';
import type {
  MessageTextPurpose,
  ServiceMessageKind,
  ServiceMessageSkipReason,
  ServiceMessageState,
} from '../../shared/messaging/message-texts.types';
import type {
  ReviewPromptActorType,
  ReviewPromptClosedAction,
  ReviewPromptEvent,
  ReviewPromptRequestStatus,
  ReviewPromptState,
  ReviewRequestCode,
} from '../../shared/review-prompt/review-prompt.types';
import type { InterfaceLocale } from '../../shared/i18n/interface-locales';
import type {
  ShippingCustomerReply,
  ShippingFailureReason,
  ShippingNotificationStatus,
  ShippingStage,
  ShippingTrackingLinkKind,
  ShippingTrigger,
} from '../../shared/shipping/shipping-notification.types';
import type {
  ChangeRequestActorKind,
  ChangeRequestEffectKind,
  ChangeRequestEffectStatus,
  ChangeRequestEvent,
  ChangeRequestResolution,
  ChangeRequestStatus,
  ReconfirmationState,
} from '../../shared/verification/change-request.policy';
import type {
  TipsAudienceFilters,
  TipsCampaignStatus,
  TipsCampaignType,
  TipsTargetingMode,
} from '../../shared/tips-campaigns/tips-campaign.types';

export const verificationStatus = pgEnum('verification_status', [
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
]);

export const verificationDispatchKind = pgEnum('verification_dispatch_kind', [
  'change_acknowledgment',
  'initial',
  'follow_up',
  'legacy_unknown',
  'acknowledgment',
  'shipping_shipped',
  'shipping_acknowledgment',
  'deposit_request',
  'deposit_reply',
  'order_edit_link',
  'merchant_reply',
]);

export const verificationDispatchState = pgEnum('verification_dispatch_state', [
  'ready',
  'sending',
  'accepted',
  'rejected',
  'outcome_unknown',
]);

export const integrationDefaultLanguage = pgEnum(
  'integration_default_language',
  ['en', 'ar', 'auto', 'ur', 'es', 'fr', 'tr', 'storefront'],
);

export const integrationOnboardingStatus = pgEnum(
  'integration_onboarding_status',
  ['pending', 'completed'],
);

export const integrationBillingPlanId = pgEnum('integration_billing_plan_id', [
  'starter',
  'lite',
  'basic',
  'pro',
  'business',
]);

// Reference to Supabase auth.users table (managed by Supabase Auth)
export const authSchema = pgSchema('auth');
export const users = authSchema.table('users', {
  id: uuid('id').primaryKey(),
});

export const organizations = pgTable(
  'organizations',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    name: text().notNull(),
    slug: text().notNull(),
    planType: text('plan_type').default('free'),
    waPhoneNumberId: text('wa_phone_number_id'),
    waBusinessAccountId: text('wa_business_account_id'),
    waAccessToken: text('wa_access_token'),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    unique('organizations_slug_key').on(table.slug),
    pgPolicy('Owners update organizations', {
      as: 'permissive',
      for: 'update',
      to: ['authenticated'],
      using: sql`(id IN ( SELECT memberships.org_id
   FROM memberships
  WHERE ((memberships.user_id = auth.uid()) AND (memberships.role = 'owner'::text))))`,
      withCheck: sql`(id IN ( SELECT memberships.org_id
   FROM memberships
  WHERE ((memberships.user_id = auth.uid()) AND (memberships.role = 'owner'::text))))`,
    }),
    pgPolicy('Users see their organizations', {
      as: 'permissive',
      for: 'select',
      to: ['authenticated'],
      using: sql`(id = get_user_org_id())`,
    }),
    check(
      'organizations_plan_type_check',
      sql`plan_type = ANY (ARRAY['free'::text, 'pro'::text, 'enterprise'::text])`,
    ),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text().default('owner'),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    index('idx_memberships_org_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_memberships_user_id').using(
      'btree',
      table.userId.asc().nullsLast().op('uuid_ops'),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'memberships_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'memberships_user_id_fkey',
    }).onDelete('cascade'),
    unique('memberships_org_id_user_id_key').on(table.orgId, table.userId),
    pgPolicy('Owners manage memberships', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id IN ( SELECT memberships_1.org_id
   FROM memberships memberships_1
  WHERE ((memberships_1.user_id = auth.uid()) AND (memberships_1.role = 'owner'::text))))`,
      withCheck: sql`(org_id IN ( SELECT memberships_1.org_id
   FROM memberships memberships_1
  WHERE ((memberships_1.user_id = auth.uid()) AND (memberships_1.role = 'owner'::text))))`,
    }),
    pgPolicy('Users see own memberships', {
      as: 'permissive',
      for: 'select',
      to: ['authenticated'],
      using: sql`(user_id = auth.uid())`,
    }),
    check(
      'memberships_role_check',
      sql`role = ANY (ARRAY['owner'::text, 'admin'::text, 'viewer'::text])`,
    ),
  ],
);

/**
 * The WhatsApp template registry: one row per template and
 * language. The provider-side columns (`metaTemplateId`, `reviewStatus`,
 * `category`, `quality`, `componentsSnapshot`, `lastSyncedAt`) are
 * environment data filled by sync, never by a migration.
 */
export const whatsappTemplates = pgTable(
  'whatsapp_templates',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    key: text('key').notNull(),
    purpose: text('purpose').$type<TemplatePurpose>().notNull(),
    language: text('language').$type<TemplateLanguage>().notNull(),
    style: text('style').notNull(),
    metaTemplateName: text('meta_template_name').notNull(),
    metaLanguageCode: text('meta_language_code').notNull(),
    parameterFormat: text('parameter_format')
      .$type<TemplateParameterFormat>()
      .notNull(),
    variableMapping: jsonb('variable_mapping')
      .$type<
        Array<{ key: TemplateVariableKey; name?: string; position?: number }>
      >()
      .notNull(),
    preview: jsonb('preview').$type<TemplatePreview>().notNull(),
    componentsSnapshot: jsonb('components_snapshot'),
    metaTemplateId: text('meta_template_id'),
    reviewStatus: text('review_status'),
    category: text('category'),
    quality: text('quality'),
    isActive: boolean('is_active').default(true).notNull(),
    isDefault: boolean('is_default').default(false).notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    lastSyncedAt: timestamp('last_synced_at', {
      withTimezone: true,
      mode: 'string',
    }),
    pendingCategory: text('pending_category'),
    statusEventAt: timestamp('status_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    qualityEventAt: timestamp('quality_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    categoryEventAt: timestamp('category_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    componentsDriftAt: timestamp('components_drift_at', {
      withTimezone: true,
      mode: 'string',
    }),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'string' }),
    rejectionReason: text('rejection_reason'),
    // 'image' marks a twin of the text template `imageTwinOfKey` names: the
    // same body and buttons with an image header. Selection reads only 'none'.
    headerFormat: text('header_format')
      .$type<TemplateHeaderFormat>()
      .default('none')
      .notNull(),
    imageTwinOfKey: text('image_twin_of_key'),
    changeRequestOfKey: text('change_request_of_key'),
  },
  (table) => [
    unique('whatsapp_templates_key_key').on(table.key),
    unique('whatsapp_templates_purpose_language_style_key').on(
      table.purpose,
      table.language,
      table.style,
    ),
    uniqueIndex('whatsapp_templates_one_default_per_purpose_language_idx')
      .on(table.purpose, table.language)
      .where(sql`${table.isDefault}`),
    check(
      'whatsapp_templates_purpose_check',
      sql`${table.purpose} IN ('cod_confirmation', 'cod_reminder', 'shipping_shipped')`,
    ),
    check(
      'whatsapp_templates_language_check',
      sql`${table.language} IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    check(
      'whatsapp_templates_parameter_format_check',
      sql`${table.parameterFormat} IN ('named', 'positional')`,
    ),
    check(
      'whatsapp_templates_default_is_active_check',
      sql`NOT ${table.isDefault} OR ${table.isActive}`,
    ),
    check(
      'whatsapp_templates_header_format_check',
      sql`(${table.headerFormat} = 'none' AND ${table.imageTwinOfKey} IS NULL) OR (${table.headerFormat} = 'image' AND ${table.imageTwinOfKey} IS NOT NULL AND ${table.isDefault} = false)`,
    ),
    foreignKey({
      columns: [table.imageTwinOfKey],
      foreignColumns: [table.key],
      name: 'whatsapp_templates_image_twin_of_key_fkey',
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
    uniqueIndex('whatsapp_templates_one_image_twin_idx')
      .on(table.imageTwinOfKey)
      .where(sql`${table.imageTwinOfKey} IS NOT NULL`),
    pgPolicy('Service role manages whatsapp templates', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * What an operator writes before and after a template exists at the provider.
 * `body` uses Akeed's own placeholders (`{{customer}}`); the
 * provider's syntax is built in its adapter. `templateId` is set only once the
 * provider has confirmed the template, which is when its registry row is
 * inserted.
 */
export const whatsappTemplateDrafts = pgTable(
  'whatsapp_template_drafts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    key: text('key').notNull(),
    purpose: text('purpose').$type<TemplatePurpose>().notNull(),
    language: text('language').$type<TemplateLanguage>().notNull(),
    style: text('style').notNull(),
    version: integer('version').notNull(),
    metaTemplateName: text('meta_template_name').notNull(),
    metaLanguageCode: text('meta_language_code').notNull(),
    parameterFormat: text('parameter_format')
      .$type<TemplateParameterFormat>()
      .notNull(),
    category: text('category').notNull(),
    body: text('body').notNull(),
    confirmLabel: text('confirm_label').notNull(),
    cancelLabel: text('cancel_label').notNull(),
    changeLabel: text('change_label'),
    /** The Shipped message's Track order link button label. */
    linkLabel: text('link_label'),
    changeRequestOfKey: text('change_request_of_key'),
    samples: jsonb('samples')
      .$type<Partial<Record<TemplateVariableKey, string>>>()
      .default({})
      .notNull(),
    state: text('state')
      .$type<'draft' | 'submitting' | 'submit_unknown' | 'submitted'>()
      .default('draft')
      .notNull(),
    stateChangedAt: timestamp('state_changed_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    lastErrorCode: text('last_error_code'),
    lastProviderReference: text('last_provider_reference'),
    templateId: uuid('template_id').references(() => whatsappTemplates.id, {
      onDelete: 'set null',
    }),
    createdBy: uuid('created_by').notNull(),
    updatedBy: uuid('updated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('whatsapp_template_drafts_key_key').on(table.key),
    unique('whatsapp_template_drafts_provider_identity_key').on(
      table.metaTemplateName,
      table.metaLanguageCode,
    ),
    index('idx_whatsapp_template_drafts_template').on(table.templateId),
    check(
      'whatsapp_template_drafts_purpose_check',
      sql`${table.purpose} IN ('cod_confirmation', 'cod_reminder', 'shipping_shipped')`,
    ),
    check(
      'whatsapp_template_drafts_language_check',
      sql`${table.language} IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    check('whatsapp_template_drafts_version_check', sql`${table.version} >= 1`),
    check(
      'whatsapp_template_drafts_link_label_check',
      sql`${table.linkLabel} IS NULL OR char_length(${table.linkLabel}) BETWEEN 1 AND 25`,
    ),
    check(
      'whatsapp_template_drafts_parameter_format_check',
      sql`${table.parameterFormat} IN ('named', 'positional')`,
    ),
    check(
      'whatsapp_template_drafts_state_check',
      sql`${table.state} IN ('draft', 'submitting', 'submit_unknown', 'submitted')`,
    ),
    check(
      'whatsapp_template_drafts_submitted_has_template_check',
      sql`${table.state} <> 'submitted' OR ${table.templateId} IS NOT NULL`,
    ),
    pgPolicy('Service role manages whatsapp template drafts', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Every edit sent to the provider for a template. Akeed counts an
 * approved template's edits from these rows; `unknown` counts, `refused` does
 * not.
 */
export const whatsappTemplateEdits = pgTable(
  'whatsapp_template_edits',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    templateId: uuid('template_id')
      .notNull()
      .references(() => whatsappTemplates.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').notNull(),
    requestedAt: timestamp('requested_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    outcome: text('outcome')
      .$type<'applied' | 'refused' | 'unknown'>()
      .default('unknown')
      .notNull(),
    providerReference: text('provider_reference'),
  },
  (table) => [
    index('idx_whatsapp_template_edits_template_requested').on(
      table.templateId,
      table.requestedAt,
    ),
    check(
      'whatsapp_template_edits_outcome_check',
      sql`${table.outcome} IN ('applied', 'refused', 'unknown')`,
    ),
    pgPolicy('Service role manages whatsapp template edits', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Every template notification received from the provider, applied
 * or not. `identity_key` makes a redelivery a no-op. `outcome` says what
 * happened to it: `applied`, `stale` (older than the state already applied),
 * `conflict` (same second, different value), `unregistered` (no registry row).
 */
export const whatsappTemplateEvents = pgTable(
  'whatsapp_template_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    templateId: uuid('template_id').references(() => whatsappTemplates.id, {
      onDelete: 'set null',
    }),
    field: text('field').$type<'status' | 'quality' | 'category'>().notNull(),
    identityKey: text('identity_key').notNull(),
    providerTemplateName: text('provider_template_name').notNull(),
    providerLanguageCode: text('provider_language_code').notNull(),
    providerTemplateId: text('provider_template_id'),
    occurredAt: timestamp('occurred_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    neutralValue: jsonb('neutral_value')
      .$type<Record<string, string | null>>()
      .notNull(),
    outcome: text('outcome')
      .$type<'applied' | 'stale' | 'conflict' | 'unregistered'>()
      .notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('whatsapp_template_events_identity_key_key').on(table.identityKey),
    index('idx_whatsapp_template_events_template_occurred').on(
      table.templateId,
      table.occurredAt,
    ),
    check(
      'whatsapp_template_events_field_check',
      sql`${table.field} IN ('status', 'quality', 'category')`,
    ),
    check(
      'whatsapp_template_events_outcome_check',
      sql`${table.outcome} IN ('applied', 'stale', 'conflict', 'unregistered')`,
    ),
    pgPolicy('Service role manages whatsapp template events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * One run of the template sync. At most one run is `running` at a
 * time across every instance. A failed run changed no registry row; its
 * `error_code` is neutral and never carries the provider's text.
 */
export const whatsappTemplateSyncRuns = pgTable(
  'whatsapp_template_sync_runs',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    trigger: text('trigger')
      .$type<'scheduled' | 'manual' | 'webhook'>()
      .notNull(),
    requestedBy: uuid('requested_by'),
    status: text('status')
      .$type<'running' | 'succeeded' | 'failed'>()
      .default('running')
      .notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp('finished_at', {
      withTimezone: true,
      mode: 'string',
    }),
    providerTemplateCount: integer('provider_template_count'),
    updatedCount: integer('updated_count'),
    unchangedCount: integer('unchanged_count'),
    missingKeys: jsonb('missing_keys').$type<string[]>(),
    unknownAtProvider: jsonb('unknown_at_provider').$type<
      { templateName: string; languageCode: string }[]
    >(),
    errorCode: text('error_code'),
  },
  (table) => [
    uniqueIndex('whatsapp_template_sync_runs_one_running_idx')
      .on(table.status)
      .where(sql`${table.status} = 'running'`),
    index('idx_whatsapp_template_sync_runs_started_at').on(table.startedAt),
    check(
      'whatsapp_template_sync_runs_trigger_check',
      sql`${table.trigger} IN ('scheduled', 'manual', 'webhook')`,
    ),
    check(
      'whatsapp_template_sync_runs_status_check',
      sql`${table.status} IN ('running', 'succeeded', 'failed')`,
    ),
    pgPolicy('Service role manages whatsapp template sync runs', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const integrations = pgTable(
  'integrations',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    platformType: text('platform_type').notNull(),
    platformStoreUrl: text('platform_store_url').notNull(),
    accessToken: text('access_token'),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    webhookSecret: text('webhook_secret'),
    isActive: boolean('is_active').default(true),
    lastSyncedAt: timestamp('last_synced_at', {
      withTimezone: true,
      mode: 'string',
    }),
    metadata: jsonb().default({}),
    storeName: varchar('store_name', { length: 255 }),
    defaultLanguage: integrationDefaultLanguage('default_language')
      .default('auto')
      .notNull(),
    codTemplateArVariant: text('cod_template_ar_variant')
      .default('standard')
      .notNull(),
    codTemplateEnVariant: text('cod_template_en_variant')
      .default('friendly')
      .notNull(),
    // Registry keys of the chosen styles. The two variant columns
    // above are still written with them until a later migration drops them.
    codTemplateArKey: text('cod_template_ar_key'),
    codTemplateEnKey: text('cod_template_en_key'),
    // The reminder each language sends. NULL sends the first-send
    // template, as before. Read only with WHATSAPP_REMINDER_TEMPLATE_ENABLED.
    codReminderArKey: text('cod_reminder_ar_key'),
    codReminderEnKey: text('cod_reminder_en_key'),
    // Urdu, Spanish, French and Turkish: the first message and the reminder.
    // They have no old variant column.
    codTemplateUrKey: text('cod_template_ur_key'),
    codTemplateEsKey: text('cod_template_es_key'),
    codTemplateFrKey: text('cod_template_fr_key'),
    codTemplateTrKey: text('cod_template_tr_key'),
    codReminderUrKey: text('cod_reminder_ur_key'),
    codReminderEsKey: text('cod_reminder_es_key'),
    codReminderFrKey: text('cod_reminder_fr_key'),
    codReminderTrKey: text('cod_reminder_tr_key'),
    acknowledgmentEnabled: boolean('acknowledgment_enabled')
      .default(false)
      .notNull(),
    acknowledgmentEnabledAt: timestamp('acknowledgment_enabled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // The store chose `auto` as its Arabic style.
    codTemplateArAuto: boolean('cod_template_ar_auto').default(false).notNull(),
    shippingCurrency: text('shipping_currency').default('USD').notNull(),
    avgShippingCost: numeric('avg_shipping_cost', { precision: 10, scale: 2 })
      .default('3')
      .notNull(),
    // What one refused COD order costs the store, as the merchant set it on
    // the money saved card; empty means the default for its order currency.
    refusedOrderCost: numeric('refused_order_cost', {
      precision: 12,
      scale: 3,
    }),
    refusedOrderCostCurrency: text('refused_order_cost_currency'),
    isAutoVerifyEnabled: boolean('is_auto_verify_enabled')
      .default(true)
      .notNull(),
    assumeCodWhenPaymentMissing: boolean('assume_cod_when_payment_missing')
      .default(false)
      .notNull(),
    onboardingStatus: integrationOnboardingStatus('onboarding_status')
      .default('pending')
      .notNull(),
    billingPlanId: integrationBillingPlanId('billing_plan_id'),
    pendingBillingPlanId: integrationBillingPlanId('pending_billing_plan_id'),
    /**
     * Plan features a Shopify Starter store had switched on when plan locks
     * started; it keeps them while it stays on Starter.
     */
    legacyPlanFeatures: text('legacy_plan_features')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    shopifySubscriptionId: text('shopify_subscription_id'),
    shopifyShopGid: text('shopify_shop_gid'),
    shopifyHostedBilling: boolean('shopify_hosted_billing')
      .default(false)
      .notNull(),
    shopifyHostedCheckoutPending: boolean('shopify_hosted_checkout_pending')
      .default(false)
      .notNull(),
    shopifyHostedPlanHandle: text('shopify_hosted_plan_handle'),
    // Shopify lists the `extra-message` usage meter on the active hosted
    // subscription, so extra messages can be billed.
    shopifyHostedUsageMetered: boolean('shopify_hosted_usage_metered')
      .default(false)
      .notNull(),
    shopifyHostedCycleStartAt: timestamp('shopify_hosted_cycle_start_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shopifyHostedCycleEndAt: timestamp('shopify_hosted_cycle_end_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shopifyHostedTrialEndsAt: timestamp('shopify_hosted_trial_ends_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shopifyHostedPendingPlanHandle: text('shopify_hosted_pending_plan_handle'),
    shopifyHostedPendingAt: timestamp('shopify_hosted_pending_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shopifyHostedCancelAt: timestamp('shopify_hosted_cancel_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shopifyHostedObservedAt: timestamp('shopify_hosted_observed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    billingStatus: text('billing_status'),
    billingInitiatedAt: timestamp('billing_initiated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    billingActivatedAt: timestamp('billing_activated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    billingCanceledAt: timestamp('billing_canceled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    billingStatusUpdatedAt: timestamp('billing_status_updated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    followUpEnabled: boolean('follow_up_enabled').default(true).notNull(),
    followUpDelayMinutes: integer('follow_up_delay_minutes')
      .default(120)
      .notNull(),
    escalationEnabled: boolean('escalation_enabled').default(true).notNull(),
    escalationDelayMinutes: integer('escalation_delay_minutes')
      .default(840)
      .notNull(),
    quietHoursEnabled: boolean('quiet_hours_enabled').default(false).notNull(),
    quietHoursStart: text('quiet_hours_start').default('22:00'),
    quietHoursEnd: text('quiet_hours_end').default('09:00'),
    timezone: text('timezone').default('Asia/Riyadh').notNull(),
    sendDelayMinutes: integer('send_delay_minutes').default(0).notNull(),
    // Cancel an order in its store when it reaches `no_reply` and every
    // safety rule holds. Restock and customer notice apply where the store
    // lets Akeed choose them (Shopify).
    autoCancelEnabled: boolean('auto_cancel_enabled').default(false).notNull(),
    customerCancellationMode: text('customer_cancellation_mode')
      .$type<
        import('../../shared/verification/customer-cancellation').CustomerCancellationMode
      >()
      .default('tag_order')
      .notNull(),
    customerCancellationRevision: integer('customer_cancellation_revision')
      .default(0)
      .notNull(),
    autoCancelRestock: boolean('auto_cancel_restock').default(true).notNull(),
    autoCancelNotifyCustomer: boolean('auto_cancel_notify_customer')
      .default(false)
      .notNull(),
    // The merchant's opt-in to the "Request a change" button. Decides only
    // what future messages carry: buttons already sent stay valid.
    changeRequestsEnabled: boolean('change_requests_enabled')
      .default(false)
      .notNull(),
    automaticOrderEditsEnabled: boolean('automatic_order_edits_enabled')
      .default(false)
      .notNull(),
    // Shipping notifications: the merchant's opt-in, whether a store
    // fulfillment counts as shipped, and the order tags that also do.
    shippingNotificationsEnabled: boolean('shipping_notifications_enabled')
      .default(false)
      .notNull(),
    shippingFulfillmentTriggerEnabled: boolean(
      'shipping_fulfillment_trigger_enabled',
    )
      .default(true)
      .notNull(),
    shippingTags: text('shipping_tags')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    countryCode: varchar('country_code', { length: 2 }),
    shopTimezone: text('shop_timezone'),
    merchantWhatsappPhone: text('merchant_whatsapp_phone'),
    // ISO-2 country the Basic plan allowance is based on. Stamped once from
    // the merchant's WhatsApp number (else the shop country) and never
    // rewritten, so editing the number later does not change the allowance.
    allowanceCountryCode: varchar('allowance_country_code', { length: 2 }),
    shopPhone: text('shop_phone'),
    // Staff-only: the store's orders never count in other stores' customer
    // history. Never merchant-editable and never in an API response.
    networkExcluded: boolean('network_excluded').default(false).notNull(),
    // The shop's email read from Shopify, where usage alerts go for an
    // embedded store. NULL until the shop profile is read again.
    notificationEmail: text('notification_email'),
    // The merchant's logo and the 1200x628 banner built from it, both public
    // https URLs. The banner is the image header unless staff switched
    // `logoHeaderEnabled` off for the store.
    logoUrl: text('logo_url'),
    logoBannerUrl: text('logo_banner_url'),
    logoUpdatedAt: timestamp('logo_updated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    logoHeaderEnabled: boolean('logo_header_enabled').default(true).notNull(),
    // When the store last uninstalled. Set by app/uninstalled, cleared by a
    // reinstall; the uninstall-retention job deletes the store's data once
    // this is SHOPIFY_UNINSTALL_DATA_RETENTION_MS old.
    uninstalledAt: timestamp('uninstalled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // End of the period a paid store had paid for when it uninstalled. While
    // in the future, a reinstall resumes that plan as `paid_through`. Set once
    // per paid period at uninstall, never moved by a reinstall.
    paidThroughAt: timestamp('paid_through_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    index('idx_integrations_uninstalled_due')
      .on(table.uninstalledAt)
      .where(
        sql`${table.isActive} = false AND ${table.uninstalledAt} IS NOT NULL`,
      ),
    index('idx_integrations_org_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_integrations_platform').using(
      'btree',
      table.platformType.asc().nullsLast().op('bool_ops'),
      table.isActive.asc().nullsLast().op('bool_ops'),
    ),
    index('idx_integrations_billing_status').using(
      'btree',
      table.billingStatus.asc().nullsLast().op('text_ops'),
    ),
    uniqueIndex('integrations_one_active_source_per_org_idx')
      .on(table.orgId)
      .where(sql`${table.isActive} = true`),
    index('idx_integrations_shopify_subscription_id').using(
      'btree',
      table.shopifySubscriptionId.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'integrations_org_id_fkey',
    }).onDelete('cascade'),
    unique('integrations_platform_type_platform_store_url_key').on(
      table.platformType,
      table.platformStoreUrl,
    ),
    unique('integrations_id_org_id_key').on(table.id, table.orgId),
    check(
      'integrations_shipping_tags_count_check',
      sql`cardinality(${table.shippingTags}) <= 10`,
    ),
    check(
      'integrations_refused_order_cost_check',
      sql`(${table.refusedOrderCost} IS NULL AND ${table.refusedOrderCostCurrency} IS NULL) OR (${table.refusedOrderCost} > 0 AND ${table.refusedOrderCost} <= 1000000 AND ${table.refusedOrderCostCurrency} IS NOT NULL AND ${table.refusedOrderCostCurrency} ~ '^[A-Z]{3}$')`,
    ),
    foreignKey({
      columns: [table.codTemplateArKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_ar_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codTemplateEnKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_en_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderArKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_ar_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderEnKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_en_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codTemplateUrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_ur_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codTemplateEsKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_es_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codTemplateFrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_fr_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codTemplateTrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_template_tr_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderUrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_ur_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderEsKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_es_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderFrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_fr_key_fkey',
    }).onUpdate('cascade'),
    foreignKey({
      columns: [table.codReminderTrKey],
      foreignColumns: [whatsappTemplates.key],
      name: 'integrations_cod_reminder_tr_key_fkey',
    }).onUpdate('cascade'),
    pgPolicy('Multi-tenant integrations', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
    check(
      'integrations_platform_type_check',
      sql`platform_type = ANY (ARRAY['shopify'::text, 'salla'::text, 'zid'::text, 'woocommerce'::text, 'standalone'::text, 'easyorders'::text])`,
    ),
    check(
      'integrations_cod_template_ar_variant_check',
      sql`cod_template_ar_variant = ANY (ARRAY['standard'::text, 'egyptian'::text, 'gulf'::text, 'short'::text])`,
    ),
    check(
      'integrations_cod_template_en_variant_check',
      sql`cod_template_en_variant = ANY (ARRAY['friendly'::text, 'professional'::text, 'direct'::text, 'short'::text])`,
    ),
  ],
);

export const integrationMonthlyUsage = pgTable(
  'integration_monthly_usage',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    periodStart: date('period_start', { mode: 'string' }).notNull(),
    includedLimit: integer('included_limit').notNull(),
    consumedCount: integer('consumed_count').default(0).notNull(),
    blockedCount: integer('blocked_count').default(0).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    // Messages sent from the merchant's own number. Its limit is derived from
    // `included_limit` and the plan's own-number multiplier, never stored.
    ownNumberConsumed: integer('own_number_consumed').default(0).notNull(),
    // Extra messages past `included_limit` (Shopify overage), reserved or
    // settled, and their amount in USD micro-dollars against the cap.
    overageConsumed: integer('overage_consumed').default(0).notNull(),
    overageMicros: bigint('overage_micros', { mode: 'number' })
      .default(0)
      .notNull(),
  },
  (table) => [
    check(
      'integration_monthly_usage_overage_check',
      sql`${table.overageConsumed} >= 0 AND ${table.overageMicros} >= 0`,
    ),
    index('idx_integration_monthly_usage_org_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_integration_monthly_usage_integration_id').using(
      'btree',
      table.integrationId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_integration_monthly_usage_period_start').using(
      'btree',
      table.periodStart.asc().nullsLast().op('date_ops'),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'integration_monthly_usage_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'integration_monthly_usage_integration_id_fkey',
    }),
    unique('integration_monthly_usage_integration_id_period_start_key').on(
      table.integrationId,
      table.periodStart,
    ),
    pgPolicy('Service role updates integration monthly usage', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('Multi-tenant integration monthly usage', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
    check(
      'integration_monthly_usage_included_limit_check',
      sql`included_limit > 0`,
    ),
    check(
      'integration_monthly_usage_consumed_count_check',
      sql`consumed_count >= 0`,
    ),
    check(
      'integration_monthly_usage_blocked_count_check',
      sql`blocked_count >= 0`,
    ),
  ],
);

export const billingFreePlanClaims = pgTable(
  'billing_free_plan_claims',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    // Nullable so the claim outlives shop/redact: the row keeps only the store
    // identity, which is what stops the free plan being claimed twice.
    orgId: uuid('org_id'),
    platformType: text('platform_type').notNull(),
    shopDomain: text('shop_domain').notNull(),
    // Keyed hash of the merchant's WhatsApp number, never the number: one
    // number gets one free plan, and the row must hold no personal data.
    phoneHash: text('phone_hash'),
    claimedAt: timestamp('claimed_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    index('idx_billing_free_plan_claims_org_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_billing_free_plan_claims_shop_domain').using(
      'btree',
      table.shopDomain.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'billing_free_plan_claims_org_id_fkey',
    }).onDelete('set null'),
    unique('billing_free_plan_claims_platform_shop_key').on(
      table.platformType,
      table.shopDomain,
    ),
    uniqueIndex('billing_free_plan_claims_phone_hash_key')
      .using('btree', table.phoneHash.asc().nullsLast().op('text_ops'))
      .where(sql`(phone_hash IS NOT NULL)`),
    pgPolicy('Service role manages free plan claims', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('Multi-tenant free plan claims', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
    check(
      'billing_free_plan_claims_platform_type_check',
      sql`platform_type = ANY (ARRAY['shopify'::text, 'salla'::text, 'zid'::text, 'woocommerce'::text, 'standalone'::text, 'easyorders'::text])`,
    ),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    externalOrderId: text('external_order_id').notNull(),
    orderNumber: text('order_number'),
    customerPhone: text('customer_phone').notNull(),
    customerName: text('customer_name'),
    customerEmail: text('customer_email'),
    totalPrice: numeric('total_price'),
    currency: text().default('SAR'),
    paymentMethod: text('payment_method'),
    rawPayload: jsonb('raw_payload'),
    // What a detailed confirmation message shows (migration 0063). NULL for a
    // source that does not deliver them and for every order stored before.
    lineItems: jsonb('line_items').$type<OrderLineItem[]>(),
    shippingRegion: text('shipping_region'),
    shippingAddress: text('shipping_address'),
    // The country of the customer's phone (migration 0072), set at ingest.
    customerCountry: varchar('customer_country', { length: 2 }),
    // The order reference exactly as the merchant's server sent it to the
    // order API (migration 0111), before it was normalized into
    // `externalOrderId`. Returned in outbound webhooks; NULL for other channels.
    sourceReference: text('source_reference'),
    // The language tag the order was placed in (migration 0100), as the store
    // sent it. NULL for a source that does not send one.
    customerLanguage: varchar('customer_language', { length: 35 }),
    isTest: boolean('is_test').default(false).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    check(
      'orders_total_price_precision_check',
      sql`abs(${table.totalPrice}) < 10000000000 AND scale(${table.totalPrice}) <= CASE WHEN ${table.currency} = 'LYD' THEN 3 ELSE 2 END`,
    ),
    index('idx_orders_org_created_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
      table.id.desc().nullsFirst().op('uuid_ops'),
    ),
    index('idx_orders_external_id').using(
      'btree',
      table.externalOrderId.asc().nullsLast().op('text_ops'),
    ),
    index('idx_orders_phone').using(
      'btree',
      table.customerPhone.asc().nullsLast().op('text_ops'),
    ),
    index('idx_orders_org_order_number').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.orderNumber.asc().nullsLast().op('text_ops'),
    ),
    // A store's recent orders for one phone: the duplicate-order check.
    index('idx_orders_integration_phone_created')
      .using(
        'btree',
        table.integrationId.asc().nullsLast().op('uuid_ops'),
        table.customerPhone.asc().nullsLast().op('text_ops'),
        table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
      )
      .where(sql`(is_test = false)`),
    index('idx_orders_integration_customer_country')
      .using(
        'btree',
        table.integrationId.asc().nullsLast().op('uuid_ops'),
        table.customerCountry.asc().nullsLast().op('text_ops'),
      )
      .where(sql`(is_test = false)`),
    check(
      'orders_customer_country_check',
      sql`customer_country ~ '^[A-Z]{2}$'`,
    ),
    check(
      'orders_customer_language_check',
      sql`customer_language ~ '^[a-z]{2,3}([-_][a-z0-9]{1,8})*$'`,
    ),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'orders_integration_id_fkey',
    }),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'orders_org_id_fkey',
    }).onDelete('cascade'),
    unique('unique_external_order_per_integration').on(
      table.integrationId,
      table.externalOrderId,
    ),
    unique('orders_id_org_id_key').on(table.id, table.orgId),
    pgPolicy('Service role inserts orders', {
      as: 'permissive',
      for: 'insert',
      to: ['service_role'],
      withCheck: sql`true`,
    }),
    pgPolicy('Multi-tenant orders', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
);

export const verifications = pgTable(
  'verifications',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    orderId: uuid('order_id').notNull(),
    status: verificationStatus().default('pending').notNull(),
    waMessageId: text('wa_message_id'),
    // The template and language code of the message `wa_message_id` points
    // at, written with it on acceptance. NULL until a send is accepted.
    templateName: text('template_name'),
    languageCode: text('language_code'),
    attempts: integer().default(0),
    lastSentAt: timestamp('last_sent_at', {
      withTimezone: true,
      mode: 'string',
    }),
    nextRetryAt: timestamp('next_retry_at', {
      withTimezone: true,
      mode: 'string',
    }),
    confirmedAt: timestamp('confirmed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    canceledAt: timestamp('canceled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    deliveredAt: timestamp('delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    readAt: timestamp('read_at', {
      withTimezone: true,
      mode: 'string',
    }),
    expiredAt: timestamp('expired_at', { withTimezone: true, mode: 'string' }),
    followUpSentAt: timestamp('follow_up_sent_at', {
      withTimezone: true,
      mode: 'string',
    }),
    noReplyAt: timestamp('no_reply_at', {
      withTimezone: true,
      mode: 'string',
    }),
    followUpAttempts: integer('follow_up_attempts').default(0).notNull(),
    // When the provider first reported the customer number undeliverable
    // (status `no_whatsapp`), and the provider's error code for that report.
    noWhatsappAt: timestamp('no_whatsapp_at', {
      withTimezone: true,
      mode: 'string',
    }),
    deliveryErrorCode: text('delivery_error_code'),
    customerActionAt: timestamp('customer_action_at', {
      withTimezone: true,
      mode: 'string',
    }),
    customerActionEventId: text('customer_action_event_id'),
    merchantCanceledAt: timestamp('merchant_canceled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    cancellationSource: text('cancellation_source'),
    confirmationSource: text('confirmation_source'),
    // The latest message received from the customer's number for this
    // order, whatever it said. Any message stops the automatic cancellation.
    customerLastMessageAt: timestamp('customer_last_message_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // The merchant kept this order out of the automatic cancellation.
    autoCancelExcludedAt: timestamp('auto_cancel_excluded_at', {
      withTimezone: true,
      mode: 'string',
    }),
    autoCancelExcludedBy: uuid('auto_cancel_excluded_by'),
    // Which confirmation message set is current. An updated confirmation
    // moves the order to the next cycle and retires the earlier buttons.
    confirmationCycle: integer('confirmation_cycle').default(1).notNull(),
    customerOrderEditClaimId: uuid('customer_order_edit_claim_id'),
    // The earlier order of the same store this one was held as a possible
    // duplicate of (status `on_hold`). Kept after the merchant decides.
    duplicateOfOrderId: uuid('duplicate_of_order_id'),
    riskLevel:
      text('risk_level').$type<
        import('../../shared/verification/customer-history').RiskLevel
      >(),
    riskCounts:
      jsonb('risk_counts').$type<
        import('../../shared/verification/customer-history').CustomerHistory
      >(),
    metadata: jsonb().default({}),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    index('idx_verifications_next_retry')
      .using('btree', table.nextRetryAt.asc().nullsLast().op('timestamptz_ops'))
      .where(
        sql`(status = ANY (ARRAY['pending'::verification_status, 'sent'::verification_status]))`,
      ),
    index('idx_verifications_org_created_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
      table.id.desc().nullsFirst().op('uuid_ops'),
    ),
    index('idx_verifications_org_created_status').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.asc().nullsLast().op('timestamptz_ops'),
      table.status.asc().nullsLast().op('enum_ops'),
    ),
    index('idx_verifications_customer_action_event')
      .on(table.customerActionEventId)
      .where(sql`${table.customerActionEventId} IS NOT NULL`),
    index('idx_verifications_created_id').on(table.createdAt, table.id),
    index('idx_verifications_wa_id').using(
      'btree',
      table.waMessageId.asc().nullsLast().op('text_ops'),
    ),
    // Finds the `blocked` rows of an org (and the orgs that have any) for the
    // dashboard count and capacity recovery.
    index('idx_verifications_status_org_created').using(
      'btree',
      table.status.asc().nullsLast().op('enum_ops'),
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.asc().nullsLast().op('timestamptz_ops'),
    ),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'verifications_order_id_fkey',
    }),
    foreignKey({
      columns: [table.duplicateOfOrderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'verifications_duplicate_of_order_fkey',
    }),
    check(
      'verifications_risk_level_check',
      sql`risk_level IN ('reliable', 'risky')`,
    ),
    check(
      'verifications_on_hold_duplicate_check',
      sql`status::text <> 'on_hold' OR duplicate_of_order_id IS NOT NULL`,
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'verifications_org_id_fkey',
    }).onDelete('cascade'),
    check(
      'verifications_confirmation_cycle_check',
      sql`confirmation_cycle > 0`,
    ),
    check(
      'verifications_confirmation_source_check',
      sql`confirmation_source IS NULL OR confirmation_source IN ('customer', 'merchant_manual')`,
    ),
    unique('unique_active_verification_per_order').on(table.orderId),
    unique('verifications_id_org_id_key').on(table.id, table.orgId),
    pgPolicy('Service role updates verifications', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('Multi-tenant verifications', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
);

export const verificationMessageDispatches = pgTable(
  'verification_message_dispatches',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    dispatchKey: text('dispatch_key').notNull(),
    depositReplyServiceMessageId: uuid('deposit_reply_service_message_id'),
    merchantReplyId: uuid('merchant_reply_id'),
    generation: integer('generation').notNull().default(1),
    accountingMode: text('accounting_mode')
      .$type<'periodic_plan' | 'prepaid_credit'>()
      .notNull()
      .default('periodic_plan'),
    kind: verificationDispatchKind().notNull(),
    state: verificationDispatchState().default('ready').notNull(),
    senderKind: text('sender_kind')
      .$type<'akeed_system' | 'merchant_own'>()
      .default('akeed_system')
      .notNull(),
    senderConnectionId: uuid('sender_connection_id'),
    senderPhoneNumberId: text('sender_phone_number_id'),
    senderReason: text('sender_reason'),
    templateName: text('template_name'),
    languageCode: text('language_code'),
    providerMessageId: text('provider_message_id'),
    usagePeriodStart: date('usage_period_start', { mode: 'string' }),
    usageReserved: boolean('usage_reserved').default(false).notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    lastErrorCode: text('last_error_code'),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    acceptedAt: timestamp('accepted_at', {
      withTimezone: true,
      mode: 'string',
    }),
    deliveredAt: timestamp('delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    readAt: timestamp('read_at', {
      withTimezone: true,
      mode: 'string',
    }),
    failedAt: timestamp('failed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    // Which template this send carried. NULL on rows written before
    // it was recorded; those are never backfilled.
    templateVariantKey: text('template_variant_key'),
    automaticOrderEditButton: boolean('automatic_order_edit_button')
      .default(false)
      .notNull(),
    changeRequestButtons: boolean('change_request_buttons')
      .default(false)
      .notNull(),
    recipientHash: text('recipient_hash'),
    templatePurpose: text('template_purpose').$type<
      'initial' | 'reminder' | 'test' | 'shipping'
    >(),
    metaTemplateName: text('meta_template_name'),
    metaLanguageCode: text('meta_language_code'),
    resolvedLanguage: text('resolved_language').$type<TemplateLanguage>(),
    templateFallbackReason: text('template_fallback_reason'),
    templateSkippedKey: text('template_skipped_key'),
    // What the claim charged and from which pool. NULL on rows written before
    // it was recorded; those settle exactly as they always did.
    billingPool: text('billing_pool').$type<BillingPool>(),
    billingCost: integer('billing_cost'),
    billingRefundedAt: timestamp('billing_refunded_at', {
      withTimezone: true,
      mode: 'string',
    }),
    senderConnectionGeneration: bigint('sender_connection_generation', {
      mode: 'number',
    }),
    senderRecoveryState: text('sender_recovery_state').$type<
      'retry' | 'fallback' | 'complete' | 'canceled'
    >(),
    senderRetryCount: integer('sender_retry_count').notNull().default(0),
    senderRecoveryVersion: integer('sender_recovery_version')
      .notNull()
      .default(0),
    senderRecoveryDueAt: timestamp('sender_recovery_due_at', {
      withTimezone: true,
      mode: 'string',
    }),
    senderRecoveryTemplate: jsonb(
      'sender_recovery_template',
    ).$type<SelectedCodTemplate>(),
    fallbackForDispatchId: uuid('fallback_for_dispatch_id'),
    senderAutomationPending: boolean('sender_automation_pending')
      .notNull()
      .default(false),
    // The confirmation cycle the message was sent in.
    confirmationCycle: integer('confirmation_cycle').default(1).notNull(),
  },
  (table) => [
    check('dispatch_generation_positive', sql`generation > 0`),
    check('dispatch_confirmation_cycle_check', sql`confirmation_cycle > 0`),
    check(
      'sender_recovery_state_check',
      sql`${table.senderRecoveryState} IS NULL OR ${table.senderRecoveryState} IN ('retry','fallback','complete','canceled')`,
    ),
    check(
      'sender_retry_budget_check',
      sql`${table.senderRetryCount} BETWEEN 0 AND 2`,
    ),
    foreignKey({
      columns: [table.fallbackForDispatchId, table.orgId],
      foreignColumns: [table.id, table.orgId],
      name: 'dispatch_fallback_source_fkey',
    }),
    uniqueIndex('dispatch_one_sender_fallback')
      .on(table.fallbackForDispatchId)
      .where(sql`${table.fallbackForDispatchId} IS NOT NULL`),
    index('dispatch_sender_recovery_due')
      .on(table.senderRecoveryDueAt)
      .where(
        sql`${table.senderRecoveryState} IN ('retry','fallback') OR ${table.senderAutomationPending}`,
      ),
    check(
      'dispatch_template_purpose_check',
      sql`template_purpose IS NULL OR template_purpose IN ('initial', 'reminder', 'test', 'shipping')`,
    ),
    check(
      'dispatch_resolved_language_check',
      sql`resolved_language IS NULL OR resolved_language IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    index('dispatch_sender_alert_activity')
      .on(table.orgId, table.acceptedAt.desc())
      .where(sql`${table.state} = 'accepted' AND ${table.failedAt} IS NULL`),
    index('idx_verification_message_dispatches_accepted_at')
      .on(table.acceptedAt)
      .where(sql`${table.acceptedAt} IS NOT NULL`),
    index('dispatch_inquiry_recipient_idx')
      .on(table.recipientHash, table.acceptedAt.desc())
      .where(
        sql`${table.state} = 'accepted' AND ${table.failedAt} IS NULL AND ${table.kind} IN ('initial', 'follow_up')`,
      ),
    check(
      'dispatch_accounting_mode_check',
      sql`accounting_mode IN ('periodic_plan', 'prepaid_credit')`,
    ),
    unique('dispatch_id_org_key').on(table.id, table.orgId),
    unique('dispatch_billable_identity_key').on(
      table.verificationId,
      table.kind,
      table.generation,
    ),
    unique('dispatch_reservation_identity_key').on(
      table.id,
      table.orgId,
      table.verificationId,
      table.kind,
      table.generation,
    ),
    uniqueIndex('dispatch_one_active_generation')
      .on(table.verificationId, table.kind, table.confirmationCycle)
      .where(
        sql`${table.depositReplyServiceMessageId} IS NULL AND ${table.merchantReplyId} IS NULL AND (state IN ('ready', 'sending', 'outcome_unknown') OR (state = 'accepted' AND failed_at IS NULL))`,
      ),
    uniqueIndex('dispatch_deposit_reply_once')
      .on(table.depositReplyServiceMessageId)
      .where(sql`${table.depositReplyServiceMessageId} IS NOT NULL`),
    uniqueIndex('dispatch_merchant_reply_once')
      .on(table.merchantReplyId)
      .where(sql`${table.merchantReplyId} IS NOT NULL`),
    check(
      'dispatch_merchant_reply_identity_check',
      sql`(${table.kind}::text = 'merchant_reply') = (${table.merchantReplyId} IS NOT NULL)`,
    ),
    check(
      'dispatch_deposit_reply_identity_check',
      sql`(${table.kind}::text = 'deposit_reply') = (${table.depositReplyServiceMessageId} IS NOT NULL)`,
    ),
    unique('verification_message_dispatches_dispatch_key_key').on(
      table.dispatchKey,
    ),
    uniqueIndex('verification_message_dispatches_provider_message_id_key')
      .on(table.providerMessageId)
      .where(sql`${table.providerMessageId} IS NOT NULL`),
    index('idx_verification_message_dispatches_verification').on(
      table.verificationId,
    ),
    index('idx_verification_message_dispatches_unknown').on(
      table.state,
      table.updatedAt,
    ),
    index('idx_dispatch_sending_lease')
      .on(table.leaseUntil)
      .where(
        sql`${table.state} = 'sending' AND ${table.leaseUntil} IS NOT NULL`,
      ),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_message_dispatches_verification_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'verification_message_dispatches_integration_id_fkey',
    }),
    check(
      'verification_message_dispatches_sender_kind_check',
      sql`${table.senderKind} IN ('akeed_system', 'merchant_own')`,
    ),
    check(
      'verification_message_dispatches_attempt_count_check',
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      'dispatch_billing_pool_check',
      sql`billing_pool IS NULL OR billing_pool IN ('credits', 'akeed', 'own_number')`,
    ),
    check(
      'dispatch_billing_cost_check',
      sql`(billing_pool IS NULL AND billing_cost IS NULL) OR (billing_pool = 'credits' AND billing_cost IN (0, 1, 2)) OR (billing_pool IN ('akeed', 'own_number') AND billing_cost >= 0)`,
    ),
    pgPolicy('Service role manages verification message dispatches', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('Multi-tenant verification message dispatches', {
      as: 'permissive',
      for: 'select',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
    }),
  ],
);

export const verificationSenderAttempts = pgTable(
  'verification_sender_attempts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    dispatchId: uuid('dispatch_id').notNull(),
    attemptNumber: integer('attempt_number').notNull(),
    claimToken: uuid('claim_token').notNull(),
    state: text('state')
      .$type<'authorized' | 'in_flight' | 'accepted' | 'failed' | 'unknown'>()
      .notNull(),
    connectionId: uuid('connection_id').notNull(),
    signupGeneration: bigint('signup_generation', { mode: 'number' }).notNull(),
    phoneNumberId: text('phone_number_id').notNull(),
    wabaId: text('waba_id').notNull(),
    providerMessageId: text('provider_message_id'),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    acceptedAt: timestamp('accepted_at', {
      withTimezone: true,
      mode: 'string',
    }),
    deliveredAt: timestamp('delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'string' }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'string' }),
    failure: jsonb('failure').$type<SenderFailure>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('sender_attempt_dispatch_number_key').on(
      table.dispatchId,
      table.attemptNumber,
    ),
    unique('sender_attempt_provider_key').on(table.providerMessageId),
    foreignKey({
      columns: [table.dispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.connectionId, table.orgId],
      foreignColumns: [whatsappConnections.id, whatsappConnections.orgId],
    }),
    check(
      'sender_attempt_budget_check',
      sql`${table.attemptNumber} BETWEEN 0 AND 2`,
    ),
    check(
      'sender_attempt_state_check',
      sql`${table.state} IN ('authorized', 'in_flight', 'accepted', 'failed', 'unknown')`,
    ),
  ],
).enableRLS();

/**
 * Delivery receipts that arrived before the send they describe was recorded.
 * The acceptance transaction applies them when it stores the wamid (see
 * `VerificationMessageDispatchesRepository.drainPendingReceipts`).
 */
export const providerMessageReceipts = pgTable(
  'provider_message_receipts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    status: text('status').$type<'delivered' | 'read' | 'failed'>().notNull(),
    occurredAt: timestamp('occurred_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    errorCode: text('error_code'),
    errorTitle: text('error_title'),
    senderReceiptContext: jsonb('sender_receipt_context').$type<{
      phoneNumberId?: string;
      wabaId?: string;
      failure?: SenderFailure;
    }>(),
    receivedAt: timestamp('received_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    appliedAt: timestamp('applied_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    check(
      'provider_message_receipts_status_check',
      sql`${table.status} IN ('delivered', 'read', 'failed')`,
    ),
    unique('provider_message_receipts_message_status_key').on(
      table.providerMessageId,
      table.status,
    ),
    index('idx_provider_message_receipts_pending')
      .using('btree', table.providerMessageId.asc().nullsLast().op('text_ops'))
      .where(sql`${table.appliedAt} IS NULL`),
    pgPolicy('Service role manages provider message receipts', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const webhookEventStatus = pgEnum('webhook_event_status', [
  'pending',
  'processing',
  'completed',
  'failed',
  'skipped',
]);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    platform: text('platform').notNull(),
    jobType: text('job_type').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    storeDomain: text('store_domain').notNull(),
    orgId: uuid('org_id'),
    integrationId: uuid('integration_id'),
    orderId: uuid('order_id'),
    status: webhookEventStatus('status').default('pending').notNull(),
    rawPayload: jsonb('raw_payload').notNull(),
    dispatchRequired: boolean('dispatch_required').default(false).notNull(),
    dispatchAttempts: integer('dispatch_attempts').default(0).notNull(),
    lastDispatchError: text('last_dispatch_error'),
    nextDispatchAt: timestamp('next_dispatch_at', {
      withTimezone: true,
      mode: 'string',
    }),
    dispatchLeaseUntil: timestamp('dispatch_lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    dispatchedAt: timestamp('dispatched_at', {
      withTimezone: true,
      mode: 'string',
    }),
    processingLeaseUntil: timestamp('processing_lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    attempts: integer('attempts').default(0).notNull(),
    lastError: text('last_error'),
    processedAt: timestamp('processed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    receivedAt: timestamp('received_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    // Source-neutral hold. A held event is invisible to dispatch
    // and reconciliation until released; `hold_group_id` is the import batch.
    holdState: text('hold_state').default('none').notNull(),
    holdGroupId: uuid('hold_group_id'),
    heldAt: timestamp('held_at', { withTimezone: true, mode: 'string' }),
    releasedAt: timestamp('released_at', {
      withTimezone: true,
      mode: 'string',
    }),
    withdrawnAt: timestamp('withdrawn_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    index('idx_webhook_events_platform_idempotency').using(
      'btree',
      table.platform.asc().nullsLast().op('text_ops'),
      table.idempotencyKey.asc().nullsLast().op('text_ops'),
    ),
    index('idx_webhook_events_status').using(
      'btree',
      table.status.asc().nullsLast().op('enum_ops'),
    ),
    index('idx_webhook_events_dispatch_recovery').using(
      'btree',
      table.dispatchRequired.asc().nullsLast().op('bool_ops'),
      table.status.asc().nullsLast().op('enum_ops'),
      table.nextDispatchAt.asc().nullsLast().op('timestamptz_ops'),
    ),
    index('webhook_events_planless_recent_idx')
      .on(table.orgId, table.integrationId, table.receivedAt)
      .where(
        sql`${table.platform}='shopify' AND ${table.jobType}='order.create' AND ${table.status}='skipped' AND ${table.lastError}='billing_not_active'`,
      ),
    index('idx_webhook_events_org_id').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
    index('idx_webhook_events_store_domain').using(
      'btree',
      table.storeDomain.asc().nullsLast().op('text_ops'),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'webhook_events_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'webhook_events_integration_id_fkey',
    }),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'webhook_events_order_id_fkey',
    }),
    uniqueIndex('webhook_events_order_id_key')
      .on(table.orderId)
      .where(sql`${table.orderId} IS NOT NULL`),
    unique('webhook_events_source_idempotency_key').on(
      table.platform,
      table.storeDomain,
      table.idempotencyKey,
    ),
    check(
      'webhook_events_source_identity_pair_check',
      sql`(${table.orgId} IS NULL) = (${table.integrationId} IS NULL)`,
    ),
    index('idx_webhook_events_hold_group')
      .using(
        'btree',
        table.holdGroupId.asc().nullsLast().op('uuid_ops'),
        table.holdState.asc().nullsLast().op('text_ops'),
      )
      .where(sql`${table.holdGroupId} IS NOT NULL`),
    check(
      'webhook_events_hold_state_check',
      sql`${table.holdState} IN ('none', 'held', 'released', 'withdrawn')`,
    ),
    check(
      'webhook_events_held_not_dispatchable_check',
      sql`${table.holdState} <> 'held' OR ${table.dispatchRequired} = false`,
    ),
    pgPolicy('Service role manages webhook events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

export const adminStoreLifecycles = pgTable(
  'admin_store_lifecycles',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    installedAt: timestamp('installed_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    uninstalledAt: timestamp('uninstalled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    onboardingStartedAt: timestamp('onboarding_started_at', {
      withTimezone: true,
      mode: 'string',
    }),
    onboardingCompletedAt: timestamp('onboarding_completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    planSelectedAt: timestamp('plan_selected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    testRequestedAt: timestamp('test_requested_at', {
      withTimezone: true,
      mode: 'string',
    }),
    testDeliveredAt: timestamp('test_delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstEligibleOrderAt: timestamp('first_eligible_order_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstMessageDeliveredAt: timestamp('first_message_delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstCustomerResponseAt: timestamp('first_customer_response_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstResolvedAt: timestamp('first_resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    paidSubscriptionActivatedAt: timestamp('paid_subscription_activated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    setupCompletedAt: timestamp('setup_completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    testSentAt: timestamp('test_sent_at', {
      withTimezone: true,
      mode: 'string',
    }),
    testConfirmedAt: timestamp('test_confirmed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    testSkippedAt: timestamp('test_skipped_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstRealConfirmedAt: timestamp('first_real_confirmed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    credits80At: timestamp('credits_80_at', {
      withTimezone: true,
      mode: 'string',
    }),
    /** The plan the store was on when it uninstalled, kept for admin. */
    uninstallPlanId: text('uninstall_plan_id'),
    uninstallBillingStatus: text('uninstall_billing_status'),
    uninstallPaidThroughAt: timestamp('uninstall_paid_through_at', {
      withTimezone: true,
      mode: 'string',
    }),
    provenance: jsonb().default({}).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    unique('admin_store_lifecycles_identity_key').on(
      table.id,
      table.orgId,
      table.integrationId,
    ),
    index('idx_admin_store_lifecycles_org').on(table.orgId),
    index('idx_admin_store_lifecycles_installed').on(table.installedAt),
    index('idx_admin_store_lifecycles_integration_installed').on(
      table.integrationId,
      table.installedAt,
    ),
    uniqueIndex('uq_admin_store_lifecycles_current')
      .on(table.integrationId)
      .where(sql`${table.uninstalledAt} IS NULL`),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'admin_store_lifecycles_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'admin_store_lifecycles_integration_id_fkey',
    }).onDelete('cascade'),
    pgPolicy('Service role manages admin store lifecycles', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

export const productEvents = pgTable(
  'product_events',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    name: text().notNull(),
    props: jsonb().default({}).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_product_events_integration_name_created').on(
      table.integrationId,
      table.name,
      table.createdAt,
    ),
    index('idx_product_events_name_created').on(table.name, table.createdAt),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'product_events_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'product_events_integration_id_fkey',
    }).onDelete('cascade'),
    pgPolicy('Service role manages product events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/** One row per store per UTC day the merchant opened Akeed. */
export const merchantAppOpenDays = pgTable(
  'merchant_app_open_days',
  {
    integrationId: uuid('integration_id').notNull(),
    orgId: uuid('org_id').notNull(),
    day: date().notNull(),
    lastOpenedAt: timestamp('last_opened_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.integrationId, table.day] }),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'merchant_app_open_days_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'merchant_app_open_days_integration_id_fkey',
    }).onDelete('cascade'),
    pgPolicy('Service role manages merchant app opens', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

export const adminAccessAudit = pgTable(
  'admin_access_audit',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    userId: uuid('user_id'),
    action: text().notNull(),
    outcome: text().notNull(),
    requestId: text('request_id'),
    targetIntegrationId: uuid('target_integration_id'),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    index('idx_admin_access_audit_user_created').on(
      table.userId,
      table.createdAt,
    ),
    pgPolicy('Service role manages admin access audit', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * One row per time staff switch the App Store review prompt on for a store.
 * The 'pending' row is the switch (one per store); a staff switch-off closes
 * it. Merchant answers live in `reviewPromptStates`; 'answered' rows are
 * requests closed by a merchant answer before that table existed.
 */
export const reviewPromptRequests = pgTable(
  'review_prompt_requests',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    status: text('status')
      .$type<ReviewPromptRequestStatus>()
      .default('pending')
      .notNull(),
    enabledBy: uuid('enabled_by').notNull(),
    enabledAt: timestamp('enabled_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'string' }),
    closedAction: text('closed_action').$type<ReviewPromptClosedAction>(),
    closedBy: text('closed_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'review_prompt_requests_integration_id_fkey',
    }).onDelete('cascade'),
    uniqueIndex('review_prompt_requests_one_pending_idx')
      .on(table.integrationId)
      .where(sql`${table.status} = 'pending'`),
    index('review_prompt_requests_opted_out_idx')
      .on(table.integrationId)
      .where(sql`${table.closedAction} = 'dont_ask_again'`),
    index('idx_review_prompt_requests_org').on(table.orgId),
    check(
      'review_prompt_requests_status_check',
      sql`${table.status} IN ('pending', 'answered', 'admin_disabled')`,
    ),
    pgPolicy('Service role manages review prompt requests', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * The review prompt's history: staff switch on, off and reset; merchant
 * impressions, clicks, the Reviews API result ("result_code") and "Not now".
 * "request_id" is the switch that was on at the time, or null when none was.
 */
export const reviewPromptEvents = pgTable(
  'review_prompt_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    requestId: uuid('request_id').references(() => reviewPromptRequests.id, {
      onDelete: 'cascade',
    }),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    event: text('event').$type<ReviewPromptEvent>().notNull(),
    actorType: text('actor_type').$type<ReviewPromptActorType>().notNull(),
    actorId: text('actor_id'),
    httpRequestId: text('http_request_id'),
    resultCode: text('result_code').$type<ReviewRequestCode>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'review_prompt_events_integration_id_fkey',
    }).onDelete('cascade'),
    index('idx_review_prompt_events_integration_created').on(
      table.integrationId,
      table.createdAt,
    ),
    check(
      'review_prompt_events_event_check',
      sql`${table.event} IN ('enabled', 'shown', 'review_clicked', 'snoozed', 'dismissed', 'dont_ask_again', 'admin_disabled', 'clicked', 'result', 'declined', 'reset')`,
    ),
    check(
      'review_prompt_events_actor_type_check',
      sql`${table.actorType} IN ('admin', 'merchant')`,
    ),
    pgPolicy('Service role manages review prompt events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Where one store stands with the review prompt. Written only by the
 * merchant's answers and a staff reset, never by the switch, so switching the
 * prompt off and on again does not re-show a snoozed, declined or reviewed
 * prompt. A 'snoozed' row whose "snoozed_until" has passed is eligible again.
 */
export const reviewPromptStates = pgTable(
  'review_prompt_states',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    state: text('state')
      .$type<ReviewPromptState>()
      .default('eligible')
      .notNull(),
    snoozedUntil: timestamp('snoozed_until', {
      withTimezone: true,
      mode: 'string',
    }),
    snoozeCount: integer('snooze_count').default(0).notNull(),
    shownCount: integer('shown_count').default(0).notNull(),
    lastShownAt: timestamp('last_shown_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lastResultCode: text('last_result_code').$type<ReviewRequestCode>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'review_prompt_states_integration_id_fkey',
    }).onDelete('cascade'),
    index('idx_review_prompt_states_org').on(table.orgId),
    check(
      'review_prompt_states_state_check',
      sql`${table.state} IN ('eligible', 'snoozed', 'declined', 'clicked', 'reviewed_prompted', 'reviewed', 'ineligible')`,
    ),
    check(
      'review_prompt_states_snooze_check',
      sql`${table.state} <> 'snoozed' OR ${table.snoozedUntil} IS NOT NULL`,
    ),
    check(
      'review_prompt_states_counts_check',
      sql`${table.snoozeCount} >= 0 AND ${table.shownCount} >= 0`,
    ),
    pgPolicy('Service role manages review prompt states', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const whatsappSenderAlerts = pgTable(
  'whatsapp_sender_alerts',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    signupGeneration: bigint('signup_generation', { mode: 'number' }).notNull(),
    kind: text('kind').$type<SenderAlertKind>().notNull(),
    reason: text('reason').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    emailStatus: text('email_status')
      .$type<'pending' | 'sending' | 'sent' | 'skipped' | 'failed'>()
      .notNull()
      .default('pending'),
    emailError: text('email_error'),
    emailClaimedAt: timestamp('email_claimed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    emailedAt: timestamp('emailed_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.connectionId, table.orgId],
      foreignColumns: [whatsappConnections.id, whatsappConnections.orgId],
      name: 'whatsapp_sender_alerts_connection_fkey',
    }).onDelete('cascade'),
    uniqueIndex('whatsapp_sender_alerts_open_key')
      .on(table.orgId, table.connectionId, table.signupGeneration, table.kind)
      .where(sql`${table.resolvedAt} IS NULL`),
    index('whatsapp_sender_alerts_fallback_claim')
      .on(table.orgId, table.emailClaimedAt.desc())
      .where(
        sql`${table.kind} = 'fallback' AND ${table.emailClaimedAt} IS NOT NULL`,
      ),
    index('whatsapp_sender_alerts_pending')
      .on(table.orgId)
      .where(
        sql`${table.emailStatus} = 'pending' AND ${table.resolvedAt} IS NULL`,
      ),
    check(
      'whatsapp_sender_alerts_generation_check',
      sql`${table.signupGeneration} >= 1`,
    ),
    check(
      'whatsapp_sender_alerts_kind_check',
      sql`${table.kind} IN ('fallback','disconnect','template_rejection','quality_drop','payment')`,
    ),
    check(
      'whatsapp_sender_alerts_email_status_check',
      sql`${table.emailStatus} IN ('pending','sending','sent','skipped','failed')`,
    ),
    pgPolicy('Service role manages whatsapp sender alerts', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const planRequiredNotices = pgTable(
  'plan_required_notices',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    lifecycleId: uuid('lifecycle_id').notNull().unique(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    emailPayload:
      jsonb('email_payload').$type<
        import('../../shared/ports/email.port').EmailMessage
      >(),
    firstAttemptAt: timestamp('first_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    reason: text('reason'),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'plan_required_notices_source_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.lifecycleId, table.orgId, table.integrationId],
      foreignColumns: [
        adminStoreLifecycles.id,
        adminStoreLifecycles.orgId,
        adminStoreLifecycles.integrationId,
      ],
      name: 'plan_required_notices_lifecycle_fkey',
    }).onDelete('cascade'),
    index('plan_required_notices_due_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} IN ('pending','sending')`),
    check(
      'plan_required_notices_status_check',
      sql`${table.status} IN ('pending','sending','sent','skipped','failed')`,
    ),
    check('plan_required_notices_attempts_check', sql`${table.attempts} >= 0`),
    pgPolicy('Service role manages plan required notices', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * One row per store order seen by order.create, so a second delivery of the
 * same order is not counted twice. Order ids only, no customer data.
 */
export const integrationOrderIntakeOrders = pgTable(
  'integration_order_intake_orders',
  {
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    externalOrderId: text('external_order_id').notNull(),
    receivedAt: timestamp('received_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    outcome: text('outcome').notNull(),
    skipReason: text('skip_reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.integrationId, table.externalOrderId] }),
    index('integration_order_intake_orders_received_idx').on(table.receivedAt),
    check(
      'integration_order_intake_orders_outcome_check',
      sql`${table.outcome} IN ('eligible','skipped')`,
    ),
    pgPolicy('Service role manages order intake orders', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/** Hourly order.create counts per store: received, eligible and skipped. */
export const integrationOrderIntake = pgTable(
  'integration_order_intake',
  {
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    bucketStart: timestamp('bucket_start', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    received: integer('received').notNull().default(0),
    eligible: integer('eligible').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    skippedByReason: jsonb('skipped_by_reason')
      .$type<Record<string, number>>()
      .default({})
      .notNull(),
    paymentMethods: jsonb('payment_methods')
      .$type<Record<string, number>>()
      .default({})
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.integrationId, table.bucketStart] }),
    index('integration_order_intake_bucket_idx').on(table.bucketStart),
    pgPolicy('Service role manages order intake', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const usageAlerts = pgTable(
  'usage_alerts',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    kind: text('kind').$type<UsageAlertKind>().notNull(),
    level: text('level').$type<UsageAlertLevel>().notNull(),
    // The billing period start for a plan alert; 'incident' for a credit
    // alert, whose open row is the dedupe key until it is resolved.
    cycleKey: text('cycle_key').notNull(),
    emailStatus: text('email_status')
      .$type<UsageAlertEmailStatus>()
      .default('pending')
      .notNull(),
    emailError: text('email_error'),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'usage_alerts_integration_id_fkey',
    }).onDelete('cascade'),
    uniqueIndex('usage_alerts_plan_cycle_idx')
      .on(table.integrationId, table.kind, table.level, table.cycleKey)
      .where(sql`${table.kind} = 'plan_usage'`),
    uniqueIndex('usage_alerts_open_credit_idx')
      .on(table.orgId, table.kind, table.level)
      .where(
        sql`${table.kind} = 'credit_balance' AND ${table.resolvedAt} IS NULL`,
      ),
    uniqueIndex('usage_alerts_overage_cycle_idx')
      .on(table.integrationId, table.kind, table.level, table.cycleKey)
      .where(sql`${table.kind} = 'overage'`),
    index('idx_usage_alerts_org').on(table.orgId),
    check(
      'usage_alerts_kind_level_check',
      sql`(${table.kind} = 'plan_usage' AND ${table.level} IN ('80', '95', '100')) OR (${table.kind} = 'credit_balance' AND ${table.level} IN ('low', 'depleted')) OR (${table.kind} = 'overage' AND ${table.level} IN ('started', 'cap_near', 'cap_reached', 'not_authorized'))`,
    ),
    check(
      'usage_alerts_email_status_check',
      sql`${table.emailStatus} IN ('pending', 'sent', 'skipped', 'failed')`,
    ),
    pgPolicy('Service role manages usage alerts', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * A Shopify store's extra-message choice: on or off, the cap Akeed enforces
 * (Shopify App Pricing has none), the consent that switched it on, and when
 * the merchant chose "Maybe later" on the prompt.
 */
export const shopifyOverageAuthorizations = pgTable(
  'shopify_overage_authorizations',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    status: text()
      .$type<ShopifyOverageAuthorizationStatus>()
      .default('off')
      .notNull(),
    capMicros: bigint('cap_micros', { mode: 'number' }),
    consentedRateMicros: bigint('consented_rate_micros', { mode: 'number' }),
    consentedAt: timestamp('consented_at', {
      withTimezone: true,
      mode: 'string',
    }),
    consentedByUserId: uuid('consented_by_user_id'),
    disabledAt: timestamp('disabled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    disabledByUserId: uuid('disabled_by_user_id'),
    promptDismissedAt: timestamp('prompt_dismissed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    /** The last daily comparison with Shopify's meter usage for the cycle. */
    reconciledAt: timestamp('reconciled_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reconcileExpectedQuantity: numeric('reconcile_expected_quantity', {
      mode: 'number',
    }),
    reconcileShopifyQuantity: numeric('reconcile_shopify_quantity', {
      mode: 'number',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'shopify_overage_authorizations_integration_fkey',
    }).onDelete('cascade'),
    index('idx_shopify_overage_authorizations_org').on(table.orgId),
    check(
      'shopify_overage_authorizations_status_check',
      sql`${table.status} IN ('off', 'on')`,
    ),
    check(
      'shopify_overage_authorizations_cap_check',
      sql`${table.capMicros} IS NULL OR ${table.capMicros} > 0`,
    ),
    check(
      'shopify_overage_authorizations_consent_check',
      sql`${table.status} = 'off' OR (${table.capMicros} IS NOT NULL AND ${table.consentedAt} IS NOT NULL AND ${table.consentedRateMicros} > 0)`,
    ),
    pgPolicy('Service role manages overage authorizations', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * One row per extra message. Terms never change and the status only moves
 * forward (a database trigger enforces both); only the store-deletion cascade
 * may delete a row. The report columns track delivery to Shopify App Events.
 */
export const shopifyOverageCharges = pgTable(
  'shopify_overage_charges',
  {
    id: uuid()
      .default(sql`uuid_generate_v4()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    // No FK: dispatches are deleted with their verification.
    dispatchId: uuid('dispatch_id').notNull(),
    periodStart: date('period_start', { mode: 'string' }).notNull(),
    planId: text('plan_id').notNull(),
    rateMicros: bigint('rate_micros', { mode: 'number' }).notNull(),
    amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
    destinationCountry: text('destination_country'),
    status: text()
      .$type<ShopifyOverageChargeStatus>()
      .default('reserved')
      .notNull(),
    releaseReason: text('release_reason'),
    reservedAt: timestamp('reserved_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'string' }),
    releasedAt: timestamp('released_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reportStatus: text('report_status')
      .$type<ShopifyOverageReportStatus>()
      .default('not_due')
      .notNull(),
    reportDueAt: timestamp('report_due_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reportAttempts: integer('report_attempts').default(0).notNull(),
    reportErrorCode: text('report_error_code'),
    reportedAt: timestamp('reported_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reportKey: text('report_key').notNull(),
    reversalKey: text('reversal_key').notNull(),
    reversedAt: timestamp('reversed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'shopify_overage_charges_integration_fkey',
    }).onDelete('cascade'),
    unique('shopify_overage_charges_report_key_key').on(table.reportKey),
    unique('shopify_overage_charges_reversal_key_key').on(table.reversalKey),
    uniqueIndex('shopify_overage_charges_live_dispatch_idx')
      .on(table.dispatchId)
      .where(sql`${table.status} IN ('reserved', 'settled')`),
    index('idx_shopify_overage_charges_period').on(
      table.integrationId,
      table.periodStart,
    ),
    index('idx_shopify_overage_charges_report_due')
      .on(table.reportDueAt)
      .where(
        sql`${table.reportStatus} IN ('pending', 'failed', 'reversal_pending')`,
      ),
    index('idx_shopify_overage_charges_org').on(table.orgId, table.createdAt),
    check(
      'shopify_overage_charges_amount_check',
      sql`${table.rateMicros} > 0 AND ${table.amountMicros} = ${table.rateMicros}`,
    ),
    check(
      'shopify_overage_charges_keys_check',
      sql`char_length(${table.reportKey}) <= 64 AND char_length(${table.reversalKey}) <= 64`,
    ),
    check(
      'shopify_overage_charges_country_check',
      sql`${table.destinationCountry} IS NULL OR ${table.destinationCountry} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'shopify_overage_charges_status_check',
      sql`${table.status} IN ('reserved', 'settled', 'released')`,
    ),
    check(
      'shopify_overage_charges_report_status_check',
      sql`${table.reportStatus} IN ('not_due', 'pending', 'reported', 'failed', 'reversal_pending', 'reversed', 'absorbed')`,
    ),
    check(
      'shopify_overage_charges_attempts_check',
      sql`${table.reportAttempts} >= 0`,
    ),
    check(
      'shopify_overage_charges_release_reason_check',
      sql`${table.releaseReason} IS NULL OR ${table.releaseReason} ~ '^[a-z0-9_]{1,80}$'`,
    ),
    check(
      'shopify_overage_charges_error_code_check',
      sql`${table.reportErrorCode} IS NULL OR ${table.reportErrorCode} ~ '^[a-z0-9_]{1,80}$'`,
    ),
    pgPolicy('Service role manages overage charges', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Estimated Meta cost per message by destination country ('*' = fallback),
 * for the admin profitability view. Never used to price or block messages.
 */
export const messageCostRates = pgTable(
  'message_cost_rates',
  {
    countryCode: text('country_code').notNull(),
    category: text().default('utility').notNull(),
    costMicros: bigint('cost_micros', { mode: 'number' }).notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.countryCode, table.category, table.effectiveFrom],
    }),
    check(
      'message_cost_rates_country_check',
      sql`${table.countryCode} = '*' OR ${table.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'message_cost_rates_category_check',
      sql`${table.category} IN ('utility')`,
    ),
    check('message_cost_rates_cost_check', sql`${table.costMicros} >= 0`),
    pgPolicy('Service role manages message cost rates', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const adminFunnelMonthly = pgTable(
  'admin_funnel_monthly',
  {
    cohortMonth: date('cohort_month', { mode: 'string' }).notNull(),
    stage: text().notNull(),
    reachedCount: integer('reached_count').default(0).notNull(),
    durationSecondsTotal: numeric('duration_seconds_total', {
      precision: 20,
      scale: 0,
    })
      .default('0')
      .notNull(),
    durationSampleCount: integer('duration_sample_count').default(0).notNull(),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
  },
  (table) => [
    unique('admin_funnel_monthly_cohort_stage_key').on(
      table.cohortMonth,
      table.stage,
    ),
    pgPolicy('Service role manages admin funnel monthly', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

export const creditAccountStatus = pgEnum('credit_account_status', [
  'active',
  'suspended',
]);
export const creditReservationStatus = pgEnum('credit_reservation_status', [
  'held',
  'consumed',
  'released',
]);
export const creditLedgerType = pgEnum('credit_ledger_type', [
  'free_grant',
  'purchase',
  'consumption',
  'failure_reversal',
  'refund_reversal',
  'chargeback_reversal',
  'chargeback_reinstatement',
  'staff_adjustment',
  'own_number_pack',
  'own_number_pack_reversal',
]);
export const paymentPurchaseStatus = pgEnum('payment_purchase_status', [
  'pending',
  'successful',
  'failed',
  'canceled',
  'expired',
  'refunded',
]);
export const paymentDisputeStatus = pgEnum('payment_dispute_status', [
  'none',
  'open',
  'lost',
  'won',
]);
export const creditAccounts = pgTable(
  'credit_accounts',
  {
    orgId: uuid('org_id').primaryKey(),
    status: creditAccountStatus('status').notNull().default('active'),
    postedBalance: integer('posted_balance').notNull().default(0),
    heldCredits: integer('held_credits').notNull().default(0),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    // An own-number send already paid for: half of a stored credit.
    spareCredit: integer('spare_credit').notNull().default(0),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'credit_accounts_org_id_fkey',
    }),
    check('credit_accounts_held_credits_check', sql`held_credits >= 0`),
    check('credit_accounts_version_check', sql`version >= 0`),
    check('credit_accounts_spare_credit_check', sql`spare_credit IN (0, 1)`),
    index('credit_account_status_idx').on(table.status),
    pgPolicy('credit_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('credit_tenant_read', {
      for: 'select',
      to: ['authenticated'],
      using: sql`org_id = get_user_org_id()`,
    }),
  ],
).enableRLS();
export const paymentPurchases = pgTable(
  'payment_purchases',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    orgId: uuid('org_id').notNull(),
    reference: text('reference').notNull(),
    provider: text('provider').notNull(),
    mode: text('mode').notNull(),
    requestKey: text('request_key').notNull(),
    requestHash: text('request_hash').notNull(),
    quantity: integer('quantity').notNull(),
    /** Bonus credits snapshotted at checkout; granted with `quantity`. */
    bonusQuantity: integer('bonus_quantity').notNull().default(0),
    unitPriceMinor: integer('unit_price_minor').notNull(),
    totalMinor: integer('total_minor').notNull(),
    currency: text('currency').notNull(),
    status: paymentPurchaseStatus('status').notNull().default('pending'),
    disputeStatus: paymentDisputeStatus('dispute_status')
      .notNull()
      .default('none'),
    providerIntentionId: text('provider_intention_id'),
    providerOrderId: text('provider_order_id'),
    providerTransactionId: text('provider_transaction_id'),
    checkoutExpiresAt: timestamp('checkout_expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    refundedMinor: integer('refunded_minor').notNull().default(0),
    reconciliationRequired: boolean('reconciliation_required')
      .notNull()
      .default(false),
    reconciliationCode: text('reconciliation_code'),
    reconciliationAttempts: integer('reconciliation_attempts')
      .notNull()
      .default(0),
    nextReconciliationAt: timestamp('next_reconciliation_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [creditAccounts.orgId],
      name: 'payment_purchases_org_id_fkey',
    }),
    unique('payment_purchases_reference_key').on(table.reference),
    check(
      'payment_purchases_reference_check',
      sql`length(trim(reference)) > 0`,
    ),
    check(
      'payment_purchases_provider_check',
      sql`provider ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check('payment_purchases_mode_check', sql`mode IN ('test', 'live')`),
    check(
      'payment_purchases_request_key_check',
      sql`length(trim(request_key)) > 0`,
    ),
    check(
      'payment_purchases_request_hash_check',
      sql`request_hash ~ '^[a-f0-9]{64}$'`,
    ),
    check('payment_purchases_quantity_check', sql`quantity > 0`),
    check(
      'payment_purchases_bonus_quantity_check',
      sql`bonus_quantity >= 0 AND bonus_quantity <= quantity`,
    ),
    check(
      'payment_purchases_unit_price_minor_check',
      sql`unit_price_minor > 0`,
    ),
    check('payment_purchases_total_minor_check', sql`total_minor > 0`),
    check('payment_purchases_currency_check', sql`currency ~ '^[A-Z]{3}$'`),
    check(
      'payment_purchases_reconciliation_code_check',
      sql`reconciliation_code ~ '^[a-z0-9_]{1,80}$'`,
    ),
    check(
      'payment_purchases_reconciliation_attempts_check',
      sql`reconciliation_attempts >= 0`,
    ),
    unique('payment_purchase_id_org_key').on(table.id, table.orgId),
    unique('payment_purchase_request_key').on(table.orgId, table.requestKey),
    check(
      'payment_purchase_total_check',
      sql`(quantity::bigint * unit_price_minor::bigint = total_minor)`,
    ),
    check(
      'payment_purchase_refund_check',
      sql`(refunded_minor >= 0 AND refunded_minor <= total_minor)`,
    ),
    check(
      'payment_purchase_provider_ids_check',
      sql`((provider_intention_id IS NULL OR length(trim(provider_intention_id)) > 0) AND (provider_order_id IS NULL OR length(trim(provider_order_id)) > 0) AND (provider_transaction_id IS NULL OR length(trim(provider_transaction_id)) > 0))`,
    ),
    uniqueIndex('payment_purchase_intention_key')
      .on(table.provider, table.providerIntentionId)
      .where(sql`provider_intention_id IS NOT NULL`),
    uniqueIndex('payment_purchase_order_key')
      .on(table.provider, table.providerOrderId)
      .where(sql`provider_order_id IS NOT NULL`),
    uniqueIndex('payment_purchase_transaction_key')
      .on(table.provider, table.providerTransactionId)
      .where(sql`provider_transaction_id IS NOT NULL`),
    index('payment_purchase_history_idx').on(
      table.orgId,
      table.createdAt,
      table.id,
    ),
    index('payment_purchase_reconciliation_idx')
      .on(table.nextReconciliationAt, table.createdAt)
      .where(sql`status = 'pending' OR reconciliation_required`),
    pgPolicy('credit_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('credit_tenant_read', {
      for: 'select',
      to: ['authenticated'],
      using: sql`org_id = get_user_org_id()`,
    }),
  ],
).enableRLS();
export const creditReservations = pgTable(
  'credit_reservations',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    orgId: uuid('org_id').notNull(),
    dispatchId: uuid('dispatch_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    kind: verificationDispatchKind('kind').notNull(),
    generation: integer('generation').notNull(),
    quantity: integer('quantity').notNull(),
    billableKey: text('billable_key').notNull(),
    status: creditReservationStatus('status').notNull().default('held'),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    resolutionCode: text('resolution_code'),
    resolvedBy: uuid('resolved_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [creditAccounts.orgId],
      name: 'credit_reservations_org_id_fkey',
    }),
    check(
      'credit_reservations_kind_check',
      sql`kind::text IN ('initial', 'follow_up', 'acknowledgment', 'change_acknowledgment', 'deposit_request', 'deposit_reply', 'order_edit_link', 'merchant_reply')`,
    ),
    check('credit_reservations_generation_check', sql`generation > 0`),
    check('credit_reservations_quantity_check', sql`quantity > 0`),
    check(
      'credit_reservations_billable_key_check',
      sql`length(trim(billable_key)) > 0`,
    ),
    check(
      'credit_reservations_resolution_code_check',
      sql`resolution_code ~ '^[a-z0-9_]{1,80}$'`,
    ),
    unique('credit_reservation_id_org_key').on(table.id, table.orgId),
    unique('credit_reservation_dispatch_key').on(table.dispatchId),
    unique('credit_reservation_billable_key').on(
      table.orgId,
      table.billableKey,
    ),
    unique('credit_reservation_identity_key').on(
      table.verificationId,
      table.kind,
      table.generation,
    ),
    foreignKey({
      columns: [
        table.dispatchId,
        table.orgId,
        table.verificationId,
        table.kind,
        table.generation,
      ],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
        verificationMessageDispatches.verificationId,
        verificationMessageDispatches.kind,
        verificationMessageDispatches.generation,
      ],
      name: 'credit_reservation_dispatch_fk',
    }),
    check(
      'credit_reservation_resolution_check',
      sql`((status = 'held' AND resolved_at IS NULL AND resolution_code IS NULL AND resolved_by IS NULL) OR (status <> 'held' AND resolved_at IS NOT NULL AND resolution_code IS NOT NULL))`,
    ),
    index('credit_reservation_held_idx')
      .on(table.orgId, table.createdAt)
      .where(sql`status = 'held'`),
    pgPolicy('credit_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('credit_tenant_read', {
      for: 'select',
      to: ['authenticated'],
      using: sql`org_id = get_user_org_id()`,
    }),
  ],
).enableRLS();
export const creditLedgerEntries = pgTable(
  'credit_ledger_entries',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    orgId: uuid('org_id').notNull(),
    type: creditLedgerType('type').notNull(),
    quantity: integer('quantity').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    reservationId: uuid('reservation_id'),
    dispatchId: uuid('dispatch_id'),
    purchaseId: uuid('purchase_id'),
    sourceLedgerEntryId: uuid('source_ledger_entry_id'),
    sourceReference: text('source_reference'),
    actorId: uuid('actor_id'),
    reason: text('reason').notNull(),
    postedBalanceBefore: integer('posted_balance_before').notNull(),
    postedBalanceAfter: integer('posted_balance_after').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [creditAccounts.orgId],
      name: 'credit_ledger_entries_org_id_fkey',
    }),
    check('credit_ledger_entries_quantity_check', sql`quantity <> 0`),
    check(
      'credit_ledger_entries_idempotency_key_check',
      sql`length(trim(idempotency_key)) > 0`,
    ),
    check('credit_ledger_entries_reason_check', sql`length(trim(reason)) > 0`),
    unique('credit_ledger_id_org_key').on(table.id, table.orgId),
    unique('credit_ledger_idempotency_key').on(
      table.orgId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.reservationId, table.orgId],
      foreignColumns: [creditReservations.id, creditReservations.orgId],
      name: 'credit_ledger_reservation_fk',
    }),
    foreignKey({
      columns: [table.dispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
      name: 'credit_ledger_dispatch_fk',
    }),
    foreignKey({
      columns: [table.purchaseId, table.orgId],
      foreignColumns: [paymentPurchases.id, paymentPurchases.orgId],
      name: 'credit_ledger_purchase_fk',
    }),
    foreignKey({
      columns: [table.sourceLedgerEntryId, table.orgId],
      foreignColumns: [table.id, table.orgId],
      name: 'credit_ledger_source_fk',
    }),
    check(
      'credit_ledger_projection_check',
      sql`(posted_balance_before::bigint + quantity::bigint = posted_balance_after)`,
    ),
    check(
      'credit_ledger_sign_check',
      sql`((type IN ('free_grant', 'purchase', 'failure_reversal', 'chargeback_reinstatement') AND quantity > 0) OR (type IN ('consumption', 'refund_reversal', 'chargeback_reversal') AND quantity < 0) OR type = 'staff_adjustment')`,
    ),
    check(
      'credit_ledger_source_check',
      sql`(
    (type IN ('free_grant', 'staff_adjustment') AND reservation_id IS NULL AND dispatch_id IS NULL AND purchase_id IS NULL AND source_ledger_entry_id IS NULL AND source_reference IS NULL AND actor_id IS NOT NULL)
    OR (type = 'purchase' AND purchase_id IS NOT NULL AND reservation_id IS NULL AND dispatch_id IS NULL AND source_ledger_entry_id IS NULL AND source_reference IS NULL)
    OR (type = 'consumption' AND reservation_id IS NOT NULL AND dispatch_id IS NOT NULL AND purchase_id IS NULL AND source_ledger_entry_id IS NULL AND source_reference IS NULL)
    OR (type = 'failure_reversal' AND reservation_id IS NOT NULL AND dispatch_id IS NOT NULL AND purchase_id IS NULL AND source_ledger_entry_id IS NOT NULL AND source_reference IS NULL)
    OR (type IN ('refund_reversal', 'chargeback_reversal', 'chargeback_reinstatement') AND purchase_id IS NOT NULL AND reservation_id IS NULL AND dispatch_id IS NULL AND source_ledger_entry_id IS NOT NULL AND source_reference IS NOT NULL AND length(trim(source_reference)) > 0)
  )`,
    ),
    uniqueIndex('credit_ledger_free_grant_key')
      .on(table.orgId)
      .where(sql`type = 'free_grant'`),
    uniqueIndex('credit_ledger_purchase_key')
      .on(table.purchaseId)
      .where(sql`type = 'purchase'`),
    uniqueIndex('credit_ledger_reservation_source_key')
      .on(table.reservationId, table.type)
      .where(sql`type IN ('consumption', 'failure_reversal')`),
    uniqueIndex('credit_ledger_reversal_source_key')
      .on(table.purchaseId, table.type, table.sourceReference)
      .where(
        sql`type IN ('refund_reversal', 'chargeback_reversal', 'chargeback_reinstatement')`,
      ),
    index('credit_ledger_history_idx').on(
      table.orgId,
      table.createdAt,
      table.id,
    ),
    pgPolicy('credit_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
    pgPolicy('credit_tenant_read', {
      for: 'select',
      to: ['authenticated'],
      using: sql`org_id = get_user_org_id()`,
    }),
  ],
).enableRLS();
export const paymentProviderEvents = pgTable(
  'payment_provider_events',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    orgId: uuid('org_id'),
    purchaseId: uuid('purchase_id'),
    provider: text('provider').notNull(),
    providerIntentionId: text('provider_intention_id'),
    providerOrderId: text('provider_order_id'),
    providerTransactionId: text('provider_transaction_id'),
    fingerprint: text('fingerprint').notNull(),
    payloadHash: text('payload_hash').notNull(),
    verified: boolean('verified').notNull().default(false),
    resultCode: text('result_code').notNull(),
    errorCode: text('error_code'),
    retryCount: integer('retry_count').notNull().default(0),
    nextRetryAt: timestamp('next_retry_at', {
      withTimezone: true,
      mode: 'string',
    }),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'payment_provider_events_provider_check',
      sql`provider ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      'payment_provider_events_fingerprint_check',
      sql`fingerprint ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'payment_provider_events_payload_hash_check',
      sql`payload_hash ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'payment_provider_events_result_code_check',
      sql`result_code ~ '^[a-z0-9_]{1,80}$'`,
    ),
    check(
      'payment_provider_events_error_code_check',
      sql`error_code ~ '^[a-z0-9_]{1,80}$'`,
    ),
    check('payment_provider_events_retry_count_check', sql`retry_count >= 0`),
    unique('payment_event_fingerprint_key').on(
      table.provider,
      table.fingerprint,
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [creditAccounts.orgId],
      name: 'payment_event_org_fk',
    }),
    foreignKey({
      columns: [table.purchaseId, table.orgId],
      foreignColumns: [paymentPurchases.id, paymentPurchases.orgId],
      name: 'payment_event_purchase_fk',
    }),
    check(
      'payment_event_tenant_check',
      sql`(purchase_id IS NULL OR org_id IS NOT NULL)`,
    ),
    index('payment_event_retry_idx')
      .on(table.nextRetryAt, table.receivedAt)
      .where(sql`processed_at IS NULL`),
    index('payment_event_purchase_idx').on(
      table.orgId,
      table.purchaseId,
      table.receivedAt,
    ),
    pgPolicy('credit_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const billingSettlementReports = pgTable(
  'billing_settlement_reports',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    provider: text('provider').notNull().default('paymob'),
    providerReportId: text('provider_report_id').notNull(),
    revision: integer('revision').notNull().default(1),
    supersedesId: uuid('supersedes_id'),
    periodStart: timestamp('period_start', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    periodEnd: timestamp('period_end', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    settledAt: timestamp('settled_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    currency: text('currency').notNull(),
    transactionCount: integer('transaction_count').notNull(),
    grossMinor: numeric('gross_minor', { mode: 'number' }).notNull(),
    refundedMinor: numeric('refunded_minor', { mode: 'number' }).notNull(),
    chargebackMinor: numeric('chargeback_minor', { mode: 'number' }).notNull(),
    feeMinor: numeric('fee_minor', { mode: 'number' }).notNull(),
    vatMinor: numeric('vat_minor', { mode: 'number' }).notNull(),
    netMinor: numeric('net_minor', { mode: 'number' }).notNull(),
    actorId: uuid('actor_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    evidence: text('evidence').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.supersedesId],
      foreignColumns: [table.id],
      name: 'billing_settlement_reports_supersedes_id_fkey',
    }),
    unique('billing_settlement_report_revision_key').on(
      table.provider,
      table.providerReportId,
      table.revision,
    ),
    unique('billing_settlement_actor_idempotency_key').on(
      table.actorId,
      table.idempotencyKey,
    ),
    uniqueIndex('billing_settlement_supersedes_key')
      .on(table.supersedesId)
      .where(sql`supersedes_id IS NOT NULL`),
    index('billing_settlement_period_idx').on(
      table.periodStart,
      table.periodEnd,
      table.createdAt,
    ),
    pgPolicy('billing_observability_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const billingReconciliationRuns = pgTable(
  'billing_reconciliation_runs',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    runKey: text('run_key').notNull(),
    trigger: text('trigger').notNull(),
    mode: text('mode').notNull(),
    status: text('status').notNull().default('queued'),
    settlementId: uuid('settlement_id').references(
      () => billingSettlementReports.id,
    ),
    triggeredBy: uuid('triggered_by'),
    reason: text('reason'),
    candidates: integer('candidates').notNull().default(0),
    attempted: integer('attempted').notNull().default(0),
    resolved: integer('resolved').notNull().default(0),
    deferred: integer('deferred').notNull().default(0),
    findingsOpened: integer('findings_opened').notNull().default(0),
    findingsResolved: integer('findings_resolved').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    completedAt: timestamp('completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('billing_reconciliation_runs_run_key_key').on(table.runKey),
    index('billing_reconciliation_run_created_idx').on(
      table.createdAt,
      table.id,
    ),
    pgPolicy('billing_observability_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const billingReconciliationAttempts = pgTable(
  'billing_reconciliation_attempts',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    runId: uuid('run_id')
      .notNull()
      .references(() => billingReconciliationRuns.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').references(() => creditAccounts.orgId),
    purchaseId: uuid('purchase_id'),
    targetKind: text('target_kind').notNull(),
    targetKey: text('target_key').notNull(),
    outcome: text('outcome').notNull(),
    errorCode: text('error_code'),
    durationMs: integer('duration_ms').notNull().default(0),
    attemptedAt: timestamp('attempted_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.purchaseId, table.orgId],
      foreignColumns: [paymentPurchases.id, paymentPurchases.orgId],
      name: 'billing_reconciliation_attempt_purchase_fk',
    }),
    unique('billing_reconciliation_attempt_target_key').on(
      table.runId,
      table.targetKind,
      table.targetKey,
    ),
    index('billing_reconciliation_attempt_retention_idx').on(table.attemptedAt),
    index('billing_reconciliation_attempt_purchase_idx').on(
      table.orgId,
      table.purchaseId,
      table.attemptedAt,
    ),
    pgPolicy('billing_observability_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const billingReconciliationFindings = pgTable(
  'billing_reconciliation_findings',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    fingerprint: text('fingerprint').notNull(),
    orgId: uuid('org_id').references(() => creditAccounts.orgId),
    purchaseId: uuid('purchase_id'),
    settlementId: uuid('settlement_id').references(
      () => billingSettlementReports.id,
    ),
    code: text('code').notNull(),
    severity: text('severity').notNull(),
    status: text('status').notNull().default('open'),
    firstSeenAt: timestamp('first_seen_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    occurrenceCount: integer('occurrence_count').notNull().default(1),
    retryCount: integer('retry_count').notNull().default(0),
    nextAction: text('next_action').notNull(),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    safeContext: jsonb('safe_context').notNull().default({}),
    lastRunId: uuid('last_run_id').references(
      () => billingReconciliationRuns.id,
      { onDelete: 'set null' },
    ),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('billing_reconciliation_findings_fingerprint_key').on(
      table.fingerprint,
    ),
    foreignKey({
      columns: [table.purchaseId, table.orgId],
      foreignColumns: [paymentPurchases.id, paymentPurchases.orgId],
      name: 'billing_reconciliation_finding_purchase_fk',
    }),
    index('billing_reconciliation_finding_queue_idx').on(
      table.status,
      table.severity,
      table.lastSeenAt,
      table.id,
    ),
    index('billing_reconciliation_finding_org_idx').on(
      table.orgId,
      table.status,
      table.lastSeenAt,
    ),
    pgPolicy('billing_observability_service_access', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * One uploaded order file and its lifecycle. A draft holds the parsed
 * rows; commit, start and release (later stories) move it forward. The status
 * list is the epic's canonical batch state machine.
 */
export const orderImportBatches = pgTable(
  'order_import_batches',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    status: text().notNull(),
    fileName: text('file_name').notNull(),
    fileSha256: char('file_sha256', { length: 64 }).notNull(),
    fileSize: integer('file_size').notNull(),
    fileFormat: text('file_format').notNull(),
    encoding: text(),
    delimiter: text(),
    sheetName: text('sheet_name'),
    headers: jsonb().notNull(),
    rowCount: integer('row_count').notNull(),
    mapping: jsonb(),
    options: jsonb(),
    mappingProfileId: uuid('mapping_profile_id'),
    counts: jsonb().notNull().default({}),
    orderDateMin: date('order_date_min'),
    orderDateMax: date('order_date_max'),
    /** The row-rule version that last validated the batch. */
    validationVersion: integer('validation_version'),
    commitIdempotencyKey: text('commit_idempotency_key'),
    startIdempotencyKey: text('start_idempotency_key'),
    committedAt: timestamp('committed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    attestedBy: uuid('attested_by'),
    attestedAt: timestamp('attested_at', {
      withTimezone: true,
      mode: 'string',
    }),
    attestationVersion: text('attestation_version'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    pausedReason: text('paused_reason'),
    /** While a releasing batch waits out quiet hours: when sending resumes. */
    quietHoursUntil: timestamp('quiet_hours_until', {
      withTimezone: true,
      mode: 'string',
    }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true, mode: 'string' }),
    completedAt: timestamp('completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    /** Append-only transition log; written in the same UPDATE. */
    events: jsonb().notNull().default([]),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    startDeadlineAt: timestamp('start_deadline_at', {
      withTimezone: true,
      mode: 'string',
    }),
    shortCode: text('short_code').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'order_import_batches_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'order_import_batches_integration_id_fkey',
    }),
    unique('order_import_batches_id_org_id_key').on(table.id, table.orgId),
    unique('order_import_batches_commit_key').on(
      table.orgId,
      table.commitIdempotencyKey,
    ),
    unique('order_import_batches_start_key').on(
      table.orgId,
      table.startIdempotencyKey,
    ),
    unique('order_import_batches_short_code_key').on(
      table.orgId,
      table.shortCode,
    ),
    index('idx_order_import_batches_org_created').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
    ),
    index('idx_order_import_batches_releasing')
      .using('btree', table.orgId.asc().nullsLast().op('uuid_ops'))
      .where(sql`(status = 'releasing'::text)`),
    index('idx_order_import_batches_org_sha').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.fileSha256.asc().nullsLast().op('bpchar_ops'),
      table.createdAt.asc().nullsLast().op('timestamptz_ops'),
    ),
    check(
      'order_import_batches_status_check',
      sql`status = ANY (ARRAY['draft'::text, 'committing'::text, 'awaiting_start'::text, 'releasing'::text, 'paused'::text, 'completed'::text, 'stopped'::text, 'not_started'::text, 'expired'::text, 'failed'::text])`,
    ),
    check(
      'order_import_batches_file_format_check',
      sql`file_format = ANY (ARRAY['csv'::text, 'xlsx'::text])`,
    ),
    check(
      'order_import_batches_short_code_check',
      sql`short_code ~ '^[0-9A-HJKMNP-TV-Z]{6}$'::text`,
    ),
    pgPolicy('Multi-tenant order import batches', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
).enableRLS();

/** One spreadsheet row of a batch, as uploaded (`raw`) and later normalized. */
export const orderImportRows = pgTable(
  'order_import_rows',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    batchId: uuid('batch_id').notNull(),
    orgId: uuid('org_id').notNull(),
    rowNumber: integer('row_number').notNull(),
    raw: jsonb(),
    normalized: jsonb(),
    outcome: text(),
    issues: jsonb().notNull().default([]),
    includeOverride: boolean('include_override').notNull().default(false),
    dedupeKey: text('dedupe_key'),
    collapsedInto: integer('collapsed_into'),
    orderId: uuid('order_id'),
    webhookEventId: uuid('webhook_event_id'),
  },
  (table) => [
    // The composite key keeps a row inside its batch's organization.
    foreignKey({
      columns: [table.batchId, table.orgId],
      foreignColumns: [orderImportBatches.id, orderImportBatches.orgId],
      name: 'order_import_rows_batch_id_fkey',
    }).onDelete('cascade'),
    unique('order_import_rows_batch_row_key').on(
      table.batchId,
      table.rowNumber,
    ),
    index('idx_order_import_rows_batch_outcome').using(
      'btree',
      table.batchId.asc().nullsLast().op('uuid_ops'),
      table.outcome.asc().nullsLast().op('text_ops'),
      table.rowNumber.asc().nullsLast().op('int4_ops'),
    ),
    check(
      'order_import_rows_outcome_check',
      sql`outcome IS NULL OR outcome = ANY (ARRAY['ready'::text, 'invalid'::text, 'duplicate'::text, 'excluded'::text, 'imported'::text])`,
    ),
    pgPolicy('Multi-tenant order import rows', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
).enableRLS();

/**
 * A payment value's COD classification remembered per organization, whatever
 * the file's headers (0044). Keyed by `normalizePaymentValue`.
 */
export const orderImportPaymentClassifications = pgTable(
  'order_import_payment_classifications',
  {
    orgId: uuid('org_id').notNull(),
    normalizedValue: text('normalized_value').notNull(),
    classification: text().notNull(),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.orgId, table.normalizedValue],
      name: 'order_import_payment_classifications_pkey',
    }),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'order_import_payment_classifications_org_id_fkey',
    }).onDelete('cascade'),
    check(
      'order_import_payment_classifications_classification_check',
      sql`${table.classification} IN ('cod', 'not_cod')`,
    ),
    check(
      'order_import_payment_classifications_value_check',
      sql`char_length(${table.normalizedValue}) BETWEEN 1 AND 255`,
    ),
    pgPolicy('Multi-tenant order import payment classifications', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
).enableRLS();

/** A column mapping remembered per organization and header set. */
export const orderImportMappingProfiles = pgTable(
  'order_import_mapping_profiles',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    headerSignature: char('header_signature', { length: 64 }).notNull(),
    mapping: jsonb().notNull(),
    options: jsonb(),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'order_import_mapping_profiles_org_id_fkey',
    }).onDelete('cascade'),
    unique('order_import_mapping_profiles_signature_key').on(
      table.orgId,
      table.headerSignature,
    ),
    pgPolicy('Multi-tenant order import mapping profiles', {
      as: 'permissive',
      for: 'all',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
      withCheck: sql`(org_id = get_user_org_id())`,
    }),
  ],
).enableRLS();

/**
 * Server credentials for one Standalone integration. Only the
 * SHA-256 of the secret is stored; `prefix` is the non-secret lookup handle.
 * Members may read the metadata through RLS but never the hash, and only the
 * API issues or revokes keys (see the migration's grants).
 */
export const integrationApiKeys = pgTable(
  'integration_api_keys',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    prefix: text().notNull(),
    keyHash: text('key_hash').notNull(),
    name: text().notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp('last_used_at', {
      withTimezone: true,
      mode: 'string',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokedBy: uuid('revoked_by'),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'integration_api_keys_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'integration_api_keys_integration_id_fkey',
    }).onDelete('cascade'),
    unique('integration_api_keys_prefix_key').on(table.prefix),
    check(
      'integration_api_keys_prefix_check',
      sql`${table.prefix} ~ '^ak_live_[a-z0-9]{8}$'`,
    ),
    check(
      'integration_api_keys_key_hash_check',
      sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'integration_api_keys_name_check',
      sql`char_length(${table.name}) BETWEEN 1 AND 60`,
    ),
    check(
      'integration_api_keys_revoked_check',
      sql`${table.revokedBy} IS NULL OR ${table.revokedAt} IS NOT NULL`,
    ),
    index('idx_integration_api_keys_integration_revoked').using(
      'btree',
      table.integrationId.asc().nullsLast().op('uuid_ops'),
      table.revokedAt.asc().nullsLast().op('timestamptz_ops'),
    ),
    index('idx_integration_api_keys_org_created').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
    ),
    pgPolicy('Members read integration api key metadata', {
      as: 'permissive',
      for: 'select',
      to: ['authenticated'],
      using: sql`(org_id = get_user_org_id())`,
    }),
  ],
).enableRLS();

/**
 * EasyOrders install contexts. EasyOrders has no `state`
 * parameter, so a one-time token rides in the path of the callback URL; only
 * its hash is stored, bound to the organization that started the install.
 * API-only: RLS is on with no policy, and the table grants are revoked.
 */
export const easyordersPendingInstalls = pgTable(
  'easyorders_pending_installs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    callbackTokenHash: text('callback_token_hash').notNull(),
    webhookTokenHash: text('webhook_token_hash').notNull(),
    webhookTokenHint: text('webhook_token_hint').notNull(),
    // Ciphertext of the same token, handed to the connection so a disconnect
    // can rebuild the webhook addresses. Null on contexts opened before 0062.
    webhookTokenEncrypted: text('webhook_token_encrypted'),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    consumedAt: timestamp('consumed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    supersededAt: timestamp('superseded_at', {
      withTimezone: true,
      mode: 'string',
    }),
    attempts: integer().default(0).notNull(),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'easyorders_pending_installs_org_id_fkey',
    }).onDelete('cascade'),
    unique('easyorders_pending_installs_callback_token_hash_key').on(
      table.callbackTokenHash,
    ),
    unique('easyorders_pending_installs_webhook_token_hash_key').on(
      table.webhookTokenHash,
    ),
    check(
      'easyorders_pending_installs_callback_token_hash_check',
      sql`${table.callbackTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'easyorders_pending_installs_webhook_token_hash_check',
      sql`${table.webhookTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'easyorders_pending_installs_webhook_token_encrypted_check',
      sql`${table.webhookTokenEncrypted} IS NULL OR ${table.webhookTokenEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'easyorders_pending_installs_attempts_check',
      sql`${table.attempts} >= 0`,
    ),
    index('idx_easyorders_pending_installs_org_created').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
    ),
  ],
).enableRLS();

/**
 * One integration's EasyOrders credentials: ciphertext for the API
 * key and the two webhook secrets (learned from the first verified delivery,
 * or pasted by the seller), the per-install webhook URL token as a hash and
 * as ciphertext, and the store the callback claimed. Only a verified
 * claim holds the one-store slot. API-only, like the install contexts.
 */
export const easyordersConnections = pgTable(
  'easyorders_connections',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    storeId: text('store_id').notNull(),
    storeVerifiedAt: timestamp('store_verified_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // Null only on a disconnected row: a disconnect wipes every
    // credential and keeps the store id for a same-store reconnect.
    apiKeyEncrypted: text('api_key_encrypted'),
    webhookTokenHash: text('webhook_token_hash'),
    webhookTokenHint: text('webhook_token_hint'),
    // The lookup is by hash; the ciphertext only rebuilds the two webhook
    // addresses for the delete-by-URL call at disconnect. Null on rows
    // connected before 0062.
    webhookTokenEncrypted: text('webhook_token_encrypted'),
    ordersWebhookSecretEncrypted: text('orders_webhook_secret_encrypted'),
    statusWebhookSecretEncrypted: text('status_webhook_secret_encrypted'),
    disconnectedAt: timestamp('disconnected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    disconnectedBy: uuid('disconnected_by'),
    // On a disconnected row: whether EasyOrders still holds the webhooks.
    providerCleanup: text('provider_cleanup'),
    health: text().default('ok').notNull(),
    // Setup inputs: the order payload carries neither, and a
    // missing one makes an order not eligible instead of being guessed.
    currency: text(),
    phoneCountry: varchar('phone_country', { length: 2 }),
    rejectedDeliveries: integer('rejected_deliveries').default(0).notNull(),
    lastRejectedAt: timestamp('last_rejected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    connectedBy: uuid('connected_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'easyorders_connections_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'easyorders_connections_integration_id_fkey',
    }).onDelete('cascade'),
    unique('easyorders_connections_webhook_token_hash_key').on(
      table.webhookTokenHash,
    ),
    check(
      'easyorders_connections_webhook_token_hash_check',
      sql`${table.webhookTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'easyorders_connections_store_id_check',
      sql`char_length(${table.storeId}) BETWEEN 1 AND 128`,
    ),
    check(
      'easyorders_connections_health_check',
      sql`${table.health} = ANY (ARRAY['ok'::text, 'store_inactive'::text, 'credentials_rejected'::text])`,
    ),
    check(
      'easyorders_connections_currency_check',
      sql`${table.currency} IS NULL OR ${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'easyorders_connections_phone_country_check',
      sql`${table.phoneCountry} IS NULL OR ${table.phoneCountry} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'easyorders_connections_rejected_deliveries_check',
      sql`${table.rejectedDeliveries} >= 0`,
    ),
    check(
      'easyorders_connections_api_key_encrypted_check',
      sql`${table.apiKeyEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'easyorders_connections_orders_secret_encrypted_check',
      sql`${table.ordersWebhookSecretEncrypted} IS NULL OR ${table.ordersWebhookSecretEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'easyorders_connections_status_secret_encrypted_check',
      sql`${table.statusWebhookSecretEncrypted} IS NULL OR ${table.statusWebhookSecretEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'easyorders_connections_webhook_token_encrypted_check',
      sql`${table.webhookTokenEncrypted} IS NULL OR ${table.webhookTokenEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'easyorders_connections_provider_cleanup_check',
      sql`${table.providerCleanup} IS NULL OR (${table.disconnectedAt} IS NOT NULL AND ${table.providerCleanup} = ANY (ARRAY['removed'::text, 'manual'::text]))`,
    ),
    check(
      'easyorders_connections_credentials_state_check',
      sql`(${table.disconnectedAt} IS NULL AND ${table.apiKeyEncrypted} IS NOT NULL AND ${table.webhookTokenHash} IS NOT NULL AND ${table.webhookTokenHint} IS NOT NULL) OR (${table.disconnectedAt} IS NOT NULL AND ${table.apiKeyEncrypted} IS NULL AND ${table.webhookTokenHash} IS NULL AND ${table.webhookTokenHint} IS NULL AND ${table.webhookTokenEncrypted} IS NULL AND ${table.ordersWebhookSecretEncrypted} IS NULL AND ${table.statusWebhookSecretEncrypted} IS NULL AND ${table.storeVerifiedAt} IS NULL)`,
    ),
    uniqueIndex('easyorders_connections_verified_store_key')
      .on(table.storeId)
      .where(sql`${table.storeVerifiedAt} IS NOT NULL`),
    index('idx_easyorders_connections_store').using(
      'btree',
      table.storeId.asc().nullsLast().op('text_ops'),
    ),
    index('idx_easyorders_connections_org').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
  ],
).enableRLS();

/**
 * WooCommerce install contexts. The authorize link has no `state`
 * and the callback names no store, so both the organization and the store
 * come from this row: a one-time token rides in the path of the callback URL
 * and only its hash is stored, next to the canonical store URL the merchant
 * entered. The callback writes the hash of the webhook URL token here just
 * before it creates the webhooks, because the store pings the delivery URL
 * before the connection exists. API-only: RLS is on with no policy, and the
 * table grants are revoked.
 */
export const woocommercePendingInstalls = pgTable(
  'woocommerce_pending_installs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    storeUrl: text('store_url').notNull(),
    callbackTokenHash: text('callback_token_hash').notNull(),
    // Sent as `user_id`. Not a secret: it comes back in the merchant's browser.
    installReference: text('install_reference').notNull(),
    // Null until a callback is about to create the webhooks.
    webhookTokenHash: text('webhook_token_hash'),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    consumedAt: timestamp('consumed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    supersededAt: timestamp('superseded_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // While in the future, one callback is running this install's store
    // calls and a second one is refused.
    claimedUntil: timestamp('claimed_until', {
      withTimezone: true,
      mode: 'string',
    }),
    attempts: integer().default(0).notNull(),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'woocommerce_pending_installs_org_id_fkey',
    }).onDelete('cascade'),
    unique('woocommerce_pending_installs_callback_token_hash_key').on(
      table.callbackTokenHash,
    ),
    unique('woocommerce_pending_installs_install_reference_key').on(
      table.installReference,
    ),
    unique('woocommerce_pending_installs_webhook_token_hash_key').on(
      table.webhookTokenHash,
    ),
    check(
      'woocommerce_pending_installs_callback_token_hash_check',
      sql`${table.callbackTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'woocommerce_pending_installs_webhook_token_hash_check',
      sql`${table.webhookTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'woocommerce_pending_installs_install_reference_check',
      sql`${table.installReference} ~ '^[0-9]{15}$'`,
    ),
    check(
      'woocommerce_pending_installs_store_url_check',
      sql`${table.storeUrl} LIKE 'https://%' AND char_length(${table.storeUrl}) <= 255`,
    ),
    check(
      'woocommerce_pending_installs_attempts_check',
      sql`${table.attempts} >= 0`,
    ),
    index('idx_woocommerce_pending_installs_org_created').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
    ),
  ],
).enableRLS();

/**
 * One integration's WooCommerce credentials: ciphertext for the
 * consumer key, the consumer secret and the webhook secret Akeed generated,
 * the hash of the per-install delivery URL token, the two webhooks Akeed
 * created, and the canonical store URL. The store is verified at connect and
 * a verified store belongs to one integration. API-only, like the contexts.
 *
 * A disconnect keeps the row and the store URL, wipes the three
 * ciphertexts, the token hash and the webhook ids, and gives up the verified
 * slot; `woocommerce_connections_credentials_state_check` ties them together.
 */
export const woocommerceConnections = pgTable(
  'woocommerce_connections',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    storeUrl: text('store_url').notNull(),
    storeVerifiedAt: timestamp('store_verified_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // Null only while disconnected, as are the token hash and webhook ids.
    consumerKeyEncrypted: text('consumer_key_encrypted'),
    consumerSecretEncrypted: text('consumer_secret_encrypted'),
    webhookSecretEncrypted: text('webhook_secret_encrypted'),
    webhookTokenHash: text('webhook_token_hash'),
    orderCreatedWebhookId: bigint('order_created_webhook_id', {
      mode: 'number',
    }),
    orderUpdatedWebhookId: bigint('order_updated_webhook_id', {
      mode: 'number',
    }),
    // What the store last answered for each webhook, and when it was asked.
    // Nothing polls: health reads, connection checks and re-enables write it.
    orderCreatedWebhookState: text('order_created_webhook_state'),
    orderUpdatedWebhookState: text('order_updated_webhook_state'),
    webhooksCheckedAt: timestamp('webhooks_checked_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // What the store reported at connect, kept for support only.
    wooVersion: text('woo_version'),
    health: text().default('ok').notNull(),
    rejectedDeliveries: integer('rejected_deliveries').default(0).notNull(),
    lastRejectedAt: timestamp('last_rejected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    connectedBy: uuid('connected_by').notNull(),
    // An order placed before this moment never starts a verification. A
    // reconnect moves it to the reconnect.
    connectedAt: timestamp('connected_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    disconnectedAt: timestamp('disconnected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    disconnectedBy: uuid('disconnected_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'woocommerce_connections_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'woocommerce_connections_integration_id_fkey',
    }).onDelete('cascade'),
    unique('woocommerce_connections_webhook_token_hash_key').on(
      table.webhookTokenHash,
    ),
    check(
      'woocommerce_connections_webhook_token_hash_check',
      sql`${table.webhookTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'woocommerce_connections_store_url_check',
      sql`${table.storeUrl} LIKE 'https://%' AND char_length(${table.storeUrl}) <= 255`,
    ),
    check(
      'woocommerce_connections_health_check',
      sql`${table.health} = ANY (ARRAY['ok'::text, 'credentials_rejected'::text, 'permission_denied'::text])`,
    ),
    check(
      'woocommerce_connections_webhook_ids_check',
      sql`${table.orderCreatedWebhookId} > 0 AND ${table.orderUpdatedWebhookId} > 0`,
    ),
    check(
      'woocommerce_connections_woo_version_check',
      sql`${table.wooVersion} IS NULL OR char_length(${table.wooVersion}) BETWEEN 1 AND 32`,
    ),
    check(
      'woocommerce_connections_rejected_deliveries_check',
      sql`${table.rejectedDeliveries} >= 0`,
    ),
    check(
      'woocommerce_connections_consumer_key_encrypted_check',
      sql`${table.consumerKeyEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'woocommerce_connections_consumer_secret_encrypted_check',
      sql`${table.consumerSecretEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'woocommerce_connections_webhook_secret_encrypted_check',
      sql`${table.webhookSecretEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'woocommerce_connections_credentials_state_check',
      sql`(${table.disconnectedAt} IS NULL AND ${table.consumerKeyEncrypted} IS NOT NULL AND ${table.consumerSecretEncrypted} IS NOT NULL AND ${table.webhookSecretEncrypted} IS NOT NULL AND ${table.webhookTokenHash} IS NOT NULL AND ${table.orderCreatedWebhookId} IS NOT NULL AND ${table.orderUpdatedWebhookId} IS NOT NULL) OR (${table.disconnectedAt} IS NOT NULL AND ${table.consumerKeyEncrypted} IS NULL AND ${table.consumerSecretEncrypted} IS NULL AND ${table.webhookSecretEncrypted} IS NULL AND ${table.webhookTokenHash} IS NULL AND ${table.orderCreatedWebhookId} IS NULL AND ${table.orderUpdatedWebhookId} IS NULL AND ${table.orderCreatedWebhookState} IS NULL AND ${table.orderUpdatedWebhookState} IS NULL AND ${table.storeVerifiedAt} IS NULL)`,
    ),
    check(
      'woocommerce_connections_webhook_state_check',
      sql`(${table.orderCreatedWebhookState} IS NULL OR ${table.orderCreatedWebhookState} = ANY (ARRAY['active'::text, 'paused'::text, 'disabled'::text, 'missing'::text])) AND (${table.orderUpdatedWebhookState} IS NULL OR ${table.orderUpdatedWebhookState} = ANY (ARRAY['active'::text, 'paused'::text, 'disabled'::text, 'missing'::text]))`,
    ),
    uniqueIndex('woocommerce_connections_verified_store_key')
      .on(table.storeUrl)
      .where(sql`${table.storeVerifiedAt} IS NOT NULL`),
    index('idx_woocommerce_connections_org').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
    ),
  ],
).enableRLS();

/**
 * Whether a store has an outcome yet: one row per order and outcome
 * action, written only for sources whose adapter tracks synchronization. The
 * verification row keeps the local decision whatever this row says. Codes
 * only: no provider text, customer data or credential. API-only.
 */
export const commerceOutcomeSyncs = pgTable(
  'commerce_outcome_syncs',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    orderId: uuid('order_id').notNull(),
    externalOrderId: text('external_order_id').notNull(),
    correlationId: text('correlation_id').notNull(),
    action: text().notNull(),
    state: text().notNull(),
    attempts: integer().default(0).notNull(),
    deferrals: integer().default(0).notNull(),
    revision: integer().default(0).notNull(),
    desiredRevision: text('desired_revision'),
    claimToken: uuid('claim_token'),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    retryInBackground: boolean('retry_in_background').default(false).notNull(),
    requiresAssistance: boolean('requires_assistance').default(false).notNull(),
    providerStatus: text('provider_status'),
    errorCode: text('error_code'),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'commerce_outcome_syncs_org_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'commerce_outcome_syncs_integration_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'commerce_outcome_syncs_order_id_fkey',
    }).onDelete('cascade'),
    unique('commerce_outcome_syncs_source_order_action_key').on(
      table.integrationId,
      table.orderId,
      table.action,
    ),
    check(
      'commerce_outcome_syncs_action_check',
      sql`${table.action} = ANY (ARRAY['customer_confirmation'::text, 'customer_cancellation'::text, 'merchant_no_reply_cancellation'::text, 'merchant_cancellation_tagging'::text, 'automatic_no_reply_tagging'::text, 'automatic_no_whatsapp_tagging'::text, 'automatic_no_reply_cancellation'::text, 'change_request_reconciliation'::text, 'customer_message_reconciliation'::text])`,
    ),
    check(
      'commerce_outcome_syncs_state_check',
      sql`${table.state} = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text, 'unsupported'::text])`,
    ),
    check(
      'commerce_outcome_syncs_attempts_check',
      sql`${table.attempts} >= 0 AND ${table.deferrals} >= 0`,
    ),
    check(
      'commerce_outcome_syncs_provider_status_check',
      sql`${table.providerStatus} IS NULL OR char_length(${table.providerStatus}) BETWEEN 1 AND 64`,
    ),
    check(
      'commerce_outcome_syncs_error_code_check',
      sql`${table.errorCode} IS NULL OR char_length(${table.errorCode}) BETWEEN 1 AND 64`,
    ),
    index('idx_commerce_outcome_syncs_org_correlation').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.correlationId.asc().nullsLast().op('text_ops'),
    ),
    index('idx_commerce_outcome_syncs_order').using(
      'btree',
      table.orderId.asc().nullsLast().op('uuid_ops'),
    ),
  ],
).enableRLS();

/**
 * Free-form copy staff manage: acknowledgments, the nudge and the
 * name fallbacks. One row per purpose, language and style; `default` is the
 * language's text and a dialect style overrides it.
 */
export const whatsappMessageTexts = pgTable(
  'whatsapp_message_texts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    purpose: text('purpose').$type<MessageTextPurpose>().notNull(),
    language: text('language').$type<TemplateLanguage>().notNull(),
    style: text('style').default('default').notNull(),
    body: text('body').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    updatedBy: uuid('updated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('whatsapp_message_texts_purpose_language_style_key').on(
      table.purpose,
      table.language,
      table.style,
    ),
    check(
      'whatsapp_message_texts_purpose_check',
      sql`${table.purpose} IN ('ack_confirmed', 'ack_canceled', 'unresolved_reply_nudge', 'fallback_customer_name', 'fallback_store_name', 'ack_shipping', 'deposit_request', 'deposit_receipt_ack', 'deposit_confirmed', 'deposit_receipt_rejected')`,
    ),
    check(
      'whatsapp_message_texts_language_check',
      sql`${table.language} IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    check(
      'whatsapp_message_texts_style_check',
      sql`${table.style} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      'whatsapp_message_texts_body_check',
      sql`char_length(${table.body}) BETWEEN 1 AND 4096`,
    ),
    pgPolicy('Service role manages whatsapp message texts', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/** Every staff change to a free-form text, with the body before and after. */
export const whatsappMessageTextEvents = pgTable(
  'whatsapp_message_text_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    textId: uuid('text_id')
      .notNull()
      .references(() => whatsappMessageTexts.id, { onDelete: 'cascade' }),
    action: text('action').$type<'create' | 'update'>().notNull(),
    previousBody: text('previous_body'),
    body: text('body').notNull(),
    previousIsActive: boolean('previous_is_active'),
    isActive: boolean('is_active').notNull(),
    changedBy: uuid('changed_by').notNull(),
    requestId: text('request_id'),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_whatsapp_message_text_events_text_changed').on(
      table.textId,
      table.changedAt,
    ),
    check(
      'whatsapp_message_text_events_action_check',
      sql`${table.action} IN ('create', 'update')`,
    ),
    pgPolicy('Service role manages whatsapp message text events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Each acknowledgment and nudge. The unique (verification, kind)
 * is the once-per-verification rule; the row is claimed before the send.
 * Shared-number acknowledgments link a billing dispatch. Merchant-number
 * acknowledgments and nudges are unlinked and use no Akeed capacity.
 */
export const verificationServiceMessages = pgTable(
  'verification_service_messages',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    dispatchId: uuid('dispatch_id'),
    senderKind: text('sender_kind')
      .$type<'akeed_system' | 'merchant_own'>()
      .default('akeed_system')
      .notNull(),
    senderReason: text('sender_reason'),
    senderPhoneNumberId: text('sender_phone_number_id'),
    kind: text('kind').$type<ServiceMessageKind>().notNull(),
    eventKey: uuid('event_key')
      .default('00000000-0000-0000-0000-000000000000')
      .notNull(),
    // A deposit request has one row per confirmation cycle; every other kind
    // is sent once per verification and keeps cycle 1.
    confirmationCycle: integer('confirmation_cycle').default(1).notNull(),
    state: text('state')
      .$type<ServiceMessageState>()
      .default('claimed')
      .notNull(),
    skipReason: text('skip_reason').$type<ServiceMessageSkipReason>(),
    textPurpose: text('text_purpose').$type<MessageTextPurpose>(),
    textStyle: text('text_style'),
    language: text('language').$type<TemplateLanguage>(),
    providerMessageId: text('provider_message_id'),
    repliedAt: timestamp('replied_at', { withTimezone: true, mode: 'string' }),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_service_messages_verification_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.dispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
      name: 'verification_service_messages_dispatch_fkey',
    }),
    uniqueIndex('verification_service_messages_dispatch_idx')
      .on(table.dispatchId)
      .where(sql`${table.dispatchId} IS NOT NULL`),
    unique('verification_service_messages_once_key').on(
      table.verificationId,
      table.kind,
      table.confirmationCycle,
      table.eventKey,
    ),
    uniqueIndex('verification_service_messages_provider_message_idx')
      .on(table.providerMessageId)
      .where(sql`${table.providerMessageId} IS NOT NULL`),
    index('idx_verification_service_messages_org_created').on(
      table.orgId,
      table.createdAt,
    ),
    check(
      'verification_service_messages_kind_check',
      sql`${table.kind} IN ('acknowledgment', 'nudge', 'shipping_acknowledgment', 'deposit_request', 'deposit_reply')`,
    ),
    check(
      'verification_service_messages_state_check',
      sql`${table.state} IN ('claimed', 'sent', 'skipped', 'failed')`,
    ),
    check(
      'verification_service_messages_language_check',
      sql`${table.language} IS NULL OR ${table.language} IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    check(
      'verification_service_messages_sent_has_id_check',
      sql`${table.state} <> 'sent' OR ${table.providerMessageId} IS NOT NULL`,
    ),
    pgPolicy('Service role manages verification service messages', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * A typed reply that resolved to an open verification but was not read as an
 * answer. No text is stored. Unique per provider message, so a
 * redelivery is stored once.
 */
export const verificationReplyEvents = pgTable(
  'verification_reply_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    kind: text('kind').$type<'unresolved_reply'>().notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    receivedAt: timestamp('received_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_reply_events_verification_fkey',
    }).onDelete('cascade'),
    unique('verification_reply_events_provider_message_key').on(
      table.providerMessageId,
    ),
    index('idx_verification_reply_events_verification').on(
      table.verificationId,
      table.receivedAt,
    ),
    index('idx_verification_reply_events_org_received').on(
      table.orgId,
      table.receivedAt,
    ),
    check(
      'verification_reply_events_kind_check',
      sql`${table.kind} IN ('unresolved_reply')`,
    ),
    pgPolicy('Service role manages verification reply events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * The automatic cancellation of one unanswered order. One row per
 * verification: the unique key is what stops a second attempt, and the
 * status is claimed under a row lock before the store is asked.
 */
export const verificationCustomerCancellations = pgTable(
  'verification_customer_cancellations',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    orderId: uuid('order_id').notNull().unique(),
    verificationId: uuid('verification_id').notNull(),
    revision: integer().notNull(),
    status: text()
      .$type<
        import('../../shared/verification/customer-cancellation').CustomerCancellationStatus
      >()
      .default('queued')
      .notNull(),
    reason: text(),
    nextCheckAt: timestamp('next_check_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    submittedAt: timestamp('submitted_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
    }).onDelete('cascade'),
    index('verification_customer_cancellations_due_idx')
      .on(table.nextCheckAt)
      .where(sql`${table.status} IN ('queued', 'submitted')`),
    index('verification_customer_cancellations_org_idx').on(
      table.orgId,
      table.verificationId,
    ),
    pgPolicy('Service role manages customer cancellations', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const verificationAutoCancellations = pgTable(
  'verification_auto_cancellations',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    orderId: uuid('order_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    status: text('status').$type<AutoCancelStatus>().notNull(),
    reason: text('reason'),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'string' }),
    attempts: integer().default(0).notNull(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    providerOperationId: text('provider_operation_id'),
    restock: boolean('restock'),
    notifyCustomer: boolean('notify_customer'),
    dispatchedAt: timestamp('dispatched_at', {
      withTimezone: true,
      mode: 'string',
    }),
    completedAt: timestamp('completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lateReplyAt: timestamp('late_reply_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('verification_auto_cancellations_verification_key').on(
      table.verificationId,
    ),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_auto_cancellations_verification_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'verification_auto_cancellations_order_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'verification_auto_cancellations_integration_fkey',
    }).onDelete('cascade'),
    index('idx_verification_auto_cancellations_status_due').on(
      table.status,
      table.dueAt,
    ),
    index('idx_verification_auto_cancellations_org').on(
      table.orgId,
      table.verificationId,
    ),
    check(
      'verification_auto_cancellations_status_check',
      sql`${table.status} IN ('scheduled', 'paused', 'in_progress', 'awaiting_platform', 'succeeded', 'failed', 'skipped', 'stopped')`,
    ),
    check(
      'verification_auto_cancellations_attempts_check',
      sql`${table.attempts} >= 0`,
    ),
    check(
      'verification_auto_cancellations_reason_check',
      sql`${table.reason} IS NULL OR char_length(${table.reason}) BETWEEN 1 AND 64`,
    ),
    pgPolicy('Service role manages verification auto cancellations', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * A customer's request to change an order, one row per request. At most one
 * is open per verification and one exists per verification and cycle. The
 * row binds the request to the merchant, order, source, sender, outbound
 * message and confirmation cycle it answers, and records its resolution.
 */
export const verificationChangeRequests = pgTable(
  'verification_change_requests',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    orderId: uuid('order_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    confirmationCycle: integer('confirmation_cycle').notNull(),
    sourceDispatchId: uuid('source_dispatch_id').notNull(),
    sourceProviderMessageId: text('source_provider_message_id').notNull(),
    senderKind: text('sender_kind')
      .$type<'akeed_system' | 'merchant_own'>()
      .notNull(),
    senderPhoneNumberId: text('sender_phone_number_id'),
    senderConnectionId: uuid('sender_connection_id'),
    openedEventId: text('opened_event_id').notNull(),
    openedAt: timestamp('opened_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    status: text('status')
      .$type<ChangeRequestStatus>()
      .default('open')
      .notNull(),
    resolution: text('resolution').$type<ChangeRequestResolution>(),
    resolvedAt: timestamp('resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    resolvedByUserId: uuid('resolved_by_user_id'),
    lastReconfirmationError: text('last_reconfirmation_error'),
    reconfirmationState: text(
      'reconfirmation_state',
    ).$type<ReconfirmationState>(),
    reconfirmationAttempt: integer('reconfirmation_attempt')
      .default(0)
      .notNull(),
    reconfirmationRequestedAt: timestamp('reconfirmation_requested_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reconfirmationRequestedBy: uuid('reconfirmation_requested_by'),
    reconfirmationScheduledFor: timestamp('reconfirmation_scheduled_for', {
      withTimezone: true,
      mode: 'string',
    }),
    reconfirmationDispatchId: uuid('reconfirmation_dispatch_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('verification_change_requests_id_org_key').on(table.id, table.orgId),
    unique('verification_change_requests_cycle_key').on(
      table.verificationId,
      table.confirmationCycle,
    ),
    uniqueIndex('verification_change_requests_one_open')
      .on(table.verificationId)
      .where(sql`${table.status} = 'open'`),
    index('idx_verification_change_requests_org_open')
      .on(table.orgId, table.openedAt)
      .where(sql`${table.status} = 'open'`),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_change_requests_verification_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'verification_change_requests_order_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'verification_change_requests_integration_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sourceDispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
      name: 'verification_change_requests_dispatch_fkey',
    }).onDelete('cascade'),
    check(
      'verification_change_requests_cycle_check',
      sql`${table.confirmationCycle} > 0`,
    ),
    check(
      'verification_change_requests_sender_kind_check',
      sql`${table.senderKind} IN ('akeed_system', 'merchant_own')`,
    ),
    check(
      'verification_change_requests_status_check',
      sql`${table.status} IN ('open', 'resolved')`,
    ),
    check(
      'verification_change_requests_resolution_check',
      sql`(${table.status} = 'open' AND ${table.resolution} IS NULL AND ${table.resolvedAt} IS NULL) OR (${table.status} = 'resolved' AND ${table.resolvedAt} IS NOT NULL AND ${table.resolution} IN ('customer_confirmed', 'customer_canceled', 'merchant_confirmed', 'merchant_canceled', 'reconfirmation_sent'))`,
    ),
    check(
      'verification_change_requests_event_id_check',
      sql`char_length(${table.openedEventId}) BETWEEN 1 AND 256`,
    ),
    check(
      'verification_change_requests_error_check',
      sql`${table.lastReconfirmationError} IS NULL OR char_length(${table.lastReconfirmationError}) BETWEEN 1 AND 64`,
    ),
    check(
      'verification_change_requests_reconfirmation_state_check',
      sql`${table.reconfirmationState} IS NULL OR ${table.reconfirmationState} IN ('requested', 'scheduled', 'sending', 'failed')`,
    ),
    check(
      'verification_change_requests_reconfirmation_attempt_check',
      sql`${table.reconfirmationAttempt} >= 0`,
    ),
    pgPolicy('Service role manages verification change requests', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * At most one shipping notification per verification and stage. The unique
 * key turns duplicate, replayed and out-of-order store events into one row; a
 * row that can never be sent is `failed` with a reason code.
 */
export const verificationShippingNotifications = pgTable(
  'verification_shipping_notifications',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    stage: text('stage').$type<ShippingStage>().notNull(),
    trigger: text('trigger').$type<ShippingTrigger>().notNull(),
    matchedTag: text('matched_tag'),
    trackingNumber: text('tracking_number'),
    trackingUrl: text('tracking_url'),
    trackingCompany: text('tracking_company'),
    /** The random ending of the Track order short link; unique. */
    trackingCode: text('tracking_code'),
    /** What the link opens, recorded once at the first send. */
    trackingLinkKind:
      text('tracking_link_kind').$type<ShippingTrackingLinkKind>(),
    /** The first time the customer opened the link. */
    trackingOpenedAt: timestamp('tracking_opened_at', {
      withTimezone: true,
      mode: 'string',
    }),
    status: text('status')
      .$type<ShippingNotificationStatus>()
      .default('pending')
      .notNull(),
    reasonCode: text('reason_code').$type<ShippingFailureReason>(),
    dispatchId: uuid('dispatch_id'),
    /** The customer's first tap on the Shipped message; later taps are ignored. */
    customerReply: text('customer_reply').$type<ShippingCustomerReply>(),
    customerRepliedAt: timestamp('customer_replied_at', {
      withTimezone: true,
      mode: 'string',
    }),
    /**
     * When the merchant dealt with what the record asks of them: a reschedule
     * or address request, or a message that could not reach the customer.
     */
    needsActionResolvedAt: timestamp('needs_action_resolved_at', {
      withTimezone: true,
      mode: 'string',
    }),
    needsActionResolvedBy: uuid('needs_action_resolved_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('verification_shipping_notifications_stage_key').on(
      table.verificationId,
      table.stage,
    ),
    unique('verification_shipping_notifications_tracking_code_key').on(
      table.trackingCode,
    ),
    check(
      'verification_shipping_notifications_tracking_company_check',
      sql`${table.trackingCompany} IS NULL OR char_length(${table.trackingCompany}) BETWEEN 1 AND 100`,
    ),
    check(
      'verification_shipping_notifications_tracking_code_check',
      sql`${table.trackingCode} IS NULL OR ${table.trackingCode} ~ '^[A-Za-z0-9_-]{22,43}$'`,
    ),
    check(
      'verification_shipping_notifications_tracking_link_kind_check',
      sql`${table.trackingLinkKind} IS NULL OR ${table.trackingLinkKind} IN ('carrier_link', 'courier_page', 'number_only', 'none')`,
    ),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_shipping_notifications_verification_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.dispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
      name: 'verification_shipping_notifications_dispatch_fkey',
    }).onDelete('cascade'),
    check(
      'verification_shipping_notifications_stage_check',
      sql`${table.stage} IN ('shipped')`,
    ),
    check(
      'verification_shipping_notifications_trigger_check',
      sql`${table.trigger} IN ('fulfillment', 'tag')`,
    ),
    check(
      'verification_shipping_notifications_status_check',
      sql`${table.status} IN ('pending', 'sent', 'delivered', 'read', 'failed')`,
    ),
    check(
      'verification_shipping_notifications_reason_check',
      sql`(${table.status} = 'failed') = (${table.reasonCode} IS NOT NULL) AND (${table.reasonCode} IS NULL OR ${table.reasonCode} IN ('no_phone', 'not_on_whatsapp', 'allowance_low', 'no_allowance', 'order_too_old', 'order_cancelled', 'send_failed', 'template_unavailable'))`,
    ),
    check(
      'verification_shipping_notifications_tag_check',
      sql`(${table.trigger} = 'tag') = (${table.matchedTag} IS NOT NULL) AND (${table.matchedTag} IS NULL OR char_length(${table.matchedTag}) BETWEEN 1 AND 40)`,
    ),
    check(
      'verification_shipping_notifications_tracking_check',
      sql`(${table.trackingNumber} IS NULL OR char_length(${table.trackingNumber}) BETWEEN 1 AND 255) AND (${table.trackingUrl} IS NULL OR (char_length(${table.trackingUrl}) <= 2048 AND ${table.trackingUrl} LIKE 'https://%'))`,
    ),
    check(
      'verification_shipping_notifications_reply_check',
      sql`(${table.customerReply} IS NULL) = (${table.customerRepliedAt} IS NULL) AND (${table.customerReply} IS NULL OR ${table.customerReply} IN ('home', 'reschedule', 'address'))`,
    ),
    check(
      'verification_shipping_notifications_resolution_check',
      sql`${table.needsActionResolvedAt} IS NULL OR ${table.customerReply} IN ('reschedule', 'address') OR (${table.status} = 'failed' AND ${table.reasonCode} IN ('no_phone', 'not_on_whatsapp'))`,
    ),
    index('idx_shipping_notifications_needs_action')
      .on(table.orgId, table.verificationId)
      .where(
        sql`${table.needsActionResolvedAt} IS NULL AND (${table.customerReply} IN ('reschedule', 'address') OR (${table.status} = 'failed' AND ${table.reasonCode} IN ('no_phone', 'not_on_whatsapp')))`,
      ),
    pgPolicy('Service role manages verification shipping notifications', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Append-only history of change requests: who did what and when. A provider
 * event replayed against the same request is recorded once.
 */
export const verificationChangeRequestEvents = pgTable(
  'verification_change_request_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    changeRequestId: uuid('change_request_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    event: text('event').$type<ChangeRequestEvent>().notNull(),
    actorKind: text('actor_kind').$type<ChangeRequestActorKind>().notNull(),
    actorUserId: uuid('actor_user_id'),
    sourceEventId: text('source_event_id'),
    detail: jsonb('detail').default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.changeRequestId, table.orgId],
      foreignColumns: [
        verificationChangeRequests.id,
        verificationChangeRequests.orgId,
      ],
      name: 'verification_change_request_events_request_fkey',
    }).onDelete('cascade'),
    uniqueIndex('verification_change_request_events_source_event_key')
      .on(table.changeRequestId, table.sourceEventId)
      .where(sql`${table.sourceEventId} IS NOT NULL`),
    index('idx_verification_change_request_events_request').on(
      table.changeRequestId,
      table.createdAt,
    ),
    check(
      'verification_change_request_events_event_check',
      sql`${table.event} IN ('opened', 'repeat_ignored', 'resolved', 'reconfirmation_failed', 'reconfirmation_requested', 'reconfirmation_scheduled')`,
    ),
    check(
      'verification_change_request_events_actor_check',
      sql`${table.actorKind} IN ('customer', 'merchant', 'system')`,
    ),
    check(
      'verification_change_request_events_source_event_check',
      sql`${table.sourceEventId} IS NULL OR char_length(${table.sourceEventId}) BETWEEN 1 AND 256`,
    ),
    pgPolicy('Service role manages verification change request events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * The side-effect outbox of change requests, written in the transaction of
 * the transition that owes the effect: one row per request and kind.
 */
export const verificationChangeRequestEffects = pgTable(
  'verification_change_request_effects',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    changeRequestId: uuid('change_request_id').notNull(),
    kind: text('kind').$type<ChangeRequestEffectKind>().notNull(),
    status: text('status')
      .$type<ChangeRequestEffectStatus>()
      .default('pending')
      .notNull(),
    reason: text('reason'),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstAttemptAt: timestamp('first_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    emailPayload:
      jsonb('email_payload').$type<
        import('../../shared/ports/email.port').EmailMessage
      >(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    completedAt: timestamp('completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('verification_change_request_effects_kind_key').on(
      table.changeRequestId,
      table.kind,
    ),
    foreignKey({
      columns: [table.changeRequestId, table.orgId],
      foreignColumns: [
        verificationChangeRequests.id,
        verificationChangeRequests.orgId,
      ],
      name: 'verification_change_request_effects_request_fkey',
    }).onDelete('cascade'),
    index('idx_verification_change_request_effects_due')
      .on(table.kind, table.status, table.createdAt)
      .where(sql`${table.status} IN ('pending', 'in_progress')`),
    check(
      'verification_change_request_effects_kind_check',
      sql`${table.kind} IN ('customer_acknowledgment', 'merchant_email', 'platform_marker_set', 'platform_marker_clear')`,
    ),
    check(
      'verification_change_request_effects_status_check',
      sql`${table.status} IN ('pending', 'in_progress', 'done', 'skipped', 'failed')`,
    ),
    check(
      'verification_change_request_effects_attempts_check',
      sql`${table.attempts} >= 0`,
    ),
    check(
      'verification_change_request_effects_reason_check',
      sql`${table.reason} IS NULL OR char_length(${table.reason}) BETWEEN 1 AND 64`,
    ),
    pgPolicy('Service role manages verification change request effects', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Append-only audit trail of automatic cancellations: what was decided, by
 * whom (`actor_user_id` NULL is Akeed itself) and what the store answered.
 */
export const verificationAutoCancellationEvents = pgTable(
  'verification_auto_cancellation_events',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    event: text('event').$type<AutoCancelEvent>().notNull(),
    actorUserId: uuid('actor_user_id'),
    detail: jsonb('detail').default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_auto_cancellation_events_verification_fkey',
    }).onDelete('cascade'),
    index('idx_verification_auto_cancellation_events_verification').on(
      table.verificationId,
      table.createdAt,
    ),
    check(
      'verification_auto_cancellation_events_event_check',
      sql`${table.event} IN ('scheduled', 'paused', 'resumed', 'excluded', 'included', 'stopped', 'platform_checked', 'dispatch_started', 'platform_pending', 'retry_scheduled', 'succeeded', 'failed', 'skipped', 'late_reply')`,
    ),
    pgPolicy('Service role manages verification auto cancellation events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const tipsCampaigns = pgTable(
  'tips_campaigns',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    name: text('name').notNull(),
    type: text('type').$type<TipsCampaignType>().notNull(),
    status: text('status')
      .$type<TipsCampaignStatus>()
      .default('draft')
      .notNull(),
    announcementEmail: jsonb('announcement_email').$type<AnnouncementEmail>(),
    emailStoppedAt: timestamp('email_stopped_at', {
      withTimezone: true,
      mode: 'string',
    }),
    secondaryAction: jsonb('secondary_action').$type<TipsSecondaryAction>(),
    actionKind: text('action_kind').$type<'internal' | 'external'>(),
    actionRoute: text('action_route'),
    actionUrl: text('action_url'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    targetingMode: text('targeting_mode')
      .$type<TipsTargetingMode>()
      .default('filters')
      .notNull(),
    audienceFilters: jsonb('audience_filters')
      .$type<TipsAudienceFilters>()
      .default({})
      .notNull(),
    selectedOrgIds: uuid('selected_org_ids')
      .array()
      .default(sql`'{}'::uuid[]`)
      .notNull(),
    excludedOrgIds: uuid('excluded_org_ids')
      .array()
      .default(sql`'{}'::uuid[]`)
      .notNull(),
    revision: integer('revision').default(1).notNull(),
    reviewedRevision: integer('reviewed_revision'),
    reviewedAudienceHash: text('reviewed_audience_hash'),
    reviewedRecipientCount: integer('reviewed_recipient_count'),
    reviewedAt: timestamp('reviewed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    reviewedBy: uuid('reviewed_by'),
    publishedAt: timestamp('published_at', {
      withTimezone: true,
      mode: 'string',
    }),
    publishedBy: uuid('published_by'),
    publishedReviewToken: text('published_review_token'),
    recipientCount: integer('recipient_count'),
    showAsBanner: boolean('show_as_banner').default(false).notNull(),
    pausedAt: timestamp('paused_at', { withTimezone: true, mode: 'string' }),
    archivedAt: timestamp('archived_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdBy: uuid('created_by').notNull(),
    updatedBy: uuid('updated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_tips_campaigns_status_published').on(
      table.status,
      table.publishedAt.desc(),
      table.id,
    ),
    index('idx_tips_campaigns_created').on(table.createdAt.desc(), table.id),
    check(
      'tips_campaigns_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      'tips_campaigns_type_check',
      sql`${table.type} IN ('tip', 'update', 'change', 'note')`,
    ),
    check(
      'tips_campaigns_status_check',
      sql`${table.status} IN ('draft', 'published', 'paused', 'archived')`,
    ),
    check(
      'tips_campaigns_targeting_mode_check',
      sql`${table.targetingMode} IN ('direct', 'filters')`,
    ),
    check(
      'tips_campaigns_action_check',
      sql`(${table.actionKind} IS NULL AND ${table.actionRoute} IS NULL AND ${table.actionUrl} IS NULL) OR (${table.actionKind} = 'internal' AND ${table.actionRoute} ~ '^[a-z_]{1,64}$' AND ${table.actionUrl} IS NULL) OR (${table.actionKind} = 'external' AND ${table.actionRoute} IS NULL AND ${table.actionUrl} LIKE 'https://%' AND char_length(${table.actionUrl}) <= 2048)`,
    ),
    check(
      'tips_campaigns_org_lists_check',
      sql`cardinality(${table.selectedOrgIds}) <= 500 AND cardinality(${table.excludedOrgIds}) <= 500`,
    ),
    check('tips_campaigns_revision_check', sql`${table.revision} >= 1`),
    check(
      'tips_campaigns_published_check',
      sql`${table.status} IN ('draft', 'archived') OR (${table.publishedAt} IS NOT NULL AND ${table.recipientCount} IS NOT NULL)`,
    ),
    pgPolicy('Service role manages tips campaigns', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const tipsCampaignTranslations = pgTable(
  'tips_campaign_translations',
  {
    campaignId: uuid('campaign_id').notNull(),
    locale: text('locale').$type<InterfaceLocale>().notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    actionLabel: text('action_label'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.campaignId, table.locale],
      name: 'tips_campaign_translations_pkey',
    }),
    foreignKey({
      columns: [table.campaignId],
      foreignColumns: [tipsCampaigns.id],
      name: 'tips_campaign_translations_campaign_fkey',
    }).onDelete('cascade'),
    check(
      'tips_campaign_translations_locale_check',
      sql`${table.locale} IN ('ar', 'en', 'ur', 'es', 'fr', 'tr')`,
    ),
    check(
      'tips_campaign_translations_title_check',
      sql`char_length(btrim(${table.title})) BETWEEN 1 AND 80`,
    ),
    check(
      'tips_campaign_translations_description_check',
      sql`char_length(btrim(${table.description})) BETWEEN 1 AND 500`,
    ),
    check(
      'tips_campaign_translations_action_label_check',
      sql`${table.actionLabel} IS NULL OR char_length(btrim(${table.actionLabel})) BETWEEN 1 AND 30`,
    ),
    pgPolicy('Service role manages tips campaign translations', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const tipsCampaignRecipients = pgTable(
  'tips_campaign_recipients',
  {
    campaignId: uuid('campaign_id').notNull(),
    orgId: uuid('org_id').notNull(),
    deliveryGeneration: integer('delivery_generation').default(1).notNull(),
    deliveryStartedAt: timestamp('delivery_started_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    removedAt: timestamp('removed_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    firstViewedAt: timestamp('first_viewed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstClickedAt: timestamp('first_clicked_at', {
      withTimezone: true,
      mode: 'string',
    }),
    dismissedAt: timestamp('dismissed_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    primaryKey({
      columns: [table.campaignId, table.orgId],
      name: 'tips_campaign_recipients_pkey',
    }),
    foreignKey({
      columns: [table.campaignId],
      foreignColumns: [tipsCampaigns.id],
      name: 'tips_campaign_recipients_campaign_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'tips_campaign_recipients_org_fkey',
    }).onDelete('cascade'),
    index('idx_tips_campaign_recipients_org_open')
      .on(table.orgId, table.deliveryStartedAt.desc(), table.campaignId)
      .where(sql`${table.dismissedAt} IS NULL AND ${table.removedAt} IS NULL`),
    check(
      'tips_recipient_generation_check',
      sql`${table.deliveryGeneration} >= 1`,
    ),
    pgPolicy('Service role manages tips campaign recipients', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const tipsCampaignDeliveryHistory = pgTable(
  'tips_campaign_delivery_history',
  {
    campaignId: uuid('campaign_id').notNull(),
    orgId: uuid('org_id').notNull(),
    deliveryGeneration: integer('delivery_generation').notNull(),
    deliveryStartedAt: timestamp('delivery_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    firstViewedAt: timestamp('first_viewed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    firstClickedAt: timestamp('first_clicked_at', {
      withTimezone: true,
      mode: 'string',
    }),
    dismissedAt: timestamp('dismissed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    removedAt: timestamp('removed_at', { withTimezone: true, mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.campaignId, table.orgId, table.deliveryGeneration],
    }),
    foreignKey({
      columns: [table.campaignId, table.orgId],
      foreignColumns: [
        tipsCampaignRecipients.campaignId,
        tipsCampaignRecipients.orgId,
      ],
    }).onDelete('cascade'),
    check(
      'tips_campaign_delivery_history_delivery_generation_check',
      sql`${table.deliveryGeneration} >= 1`,
    ),
    pgPolicy('Service role manages tips delivery history', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/** Rows of a retired one-time notice; nothing reads them, kept for history. */
export const creditModelNotices = pgTable('credit_model_notices', {
  orgId: uuid('org_id').primaryKey().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull(),
  dismissedAt: timestamp('dismissed_at', {
    withTimezone: true,
    mode: 'string',
  }),
  emailClaimedAt: timestamp('email_claimed_at', {
    withTimezone: true,
    mode: 'string',
  }),
  emailStatus: text('email_status'),
  emailReason: text('email_reason'),
}).enableRLS();

/**
 * One row per change Meta sent, stored before the webhook is answered. API-only,
 * and text rather than jsonb so a large template ID reads back exact.
 */
export const metaWebhookEvents = pgTable(
  'meta_webhook_events',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    dedupeHash: text('dedupe_hash').notNull(),
    field: text('field'),
    wabaId: text('waba_id'),
    phoneNumberId: text('phone_number_id'),
    payload: text('payload'),
    status: text('status').default('pending').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
  },
  (table) => [
    unique('meta_webhook_events_dedupe_hash_unique').on(table.dedupeHash),
    check(
      'meta_webhook_events_status_check',
      sql`${table.status} IN ('pending', 'processing', 'succeeded', 'failed')`,
    ),
  ],
).enableRLS();

/**
 * Lifecycle of a merchant's own number. Health problems are `degradedClass`,
 * not a state, so a degraded number keeps its state and its credentials.
 */
export const WHATSAPP_CONNECTION_STATES = [
  'connecting',
  'verifying',
  'active',
  'offboarded',
  'disconnected',
] as const;
export type WhatsappConnectionState =
  (typeof WHATSAPP_CONNECTION_STATES)[number];
export type WhatsappSignupPath = 'coexistence' | 'new_number';
export type WhatsappDegradedClass = 'credentials' | 'payment' | 'restricted';
export const WHATSAPP_SETUP_STATUSES = [
  'pending',
  'running',
  'failed',
  'exhausted',
  'complete',
] as const;
export type WhatsappSetupStatus = (typeof WHATSAPP_SETUP_STATUSES)[number];
/** Setup steps, in order. `done` is reached only with status `complete`. */
export const WHATSAPP_SETUP_STEPS = [
  'subscribe',
  'verify_number',
  'register',
  'provision',
  'done',
] as const;
export type WhatsappSetupStep = (typeof WHATSAPP_SETUP_STEPS)[number];
export type WhatsappTemplateDriftReason =
  | 'registry_edited'
  | 'provider_differs';

/**
 * A merchant's own WhatsApp number, one per organization. Holds credential
 * ciphertext: never return a row through a DTO.
 */
export const whatsappConnections = pgTable(
  'whatsapp_connections',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    wabaId: text('waba_id').notNull(),
    phoneNumberId: text('phone_number_id').notNull(),
    displayPhoneNumber: text('display_phone_number'),
    signupPath: text('signup_path').$type<WhatsappSignupPath>().notNull(),
    state: text('state').$type<WhatsappConnectionState>().notNull(),
    stateReason: text('state_reason'),
    lifecycleEventAt: timestamp('lifecycle_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lifecycleEventKey: text('lifecycle_event_key'),
    disconnectCleanupUntil: timestamp('disconnect_cleanup_until', {
      withTimezone: true,
      mode: 'string',
    }),
    providerCleanup: text('provider_cleanup').$type<
      'succeeded' | 'manual_required' | 'not_needed'
    >(),
    businessTokenEncrypted: text('business_token_encrypted'),
    registrationPinEncrypted: text('registration_pin_encrypted'),
    degradedClass: text('degraded_class').$type<WhatsappDegradedClass>(),
    degradedSince: timestamp('degraded_since', {
      withTimezone: true,
      mode: 'string',
    }),
    qualityRating: text('quality_rating'),
    nameStatus: text('name_status'),
    lastHealthAt: timestamp('last_health_at', {
      withTimezone: true,
      mode: 'string',
    }),
    thankYouEnabled: boolean('thank_you_enabled').default(true).notNull(),
    connectedAt: timestamp('connected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    disconnectedAt: timestamp('disconnected_at', {
      withTimezone: true,
      mode: 'string',
    }),
    // Raised by each signup that replaces the row; fences older setup jobs.
    signupGeneration: bigint('signup_generation', { mode: 'number' })
      .default(1)
      .notNull(),
    setupStatus: text('setup_status')
      .$type<WhatsappSetupStatus>()
      .default('pending')
      .notNull(),
    setupStep: text('setup_step')
      .$type<WhatsappSetupStep>()
      .default('subscribe')
      .notNull(),
    setupAttempts: integer('setup_attempts').default(0).notNull(),
    setupLeaseUntil: timestamp('setup_lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    setupNextAttemptAt: timestamp('setup_next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    setupErrorCode: text('setup_error_code'),
    subscribedAt: timestamp('subscribed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    numberVerifiedAt: timestamp('number_verified_at', {
      withTimezone: true,
      mode: 'string',
    }),
    registeredAt: timestamp('registered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    setupCompletedAt: timestamp('setup_completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    providerIsOnBizApp: boolean('provider_is_on_biz_app'),
    providerPlatformType: text('provider_platform_type'),
    healthRevision: integer('health_revision').notNull().default(0),
    healthClaimToken: uuid('health_claim_token'),
    healthLeaseUntil: timestamp('health_lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    nextHealthAt: timestamp('next_health_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'whatsapp_connections_org_id_fkey',
    }).onDelete('cascade'),
    index('idx_whatsapp_connections_setup_due')
      .on(table.setupNextAttemptAt)
      .where(sql`${table.setupStatus} IN ('pending', 'failed', 'running')`),
    check(
      'whatsapp_connections_setup_status_check',
      sql`${table.setupStatus} IN ('pending', 'running', 'failed', 'exhausted', 'complete')`,
    ),
    check(
      'whatsapp_connections_setup_step_check',
      sql`${table.setupStep} IN ('subscribe', 'verify_number', 'register', 'provision', 'done')`,
    ),
    check(
      'whatsapp_connections_setup_attempts_check',
      sql`${table.setupAttempts} >= 0`,
    ),
    check(
      'whatsapp_connections_signup_generation_check',
      sql`${table.signupGeneration} >= 1`,
    ),
    check(
      'whatsapp_connections_setup_lease_check',
      sql`${table.setupStatus} <> 'running' OR ${table.setupLeaseUntil} IS NOT NULL`,
    ),
    check(
      'whatsapp_connections_setup_complete_check',
      sql`(${table.setupStatus} = 'complete') = (${table.setupStep} = 'done')`,
    ),
    check(
      'whatsapp_connections_setup_error_code_check',
      sql`${table.setupErrorCode} IS NULL OR ${table.setupErrorCode} ~ '^[a-z0-9_]{1,64}$'`,
    ),
    check(
      'whatsapp_connections_provider_platform_type_check',
      sql`${table.providerPlatformType} IS NULL OR ${table.providerPlatformType} ~ '^[A-Z_]{1,32}$'`,
    ),
    unique('whatsapp_connections_org_id_key').on(table.orgId),
    unique('whatsapp_connections_id_org_id_key').on(table.id, table.orgId),
    // Every state but disconnected holds the number.
    uniqueIndex('whatsapp_connections_live_phone_number_key')
      .on(table.phoneNumberId)
      .where(sql`${table.state} <> 'disconnected'`),
    index('idx_whatsapp_connections_waba').on(table.wabaId),
    uniqueIndex('whatsapp_connections_live_waba_key')
      .on(table.wabaId)
      .where(
        sql`${table.state} <> 'disconnected' OR ${table.disconnectCleanupUntil} IS NOT NULL`,
      ),
    check(
      'whatsapp_connections_waba_id_check',
      sql`${table.wabaId} ~ '^[0-9]{1,32}$'`,
    ),
    check(
      'whatsapp_connections_phone_number_id_check',
      sql`${table.phoneNumberId} ~ '^[0-9]{1,32}$'`,
    ),
    check(
      'whatsapp_connections_display_phone_number_check',
      sql`${table.displayPhoneNumber} IS NULL OR char_length(${table.displayPhoneNumber}) BETWEEN 1 AND 32`,
    ),
    check(
      'whatsapp_connections_signup_path_check',
      sql`${table.signupPath} IN ('coexistence', 'new_number')`,
    ),
    check(
      'whatsapp_connections_state_check',
      sql`${table.state} IN ('connecting', 'verifying', 'active', 'offboarded', 'disconnected')`,
    ),
    check(
      'whatsapp_connections_degraded_class_check',
      sql`${table.degradedClass} IS NULL OR ${table.degradedClass} IN ('credentials', 'payment', 'restricted')`,
    ),
    check(
      'whatsapp_connections_degraded_since_check',
      sql`(${table.degradedClass} IS NULL) = (${table.degradedSince} IS NULL)`,
    ),
    check(
      'whatsapp_connections_business_token_encrypted_check',
      sql`${table.businessTokenEncrypted} IS NULL OR ${table.businessTokenEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'whatsapp_connections_registration_pin_encrypted_check',
      sql`${table.registrationPinEncrypted} IS NULL OR ${table.registrationPinEncrypted} LIKE 'v1:%'`,
    ),
    check(
      'whatsapp_connections_credentials_check',
      sql`CASE WHEN ${table.state} = 'disconnected' THEN ${table.businessTokenEncrypted} IS NULL AND ${table.registrationPinEncrypted} IS NULL AND ${table.disconnectedAt} IS NOT NULL ELSE ${table.businessTokenEncrypted} IS NOT NULL END`,
    ),
  ],
).enableRLS();

/** Admitted inbound text; a redaction leaves only a replay tombstone until expiry. */
export const customerMessages = pgTable(
  'customer_messages',
  {
    inquiryDispatchId: uuid('inquiry_dispatch_id'),
    merchantReadAt: timestamp('merchant_read_at', {
      withTimezone: true,
      mode: 'string',
    }),
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id'),
    verificationId: uuid('verification_id'),
    providerMessageId: text('provider_message_id').notNull().unique(),
    customerPhone: text('customer_phone'),
    customerUserId: text('customer_user_id'),
    messageType: text('message_type').notNull(),
    body: text('body'),
    receivedAt: timestamp('received_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    redactedAt: timestamp('redacted_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    foreignKey({
      columns: [table.connectionId, table.orgId],
      foreignColumns: [whatsappConnections.id, whatsappConnections.orgId],
      name: 'customer_messages_connection_fkey',
    }),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'customer_messages_verification_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.inquiryDispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
      name: 'customer_messages_inquiry_dispatch_fkey',
    }),
    index('customer_messages_unread_idx')
      .on(
        table.orgId,
        table.verificationId,
        table.receivedAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.inquiryDispatchId} IS NOT NULL AND ${table.merchantReadAt} IS NULL AND ${table.redactedAt} IS NULL`,
      ),
    index('customer_messages_org_phone_idx').on(
      table.orgId,
      table.customerPhone,
    ),
    index('customer_messages_verification_idx').on(
      table.orgId,
      table.verificationId,
    ),
    index('customer_messages_expiry_idx').on(table.expiresAt),
    check(
      'customer_messages_redaction_check',
      sql`${table.redactedAt} IS NULL OR (${table.body} IS NULL AND ${table.customerPhone} IS NULL AND ${table.customerUserId} IS NULL)`,
    ),
  ],
).enableRLS();

/**
 * A merchant's reply to a customer message, sent from the number the customer
 * wrote to. Kept as long as customer messages and erased with them. Delivery
 * is read from the reply's dispatch.
 */
export const customerMessageReplies = pgTable(
  'customer_message_replies',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    verificationId: uuid('verification_id').notNull(),
    authorUserId: uuid('author_user_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    connectionId: uuid('connection_id'),
    customerPhone: text('customer_phone'),
    body: text('body'),
    state: text('state')
      .$type<'sending' | 'sent'>()
      .notNull()
      .default('sending'),
    dispatchId: uuid('dispatch_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    redactedAt: timestamp('redacted_at', {
      withTimezone: true,
      mode: 'string',
    }),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'customer_message_replies_verification_fkey',
    }).onDelete('cascade'),
    unique('customer_message_replies_idempotency_key').on(
      table.orgId,
      table.idempotencyKey,
    ),
    index('customer_message_replies_verification_idx').on(
      table.orgId,
      table.verificationId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('customer_message_replies_org_phone_idx').on(
      table.orgId,
      table.customerPhone,
    ),
    index('customer_message_replies_expiry_idx').on(table.expiresAt),
    check(
      'customer_message_replies_state_check',
      sql`${table.state} IN ('sending', 'sent')`,
    ),
    check(
      'customer_message_replies_key_check',
      sql`length(${table.idempotencyKey}) BETWEEN 8 AND 100`,
    ),
    check(
      'customer_message_replies_body_check',
      sql`${table.body} IS NULL OR char_length(${table.body}) BETWEEN 1 AND 1000`,
    ),
    check(
      'customer_message_replies_redaction_check',
      sql`${table.redactedAt} IS NULL OR (${table.body} IS NULL AND ${table.customerPhone} IS NULL)`,
    ),
  ],
).enableRLS();

/** Single-use hand-off to the signup page. Only the SHA-256 is stored. */
export const whatsappConnectTickets = pgTable(
  'whatsapp_connect_tickets',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    tokenHash: text('token_hash').notNull(),
    orgId: uuid('org_id').notNull(),
    userId: uuid('user_id').notNull(),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'whatsapp_connect_tickets_org_id_fkey',
    }).onDelete('cascade'),
    unique('whatsapp_connect_tickets_token_hash_key').on(table.tokenHash),
    index('idx_whatsapp_connect_tickets_org_created').on(
      table.orgId,
      table.createdAt.desc(),
    ),
    check(
      'whatsapp_connect_tickets_token_hash_check',
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'whatsapp_connect_tickets_expiry_check',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
).enableRLS();

/**
 * A registry template as submitted to one merchant's WhatsApp Business
 * Account. `orgId` rides in the connection foreign key, so a row cannot name
 * another organization's connection.
 */
export const whatsappConnectionTemplates = pgTable(
  'whatsapp_connection_templates',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    connectionId: uuid('connection_id').notNull(),
    orgId: uuid('org_id').notNull(),
    templateId: uuid('template_id').notNull(),
    metaTemplateId: text('meta_template_id'),
    metaLanguageCode: text('meta_language_code').notNull(),
    // Meta's status as reported, or 'not_submitted'. Only the length is
    // checked, because Meta adds statuses.
    status: text('status').default('not_submitted').notNull(),
    category: text('category'),
    quality: text('quality'),
    rejectionReason: text('rejection_reason'),
    submittedAt: timestamp('submitted_at', {
      withTimezone: true,
      mode: 'string',
    }),
    statusEventAt: timestamp('status_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lastError: text('last_error'),
    attempts: integer('attempts').default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    // SHA-256 of the registry text submitted, compared with the registry.
    submittedComponentsHash: text('submitted_components_hash'),
    driftAt: timestamp('drift_at', { withTimezone: true, mode: 'string' }),
    driftReason: text('drift_reason').$type<WhatsappTemplateDriftReason>(),
    lastSyncedAt: timestamp('last_synced_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'whatsapp_connection_templates_attempts_check',
      sql`${table.attempts} >= 0`,
    ),
    check(
      'whatsapp_connection_templates_components_hash_check',
      sql`${table.submittedComponentsHash} IS NULL OR ${table.submittedComponentsHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'whatsapp_connection_templates_drift_check',
      sql`((${table.driftAt} IS NULL) = (${table.driftReason} IS NULL)) AND (${table.driftReason} IS NULL OR ${table.driftReason} IN ('registry_edited', 'provider_differs'))`,
    ),
    check(
      'whatsapp_connection_templates_last_error_code_check',
      sql`${table.lastErrorCode} IS NULL OR ${table.lastErrorCode} ~ '^[a-z0-9_]{1,64}$'`,
    ),
    foreignKey({
      columns: [table.connectionId, table.orgId],
      foreignColumns: [whatsappConnections.id, whatsappConnections.orgId],
      name: 'whatsapp_connection_templates_connection_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.templateId],
      foreignColumns: [whatsappTemplates.id],
      name: 'whatsapp_connection_templates_template_id_fkey',
    }),
    unique('whatsapp_connection_templates_connection_template_key').on(
      table.connectionId,
      table.templateId,
    ),
    index('idx_whatsapp_connection_templates_template').on(table.templateId),
    index('idx_whatsapp_connection_templates_org').on(table.orgId),
    check(
      'whatsapp_connection_templates_meta_template_id_check',
      sql`${table.metaTemplateId} IS NULL OR ${table.metaTemplateId} ~ '^[0-9]{1,32}$'`,
    ),
    check(
      'whatsapp_connection_templates_status_check',
      sql`char_length(${table.status}) BETWEEN 1 AND 64`,
    ),
    pgPolicy('Service role manages whatsapp connection templates', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * The renewal half of a Shopify offline credential; the access token stays
 * in `integrations.access_token`. Backend-only: never selected into an API
 * response. `generation` grows on every write so a caller holding an older
 * access token can tell another worker already renewed it.
 */
export const shopifyOfflineCredentials = pgTable(
  'shopify_offline_credentials',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    credentialKind: text('credential_kind')
      .$type<'legacy' | 'expiring'>()
      .notNull(),
    refreshToken: text('refresh_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    status: text()
      .$type<'active' | 'reauth_required'>()
      .notNull()
      .default('active'),
    generation: integer().notNull().default(0),
    lastRefreshedAt: timestamp('last_refreshed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    migratedAt: timestamp('migrated_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lastErrorCode: text('last_error_code'),
    lastErrorAt: timestamp('last_error_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId],
      foreignColumns: [integrations.id],
      name: 'shopify_offline_credentials_integration_id_fkey',
    }).onDelete('cascade'),
    check(
      'shopify_offline_credentials_credential_kind_check',
      sql`${table.credentialKind} IN ('legacy','expiring')`,
    ),
    check(
      'shopify_offline_credentials_status_check',
      sql`${table.status} IN ('active','reauth_required')`,
    ),
    check(
      'shopify_offline_credentials_generation_check',
      sql`${table.generation} >= 0`,
    ),
    check(
      'shopify_offline_credentials_expiring_check',
      sql`${table.credentialKind} <> 'expiring' OR (${table.refreshToken} IS NOT NULL AND ${table.accessTokenExpiresAt} IS NOT NULL AND ${table.refreshTokenExpiresAt} IS NOT NULL)`,
    ),
    index('shopify_offline_credentials_refresh_due_idx')
      .on(table.refreshTokenExpiresAt)
      .where(
        sql`${table.credentialKind} = 'expiring' AND ${table.status} = 'active'`,
      ),
    pgPolicy('Service role manages shopify offline credentials', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const announcementEmailPreferences = pgTable(
  'announcement_email_preferences',
  {
    orgId: uuid('org_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    unsubscribedAt: timestamp('unsubscribed_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('Service role manages announcement preferences', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const announcementEmailDeliveries = pgTable(
  'announcement_email_deliveries',
  {
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => tipsCampaigns.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    status: text('status')
      .$type<'pending' | 'processing' | 'sent' | 'skipped' | 'failed'>()
      .notNull()
      .default('pending'),
    reason: text('reason'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    claimToken: uuid('claim_token'),
    firstAttemptAt: timestamp('first_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    emailPayload: jsonb('email_payload').$type<EmailMessage>(),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.campaignId, table.orgId] }),
    index('idx_announcement_email_due')
      .on(table.nextAttemptAt, table.campaignId, table.orgId)
      .where(sql`${table.status} IN ('pending', 'processing')`),
    index('idx_announcement_email_org').on(table.orgId),
    check(
      'announcement_email_status_check',
      sql`${table.status} IN ('pending', 'processing', 'sent', 'skipped', 'failed')`,
    ),
    check(
      'announcement_email_attempts_check',
      sql`${table.attempts} BETWEEN 0 AND 5`,
    ),
    pgPolicy('Service role manages announcement deliveries', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

export const announcementEmailDispatchState = pgTable(
  'announcement_email_dispatch_state',
  {
    id: integer('id').primaryKey().default(1),
    nextBatchAt: timestamp('next_batch_at', {
      withTimezone: true,
      mode: 'string',
    })
      .notNull()
      .defaultNow(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    claimToken: uuid('claim_token'),
  },
  (table) => [
    check('announcement_dispatch_singleton', sql`${table.id} = 1`),
    pgPolicy('Service role manages announcement dispatch', {
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * One outbound webhook endpoint per organization. The signing secret is only
 * stored encrypted; after a rotation the previous one stays usable until
 * `previousSecretExpiresAt` so receivers can switch without dropping events.
 * API-only: no member grants.
 */
export const outboundWebhookEndpoints = pgTable(
  'outbound_webhook_endpoints',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    orgId: uuid('org_id').notNull(),
    url: text().notNull(),
    enabled: boolean().default(true).notNull(),
    events: text().array().notNull(),
    signingSecretEncrypted: text('signing_secret_encrypted').notNull(),
    secretLast4: text('secret_last4').notNull(),
    secretRotatedAt: timestamp('secret_rotated_at', {
      withTimezone: true,
      mode: 'string',
    })
      .defaultNow()
      .notNull(),
    previousSecretEncrypted: text('previous_secret_encrypted'),
    previousSecretExpiresAt: timestamp('previous_secret_expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('outbound_webhook_endpoints_org_id_key').on(table.orgId),
    unique('outbound_webhook_endpoints_id_org_key').on(table.id, table.orgId),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: 'outbound_webhook_endpoints_org_id_fkey',
    }).onDelete('cascade'),
    check(
      'outbound_webhook_endpoints_url_check',
      sql`char_length(${table.url}) <= 2048 AND ${table.url} LIKE 'https://%'`,
    ),
    check(
      'outbound_webhook_endpoints_events_check',
      sql`cardinality(${table.events}) BETWEEN 1 AND 2 AND ${table.events} <@ ARRAY['order.confirmed', 'order.canceled']::text[]`,
    ),
    check(
      'outbound_webhook_endpoints_secret_check',
      sql`${table.signingSecretEncrypted} LIKE 'v1:%' AND ${table.secretLast4} ~ '^[A-Za-z0-9_-]{4}$'`,
    ),
    check(
      'outbound_webhook_endpoints_previous_secret_check',
      sql`(${table.previousSecretEncrypted} IS NULL) = (${table.previousSecretExpiresAt} IS NULL) AND (${table.previousSecretEncrypted} IS NULL OR ${table.previousSecretEncrypted} LIKE 'v1:%')`,
    ),
    pgPolicy('Service role manages outbound webhook endpoints', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * Outbox and delivery record of outbound webhook events. A customer answer
 * writes its event in the same transaction; `dedupeKey` keeps one event per
 * type, verification and confirmation cycle. `payload` is frozen so every
 * attempt sends the same logical body.
 */
export const outboundWebhookEvents = pgTable(
  'outbound_webhook_events',
  {
    id: text().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    endpointId: uuid('endpoint_id').notNull(),
    type: text().notNull(),
    verificationId: uuid('verification_id'),
    orderId: uuid('order_id'),
    dedupeKey: text('dedupe_key'),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    state: text().default('pending').notNull(),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }).defaultNow(),
    leaseUntil: timestamp('lease_until', {
      withTimezone: true,
      mode: 'string',
    }),
    lastAttemptAt: timestamp('last_attempt_at', {
      withTimezone: true,
      mode: 'string',
    }),
    lastStatusCode: integer('last_status_code'),
    lastErrorCode: text('last_error_code'),
    deliveredAt: timestamp('delivered_at', {
      withTimezone: true,
      mode: 'string',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' })
      .default(sql`(now() + interval '24 hours')`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('outbound_webhook_events_dedupe_key_key').on(table.dedupeKey),
    foreignKey({
      columns: [table.endpointId, table.orgId],
      foreignColumns: [
        outboundWebhookEndpoints.id,
        outboundWebhookEndpoints.orgId,
      ],
      name: 'outbound_webhook_events_endpoint_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'outbound_webhook_events_verification_fkey',
    }).onDelete('cascade'),
    check(
      'outbound_webhook_events_id_check',
      sql`${table.id} ~ '^evt_[0-9a-f]{32}$'`,
    ),
    check(
      'outbound_webhook_events_type_check',
      sql`${table.type} IN ('order.confirmed', 'order.canceled', 'webhook.test')`,
    ),
    check(
      'outbound_webhook_events_order_check',
      sql`(${table.type} = 'webhook.test') = (${table.verificationId} IS NULL) AND (${table.verificationId} IS NULL) = (${table.orderId} IS NULL) AND (${table.verificationId} IS NULL) = (${table.dedupeKey} IS NULL)`,
    ),
    check(
      'outbound_webhook_events_state_check',
      sql`${table.state} IN ('pending', 'delivering', 'delivered', 'failed', 'skipped')`,
    ),
    check(
      'outbound_webhook_events_attempts_check',
      sql`${table.attempts} BETWEEN 0 AND 100`,
    ),
    check(
      'outbound_webhook_events_status_code_check',
      sql`${table.lastStatusCode} IS NULL OR ${table.lastStatusCode} BETWEEN 100 AND 599`,
    ),
    check(
      'outbound_webhook_events_error_code_check',
      sql`${table.lastErrorCode} IS NULL OR ${table.lastErrorCode} ~ '^[a-z0-9_]{1,64}$'`,
    ),
    index('idx_outbound_webhook_events_due')
      .using(
        'btree',
        table.nextAttemptAt.asc().nullsLast().op('timestamptz_ops'),
      )
      .where(sql`${table.state} IN ('pending', 'delivering')`),
    index('idx_outbound_webhook_events_org_created').using(
      'btree',
      table.orgId.asc().nullsLast().op('uuid_ops'),
      table.createdAt.desc().nullsFirst().op('timestamptz_ops'),
    ),
    index('idx_outbound_webhook_events_created').using(
      'btree',
      table.createdAt.asc().nullsLast().op('timestamptz_ops'),
    ),
    pgPolicy('Service role manages outbound webhook events', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

/**
 * A store's COD deposit settings, one row per store. Money is in minor units of
 * the store's deposit currency. Absent, the store has never saved them.
 */
export const integrationDepositSettings = pgTable(
  'integration_deposit_settings',
  {
    integrationId: uuid('integration_id').primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    amountType: text('amount_type').$type<DepositAmountType>(),
    amountValue: bigint('amount_value', { mode: 'number' }),
    minimumOrderTotalMinor: bigint('minimum_order_total_minor', {
      mode: 'number',
    }),
    accountHolderName: text('account_holder_name'),
    instapayUrl: text('instapay_url'),
    walletNumber: text('wallet_number'),
    note: text('note'),
    overdueHours: integer('overdue_hours').default(24).notNull(),
    sendReplies: boolean('send_replies').default(true).notNull(),
    autoCancelUnpaid: boolean('auto_cancel_unpaid').default(false).notNull(),
    autoCancelRevision: integer('auto_cancel_revision').default(0).notNull(),
    autoCancelRestock: boolean('auto_cancel_restock').default(true).notNull(),
    autoCancelNotifyCustomer: boolean('auto_cancel_notify_customer')
      .default(false)
      .notNull(),
    discountOrder: boolean('discount_order').default(true).notNull(),
    updatedBy: uuid('updated_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.integrationId, table.orgId],
      foreignColumns: [integrations.id, integrations.orgId],
      name: 'integration_deposit_settings_integration_id_fkey',
    }).onDelete('cascade'),
    index('idx_integration_deposit_settings_org').on(table.orgId),
    check(
      'integration_deposit_settings_amount_check',
      sql`(${table.amountType} IS NULL AND ${table.amountValue} IS NULL) OR (${table.amountType} = 'fixed' AND ${table.amountValue} > 0) OR (${table.amountType} = 'percent' AND ${table.amountValue} BETWEEN 1 AND 90)`,
    ),
    check(
      'integration_deposit_settings_minimum_check',
      sql`${table.minimumOrderTotalMinor} IS NULL OR ${table.minimumOrderTotalMinor} >= 0`,
    ),
    check(
      'integration_deposit_settings_overdue_check',
      sql`${table.overdueHours} IN (6, 12, 24, 48)`,
    ),
    check(
      'integration_deposit_settings_text_check',
      sql`(${table.accountHolderName} IS NULL OR char_length(${table.accountHolderName}) BETWEEN 1 AND 60) AND (${table.walletNumber} IS NULL OR ${table.walletNumber} ~ '^\\+?[0-9]{1,20}$') AND (${table.note} IS NULL OR char_length(${table.note}) BETWEEN 1 AND 200) AND (${table.instapayUrl} IS NULL OR ${table.instapayUrl} LIKE 'https://%')`,
    ),
    check(
      'integration_deposit_settings_enabled_check',
      sql`NOT ${table.enabled} OR (${table.amountType} IS NOT NULL AND ${table.accountHolderName} IS NOT NULL AND (${table.instapayUrl} IS NOT NULL OR ${table.walletNumber} IS NOT NULL))`,
    ),
    pgPolicy('Service role manages deposit settings', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

function depositTimestamp(name: string) {
  return timestamp(name, { withTimezone: true, mode: 'string' });
}

/**
 * One deposit asked of a customer for one confirmation cycle. The amount and
 * currency are frozen when the customer confirms. Never deleted: a replaced
 * or canceled request is voided and kept for audit.
 */
export const verificationDeposits = pgTable(
  'verification_deposits',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    orderId: uuid('order_id').notNull(),
    confirmationCycle: integer('confirmation_cycle').notNull(),
    state: text('state').$type<DepositState>().default('pending').notNull(),
    reasonCode: text('reason_code').$type<DepositRequestFailure>(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    orderTotalMinor: bigint('order_total_minor', { mode: 'number' }).notNull(),
    amountType: text('amount_type').$type<DepositAmountType>().notNull(),
    amountValue: bigint('amount_value', { mode: 'number' }).notNull(),
    overdueHours: integer('overdue_hours').notNull(),
    // The customer's Confirm, which opened this record (provider time).
    customerConfirmedAt: timestamp('customer_confirmed_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    requestDispatchId: uuid('request_dispatch_id'),
    requestedAt: timestamp('requested_at', {
      withTimezone: true,
      mode: 'string',
    }),
    revision: integer().default(1).notNull(),
    overdueAt: depositTimestamp('overdue_at'),
    dueAt: depositTimestamp('due_at'),
    firstReceiptAt: depositTimestamp('first_receipt_at'),
    lastReceiptAt: depositTimestamp('last_receipt_at'),
    refundReviewedAt: depositTimestamp('refund_reviewed_at'),
    canceledAt: depositTimestamp('canceled_at'),
    cancelClaimedAt: depositTimestamp('cancel_claimed_at'),
    cancelSource: text('cancel_source').$type<
      'automatic' | 'merchant' | 'store'
    >(),
    cancelOperationId: text('cancel_operation_id'),
    autoCancelRevision: integer('auto_cancel_revision'),
    lastOutboundReply: text('last_outbound_reply'),
    balance:
      jsonb().$type<
        import('../../shared/deposits/deposit-handoff').DepositBalance
      >(),
    editAttempt:
      jsonb('edit_attempt').$type<
        import('../../shared/deposits/deposit-handoff').DepositEditAttempt
      >(),
    handoffState:
      text('handoff_state').$type<
        import('../../shared/deposits/deposit-handoff').DepositHandoffState
      >(),
    handoffBy: text('handoff_by'),
    handoffAt: depositTimestamp('handoff_at'),
    nextSyncAt: depositTimestamp('next_sync_at'),
    syncLeaseUntil: depositTimestamp('sync_lease_until'),
    remoteRevision: integer('remote_revision').default(0).notNull(),
    syncAttempts: integer('sync_attempts').default(0).notNull(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'string' }),
    voidedAt: timestamp('voided_at', { withTimezone: true, mode: 'string' }),
    voidReason: text('void_reason').$type<DepositVoidReason>(),
    // What the store order should show next; US-12-02 syncs it.
    desiredStoreTag: text('desired_store_tag').$type<DepositStoreTag>(),
    storeSyncState: text('store_sync_state')
      .$type<DepositStoreSyncState>()
      .default('pending')
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'verification_deposits_verification_fkey',
    }).onDelete('cascade'),
    unique('verification_deposits_cycle_key').on(
      table.verificationId,
      table.confirmationCycle,
    ),
    unique('verification_deposits_id_org_key').on(table.id, table.orgId),
    index('idx_verification_deposits_org_state').on(table.orgId, table.state),
    index('idx_verification_deposits_pending')
      .on(table.createdAt)
      .where(sql`${table.state} = 'pending'`),
    check(
      'verification_deposits_state_check',
      sql`${table.state} IN ('pending', 'requested', 'request_failed', 'receipt_received', 'received', 'receipt_rejected', 'waived', 'voided')`,
    ),
    check(
      'verification_deposits_reason_check',
      sql`(${table.state} = 'request_failed') = (${table.reasonCode} IS NOT NULL) AND (${table.reasonCode} IS NULL OR ${table.reasonCode} IN ('no_allowance', 'window_closed', 'send_failed', 'text_unavailable'))`,
    ),
    check(
      'verification_deposits_void_check',
      sql`(${table.state} = 'voided') = (${table.voidedAt} IS NOT NULL) AND (${table.voidReason} IS NULL OR ${table.voidReason} IN ('new_confirmation', 'order_canceled'))`,
    ),
    check(
      'verification_deposits_amount_check',
      sql`${table.amountMinor} > 0 AND ${table.amountMinor} < ${table.orderTotalMinor} AND ${table.currency} ~ '^[A-Z]{3}$' AND ${table.amountType} IN ('fixed', 'percent') AND ${table.confirmationCycle} > 0`,
    ),
    check(
      'verification_deposits_sync_check',
      sql`${table.storeSyncState} IN ('pending', 'synced', 'failed') AND (${table.desiredStoreTag} IS NULL OR ${table.desiredStoreTag} IN ('waiting_for_deposit', 'receipt_to_review', 'deposit_not_paid', 'deposit_received'))`,
    ),
    pgPolicy('Service role manages verification deposits', {
      as: 'permissive',
      for: 'all',
      to: ['service_role'],
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
).enableRLS();

function depositServicePolicy(name: string) {
  return pgPolicy(name, {
    as: 'permissive',
    for: 'all',
    to: ['service_role'],
    using: sql`true`,
    withCheck: sql`true`,
  });
}

export const verificationDepositReceipts = pgTable(
  'verification_deposit_receipts',
  {
    id: uuid().defaultRandom().primaryKey(),
    orgId: uuid('org_id').notNull(),
    depositId: uuid('deposit_id').notNull(),
    providerMessageId: text('provider_message_id').unique(),
    mediaId: text('media_id'),
    declaredMime: text('declared_mime'),
    declaredSize: integer('declared_size'),
    state: text()
      .$type<
        import('../../shared/deposits/deposit-handoff').DepositReceiptState
      >()
      .default('pending')
      .notNull(),
    contentType: text('content_type'),
    failureCode: text('failure_code'),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: depositTimestamp('next_attempt_at').defaultNow().notNull(),
    receivedAt: depositTimestamp('received_at').notNull(),
    createdAt: depositTimestamp('created_at').defaultNow().notNull(),
    expiresAt: depositTimestamp('expires_at').notNull(),
    ackPending: boolean('ack_pending').default(false).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.depositId, table.orgId],
      foreignColumns: [verificationDeposits.id, verificationDeposits.orgId],
      name: 'verification_deposit_receipts_deposit_id_org_id_fkey',
    }).onDelete('cascade'),
    check(
      'verification_deposit_receipts_state_check',
      sql`${table.state} IN ('pending','saved','failed','expired','redacted')`,
    ),
    index('idx_deposit_receipts_latest').on(
      table.orgId,
      table.depositId,
      table.receivedAt.desc(),
      table.id.desc(),
    ),
    index('idx_deposit_receipts_pending')
      .on(table.nextAttemptAt)
      .where(sql`${table.state} = 'pending'`),
    index('idx_deposit_receipts_expiration')
      .on(table.expiresAt)
      .where(sql`${table.state} IN ('pending','saved','failed')`),
    depositServicePolicy('Service role manages deposit receipts'),
  ],
).enableRLS();

export const verificationDepositReceiptDeletions = pgTable(
  'verification_deposit_receipt_deletions',
  {
    receiptId: uuid('receipt_id').primaryKey(),
    nextAttemptAt: depositTimestamp('next_attempt_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_deposit_receipt_deletions_due').on(table.nextAttemptAt),
    depositServicePolicy('Service role manages deposit receipt deletion'),
  ],
).enableRLS();

export const verificationDepositActions = pgTable(
  'verification_deposit_actions',
  {
    id: uuid().defaultRandom().primaryKey(),
    orgId: uuid('org_id').notNull(),
    depositId: uuid('deposit_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    action: text()
      .$type<import('../../shared/deposits/deposit-handoff').DepositAction>()
      .notNull(),
    actorId: text('actor_id').notNull(),
    expectedRevision: integer('expected_revision').notNull(),
    balance:
      jsonb().$type<
        import('../../shared/deposits/deposit-handoff').DepositBalance
      >(),
    replyPending: boolean('reply_pending').default(false).notNull(),
    createdAt: depositTimestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.depositId, table.orgId],
      foreignColumns: [verificationDeposits.id, verificationDeposits.orgId],
      name: 'verification_deposit_actions_deposit_id_org_id_fkey',
    }).onDelete('cascade'),
    unique('verification_deposit_actions_deposit_id_idempotency_key_key').on(
      table.depositId,
      table.idempotencyKey,
    ),
    index('idx_deposit_actions_reply')
      .on(table.createdAt)
      .where(sql`${table.replyPending}`),
    depositServicePolicy('Service role manages deposit actions'),
  ],
).enableRLS();

export const depositReceiptRoutingPrompts = pgTable(
  'deposit_receipt_routing_prompts',
  {
    conversationHash: text('conversation_hash').primaryKey(),
    promptedAt: depositTimestamp('prompted_at').notNull(),
  },
  () => [depositServicePolicy('Service role manages deposit routing prompts')],
).enableRLS();

/**
 * Order totals of stores whose data was deleted, so public counts never drop
 * when a store leaves. Counts only, with no store or customer identifiers.
 */
export const deletedStoreOrderTotals = pgTable(
  'deleted_store_order_totals',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    ordersCount: integer('orders_count').notNull(),
    confirmedCount: integer('confirmed_count').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'deleted_store_order_totals_counts_check',
      sql`${table.ordersCount} >= 0 AND ${table.confirmedCount} >= 0`,
    ),
  ],
);

/**
 * What a phone's customer history keeps after its stores are deleted: hashed
 * counts only. No store, order, amount, currency or timestamp finer than a
 * month, and no foreign keys, so a store delete never reaches it.
 */
export const customerPhoneArchive = pgTable(
  'customer_phone_archive',
  {
    phoneHash: text('phone_hash').primaryKey().notNull(),
    phoneCountry: char('phone_country', { length: 2 }),
    orders: integer().default(0).notNull(),
    confirmed: integer().default(0).notNull(),
    canceledByCustomer: integer('canceled_by_customer').default(0).notNull(),
    canceledOther: integer('canceled_other').default(0).notNull(),
    noReply: integer('no_reply').default(0).notNull(),
    noWhatsapp: integer('no_whatsapp').default(0).notNull(),
    shipped: integer().default(0).notNull(),
    stores: integer().default(0).notNull(),
    // What the phone's deleted stores may show other stores: each eligible
    // store's latest three confirmed, refused or no-reply outcomes.
    netOrders: integer('net_orders').default(0).notNull(),
    netConfirmed: integer('net_confirmed').default(0).notNull(),
    netRefused: integer('net_refused').default(0).notNull(),
    netNoReply: integer('net_no_reply').default(0).notNull(),
    netStores: integer('net_stores').default(0).notNull(),
    firstSeenMonth: date('first_seen_month', { mode: 'string' }).notNull(),
    lastSeenMonth: date('last_seen_month', { mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'customer_phone_archive_hash_check',
      sql`${table.phoneHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check('customer_phone_archive_orders_check', sql`${table.orders} >= 0`),
    check(
      'customer_phone_archive_confirmed_check',
      sql`${table.confirmed} >= 0`,
    ),
    check(
      'customer_phone_archive_canceled_by_customer_check',
      sql`${table.canceledByCustomer} >= 0`,
    ),
    check(
      'customer_phone_archive_canceled_other_check',
      sql`${table.canceledOther} >= 0`,
    ),
    check('customer_phone_archive_no_reply_check', sql`${table.noReply} >= 0`),
    check(
      'customer_phone_archive_no_whatsapp_check',
      sql`${table.noWhatsapp} >= 0`,
    ),
    check('customer_phone_archive_delivered_check', sql`${table.shipped} >= 0`),
    check('customer_phone_archive_stores_check', sql`${table.stores} >= 0`),
    ...(
      [
        ['net_orders', table.netOrders],
        ['net_confirmed', table.netConfirmed],
        ['net_refused', table.netRefused],
        ['net_no_reply', table.netNoReply],
        ['net_stores', table.netStores],
      ] as const
    ).map(([name, column]) =>
      check(`customer_phone_archive_${name}_check`, sql`${column} >= 0`),
    ),
    check(
      'customer_phone_archive_months_check',
      sql`extract(day FROM ${table.firstSeenMonth}) = 1 AND extract(day FROM ${table.lastSeenMonth}) = 1 AND ${table.firstSeenMonth} <= ${table.lastSeenMonth}`,
    ),
    depositServicePolicy('Service role manages customer phone archive'),
  ],
).enableRLS();

/**
 * Hashes of merchants' own numbers (an integration's WhatsApp or shop phone).
 * A daily job adds them and never removes one, so a number a merchant once
 * used never counts as a customer in another store's history.
 */
export const customerPhoneExclusions = pgTable(
  'customer_phone_exclusions',
  {
    phoneHash: text('phone_hash').primaryKey().notNull(),
    source: text().notNull(),
    firstSeenAt: depositTimestamp('first_seen_at').defaultNow().notNull(),
    refreshedAt: depositTimestamp('refreshed_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'customer_phone_exclusions_hash_check',
      sql`${table.phoneHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'customer_phone_exclusions_source_check',
      sql`${table.source} IN ('merchant_whatsapp_phone', 'shop_phone')`,
    ),
    depositServicePolicy('Service role manages customer phone exclusions'),
  ],
).enableRLS();

export const verificationOrderEditLinks = pgTable(
  'verification_order_edit_links',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    sourceDispatchId: uuid('source_dispatch_id').notNull(),
    sourceEventId: text('source_event_id').notNull(),
    expiresAt: depositTimestamp('expires_at').notNull(),
    sendStartedAt: depositTimestamp('send_started_at'),
    cancellationFinalizedAt: depositTimestamp('cancellation_finalized_at'),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sourceDispatchId, table.orgId],
      foreignColumns: [
        verificationMessageDispatches.id,
        verificationMessageDispatches.orgId,
      ],
    }).onDelete('cascade'),
    unique().on(table.orgId, table.sourceEventId),
    index('verification_order_edit_links_verification_idx').on(
      table.verificationId,
    ),
    index('verification_order_edit_links_expiry_idx').on(table.expiresAt),
    depositServicePolicy('Service role manages customer order edit links'),
  ],
).enableRLS();

export const verificationOrderEditAttempts = pgTable(
  'verification_order_edit_attempts',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    verificationId: uuid('verification_id').notNull(),
    cycle: integer('cycle').notNull(),
    submissionId: uuid('submission_id').notNull(),
    state: text()
      .$type<'preparing' | 'submitted' | 'confirmed' | 'failed'>()
      .notNull(),
    encryptedTarget: text('encrypted_target'),
    submittedAt: depositTimestamp('submitted_at'),
    checkedAt: depositTimestamp('checked_at'),
    finalizedAt: depositTimestamp('finalized_at'),
    failureCode: text('failure_code'),
    createdAt: depositTimestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
    }).onDelete('cascade'),
    unique().on(table.verificationId, table.cycle, table.submissionId),
    check(
      'verification_order_edit_attempts_state_check',
      sql`${table.state} IN ('preparing', 'submitted', 'confirmed', 'failed')`,
    ),
    index('verification_order_edit_attempts_pending_idx')
      .on(table.createdAt)
      .where(sql`${table.state} IN ('preparing', 'submitted')`),
    index('verification_order_edit_attempts_finalize_idx')
      .on(table.createdAt)
      .where(
        sql`${table.state} = 'confirmed' AND ${table.finalizedAt} IS NULL`,
      ),
    depositServicePolicy('Service role manages customer order edit attempts'),
  ],
).enableRLS();

/**
 * How each real order ended, one row per order, for a later risk score. The
 * customer is a keyed hash of the phone (`hashCustomerPhone`), never the
 * number. A background sync adds and refreshes the rows; they go with their
 * order or confirmation.
 */
export const customerOrderOutcomes = pgTable(
  'customer_order_outcomes',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid('org_id').notNull(),
    integrationId: uuid('integration_id').notNull(),
    orderId: uuid('order_id').notNull().unique(),
    verificationId: uuid('verification_id').notNull().unique(),
    phoneHash: text('phone_hash').notNull(),
    phoneCountry: char('phone_country', { length: 2 }),
    orderTotal: numeric('order_total'),
    orderCurrency: text('order_currency'),
    orderCreatedAt: depositTimestamp('order_created_at').notNull(),
    verificationCreatedAt: depositTimestamp(
      'verification_created_at',
    ).notNull(),
    status: text().notNull(),
    confirmationSource: text('confirmation_source'),
    cancellationSource: text('cancellation_source'),
    confirmedAt: depositTimestamp('confirmed_at'),
    canceledAt: depositTimestamp('canceled_at'),
    noReplyAt: depositTimestamp('no_reply_at'),
    noWhatsappAt: depositTimestamp('no_whatsapp_at'),
    shippedAt: depositTimestamp('shipped_at'),
    storeCanceledAt: depositTimestamp('store_canceled_at'),
    depositState: text('deposit_state'),
    syncedAt: depositTimestamp('synced_at').defaultNow().notNull(),
    createdAt: depositTimestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orderId, table.orgId],
      foreignColumns: [orders.id, orders.orgId],
      name: 'customer_order_outcomes_order_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.verificationId, table.orgId],
      foreignColumns: [verifications.id, verifications.orgId],
      name: 'customer_order_outcomes_verification_fkey',
    }).onDelete('cascade'),
    check(
      'customer_order_outcomes_phone_hash_check',
      sql`${table.phoneHash} ~ '^[0-9a-f]{64}$'`,
    ),
    index('customer_order_outcomes_phone_idx').on(table.phoneHash),
    index('customer_order_outcomes_org_phone_idx').on(
      table.orgId,
      table.phoneHash,
    ),
    index('customer_order_outcomes_order_created_idx').on(table.orderCreatedAt),
    index('customer_order_outcomes_verification_created_idx').on(
      table.verificationCreatedAt,
    ),
    depositServicePolicy('Service role manages customer order outcomes'),
  ],
).enableRLS();
