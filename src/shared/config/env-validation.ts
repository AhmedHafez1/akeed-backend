import { databaseTlsOptions } from './database-tls.config';
import {
  ANNOUNCEMENT_EMAIL_CONFIG,
  parseAnnouncementEmailConfig,
} from './announcement-email.config';
import {
  parseStandaloneCreditBillingConfig,
  STANDALONE_CREDIT_BILLING_CONFIG,
} from './standalone-credit-billing.config';
import {
  parseStandaloneBillingOperationsConfig,
  STANDALONE_BILLING_OPERATIONS_CONFIG,
} from './standalone-billing-operations.config';
import {
  parseStandaloneBillingObservabilityConfig,
  STANDALONE_BILLING_OBSERVABILITY_CONFIG,
} from './standalone-billing-observability.config';
import {
  BULK_IMPORT_CONFIG,
  parseBulkImportConfig,
} from './bulk-import.config';
import { ORDER_API_CONFIG, parseOrderApiConfig } from './order-api.config';
import { EASYORDERS_CONFIG, parseEasyOrdersConfig } from './easyorders.config';
import {
  parseWooCommerceConfig,
  WOOCOMMERCE_CONFIG,
} from './woocommerce.config';
import {
  parseWhatsappTemplateConfig,
  WHATSAPP_TEMPLATE_CONFIG,
} from './whatsapp-template.config';
import {
  MERCHANT_BRANDING_CONFIG,
  parseMerchantBrandingConfig,
} from './merchant-branding.config';
import { META_GRAPH_CONFIG, parseMetaGraphConfig } from './meta-graph.config';
import {
  META_WEBHOOK_CONFIG,
  parseMetaWebhookConfig,
} from './meta-webhook.config';
import {
  DEPOSIT_REQUESTS_CONFIG,
  parseDepositRequestsConfig,
} from './deposit-requests.config';
import {
  parseShippingNotificationsConfig,
  SHIPPING_NOTIFICATIONS_CONFIG,
} from './shipping-notifications.config';
import {
  parseUsageAlertsConfig,
  USAGE_ALERTS_CONFIG,
} from './usage-alerts.config';
import {
  parseWhatsappOwnNumberConfig,
  WHATSAPP_OWN_NUMBER_CONFIG,
} from './whatsapp-own-number.config';
import {
  DATABASE_RESILIENCE_CONFIG,
  parseDatabaseResilienceConfig,
} from './database-resilience.config';
import {
  SHOPIFY_APP_PRICING_CONFIG,
  parseShopifyAppPricingConfig,
} from './shopify-app-pricing.config';
import {
  SHOPIFY_OVERAGE_CONFIG,
  parseShopifyOverageConfig,
} from './shopify-overage.config';
import {
  CUSTOMER_INQUIRY_CONFIG,
  parseCustomerInquiryConfig,
} from './customer-inquiry.config';

/**
 * Fail-fast validation of the environment the app cannot work without.
 *
 * Nest resolves most secrets lazily, at the moment of first use. For an
 * inbound-webhook secret that is the worst possible timing: the app boots
 * clean, serves traffic, and every Meta callback is rejected by the signature
 * guard — which looks exactly like Meta never calling at all. Checking here
 * turns a silent, permanent data-loss bug into a failed deploy.
 */

/** Required in every environment. */
const REQUIRED_VARS = ['DATABASE_URL'] as const;

/**
 * Required for the WhatsApp round trip. Outbound sending and inbound
 * status/reply callbacks both break without these, so they are validated as
 * one group.
 */
const META_VARS = [
  'WA_ACCESS_TOKEN',
  'WA_PHONE_NUMBER_ID',
  'WA_VERIFY_TOKEN',
  'META_APP_SECRET',
] as const;

/**
 * Values shipped in `.env.example`. Copying that file wholesale is the normal
 * way to set up a local environment, and a placeholder secret that reaches a
 * deployed environment silently breaks inbound webhooks rather than failing
 * loudly, so these are rejected outside development.
 */
const PLACEHOLDER_VALUES = new Set([
  '07d18791af2d3a95ee5086da1d86bcbc',
  'changeme',
  'placeholder',
  'your-secret-here',
]);

export const FREE_PLAN_CLAIM_PHONE_KEY_VAR = 'FREE_PLAN_CLAIM_PHONE_KEY';
export const FREE_PLAN_CLAIM_PHONE_KEY_MIN_LENGTH = 32;
export const CUSTOMER_PHONE_HASH_KEY_VAR = 'CUSTOMER_PHONE_HASH_KEY';
export const CUSTOMER_PHONE_HASH_KEY_MIN_LENGTH = 32;

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0;
}

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const read = (key: string): string | undefined => {
    const value = config[key];
    return typeof value === 'string' ? value : undefined;
  };

  databaseTlsOptions(read('DATABASE_TLS_CA') ?? '');
  const nodeEnv = read('NODE_ENV') ?? 'development';
  const isProductionLike = nodeEnv !== 'development' && nodeEnv !== 'test';
  const errors: string[] = [];

  for (const key of REQUIRED_VARS) {
    if (isBlank(read(key))) errors.push(`${key} is required.`);
  }

  // Tests stub the messaging port outright and never reach Meta, so requiring
  // real credentials there would only make the suite need secrets it does not use.
  if (nodeEnv !== 'test') {
    for (const key of META_VARS) {
      const value = read(key);
      if (isBlank(value)) {
        errors.push(
          `${key} is required — without it WhatsApp delivery, read and reply callbacks are silently dropped.`,
        );
        continue;
      }
      if (isProductionLike && PLACEHOLDER_VALUES.has(value!.trim())) {
        errors.push(
          `${key} is still set to the ${'`'}.env.example${'`'} placeholder. Set the real value from the Meta app dashboard.`,
        );
      }
    }
  }

  // Free-plan claims keep a keyed hash of the merchant's number. Changing the
  // key later would let every number claim again, so a deployment must set a
  // real one; development and tests fall back to a fixed local key.
  const claimPhoneKey = read(FREE_PLAN_CLAIM_PHONE_KEY_VAR)?.trim();
  if (isProductionLike && isBlank(claimPhoneKey)) {
    errors.push(
      `${FREE_PLAN_CLAIM_PHONE_KEY_VAR} is required — without it the Starter plan cannot be limited to one claim per WhatsApp number.`,
    );
  } else if (
    claimPhoneKey &&
    claimPhoneKey.length < FREE_PLAN_CLAIM_PHONE_KEY_MIN_LENGTH
  ) {
    errors.push(
      `${FREE_PLAN_CLAIM_PHONE_KEY_VAR} must be at least ${FREE_PLAN_CLAIM_PHONE_KEY_MIN_LENGTH} characters.`,
    );
  } else if (
    isProductionLike &&
    claimPhoneKey &&
    PLACEHOLDER_VALUES.has(claimPhoneKey)
  ) {
    errors.push(
      `${FREE_PLAN_CLAIM_PHONE_KEY_VAR} is still set to the ${'`'}.env.example${'`'} placeholder.`,
    );
  }

  // Customer history keeps a keyed hash of each customer's phone. Changing the
  // key later would split every customer's history, so a deployment must set
  // a real one; development and tests fall back to a fixed local key.
  const customerPhoneKey = read(CUSTOMER_PHONE_HASH_KEY_VAR)?.trim();
  if (isProductionLike && isBlank(customerPhoneKey)) {
    errors.push(
      `${CUSTOMER_PHONE_HASH_KEY_VAR} is required — without it customer history cannot recognise a returning customer.`,
    );
  } else if (
    customerPhoneKey &&
    customerPhoneKey.length < CUSTOMER_PHONE_HASH_KEY_MIN_LENGTH
  ) {
    errors.push(
      `${CUSTOMER_PHONE_HASH_KEY_VAR} must be at least ${CUSTOMER_PHONE_HASH_KEY_MIN_LENGTH} characters.`,
    );
  } else if (
    isProductionLike &&
    customerPhoneKey &&
    PLACEHOLDER_VALUES.has(customerPhoneKey)
  ) {
    errors.push(
      `${CUSTOMER_PHONE_HASH_KEY_VAR} is still set to the ${'`'}.env.example${'`'} placeholder.`,
    );
  } else if (isProductionLike && customerPhoneKey === claimPhoneKey) {
    errors.push(
      `${CUSTOMER_PHONE_HASH_KEY_VAR} must differ from ${FREE_PLAN_CLAIM_PHONE_KEY_VAR}.`,
    );
  }

  // Optional: the Conversions API stays off unless the Pixel and token are set.
  const metaPixelId = read('META_PIXEL_ID')?.trim();
  if (metaPixelId && !/^\d+$/.test(metaPixelId)) {
    errors.push('META_PIXEL_ID must be the numeric Meta Pixel (dataset) ID.');
  }

  const productEditPilot = read('SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS')?.trim();
  if (
    productEditPilot &&
    !productEditPilot
      .split(',')
      .every(
        (id) =>
          id.trim() === '*' ||
          /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id.trim()),
      )
  ) {
    errors.push(
      'SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS must be * or a comma-separated list of organization UUIDs.',
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n - ${errors.join('\n - ')}`,
    );
  }

  return {
    ...config,
    [STANDALONE_CREDIT_BILLING_CONFIG]:
      parseStandaloneCreditBillingConfig(config),
    [STANDALONE_BILLING_OPERATIONS_CONFIG]:
      parseStandaloneBillingOperationsConfig(config),
    [STANDALONE_BILLING_OBSERVABILITY_CONFIG]:
      parseStandaloneBillingObservabilityConfig(config),
    [BULK_IMPORT_CONFIG]: parseBulkImportConfig(config),
    [ORDER_API_CONFIG]: parseOrderApiConfig(config),
    [EASYORDERS_CONFIG]: parseEasyOrdersConfig(config),
    [WOOCOMMERCE_CONFIG]: parseWooCommerceConfig(config),
    [WHATSAPP_TEMPLATE_CONFIG]: parseWhatsappTemplateConfig(config),
    [MERCHANT_BRANDING_CONFIG]: parseMerchantBrandingConfig(config),
    [USAGE_ALERTS_CONFIG]: parseUsageAlertsConfig(config),
    [ANNOUNCEMENT_EMAIL_CONFIG]: parseAnnouncementEmailConfig(config),
    [META_GRAPH_CONFIG]: parseMetaGraphConfig(config),
    [META_WEBHOOK_CONFIG]: parseMetaWebhookConfig(config),
    [SHIPPING_NOTIFICATIONS_CONFIG]: parseShippingNotificationsConfig(config),
    [DEPOSIT_REQUESTS_CONFIG]: parseDepositRequestsConfig(config),
    [WHATSAPP_OWN_NUMBER_CONFIG]: parseWhatsappOwnNumberConfig(config),
    [DATABASE_RESILIENCE_CONFIG]: parseDatabaseResilienceConfig(config),
    [SHOPIFY_APP_PRICING_CONFIG]: parseShopifyAppPricingConfig(config),
    [SHOPIFY_OVERAGE_CONFIG]: parseShopifyOverageConfig(config),
    [CUSTOMER_INQUIRY_CONFIG]: parseCustomerInquiryConfig(config),
  };
}
