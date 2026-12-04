import type { ConfigService } from '@nestjs/config';

export const SHOPIFY_APP_PRICING_CONFIG = 'shopifyAppPricing';

export type ShopifyAppPricingMode = 'legacy' | 'paused' | 'hosted';

export interface ShopifyPartnerCredentials {
  partnerId: string;
  appGid: string;
  accessToken: string;
}

export interface ShopifyAppPricingConfig {
  mode: ShopifyAppPricingMode;
  appHandle: string | null;
  partner: ShopifyPartnerCredentials | null;
}

const APP_HANDLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHOP_DOMAIN = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/i;

export function parseShopifyAppPricingConfig(
  config: Record<string, unknown>,
): ShopifyAppPricingConfig {
  const read = (key: string) => {
    const value = config[key];
    return typeof value === 'string' ? value.trim() : '';
  };
  const mode = read('SHOPIFY_APP_PRICING_MODE') || 'legacy';
  const partnerId = read('SHOPIFY_PARTNER_ID');
  const appGid = read('SHOPIFY_PARTNER_APP_GID');
  const accessToken = read('SHOPIFY_PARTNER_API_ACCESS_TOKEN');
  const appHandle = read('SHOPIFY_APP_HANDLE');

  const errors: string[] = [];
  if (mode !== 'legacy' && mode !== 'paused' && mode !== 'hosted') {
    throw new Error(
      'SHOPIFY_APP_PRICING_MODE must be legacy, paused, or hosted.',
    );
  }
  if (mode === 'hosted' || partnerId || appGid || accessToken) {
    if (!/^[1-9]\d*$/.test(partnerId)) {
      errors.push('SHOPIFY_PARTNER_ID must be a numeric Partner account ID.');
    }
    if (!/^gid:\/\/shopify\/App\/[1-9]\d*$/.test(appGid)) {
      errors.push('SHOPIFY_PARTNER_APP_GID must be a Shopify App GID.');
    }
    if (!/^[!-~]+$/.test(accessToken)) {
      errors.push(
        'SHOPIFY_PARTNER_API_ACCESS_TOKEN must be a valid header value.',
      );
    }
  }
  if ((mode === 'hosted' || appHandle) && !APP_HANDLE.test(appHandle)) {
    errors.push(
      'SHOPIFY_APP_HANDLE must be the app handle from the Partner Dashboard.',
    );
  }
  if (errors.length) {
    throw new Error(
      `Invalid environment configuration:\n - ${errors.join('\n - ')}`,
    );
  }

  return {
    mode,
    appHandle: appHandle || null,
    partner: partnerId ? { partnerId, appGid, accessToken } : null,
  };
}

export function getShopifyAppPricingConfig(
  config: Pick<ConfigService, 'get'>,
): ShopifyAppPricingConfig {
  return (
    config.get<ShopifyAppPricingConfig>(SHOPIFY_APP_PRICING_CONFIG) ??
    parseShopifyAppPricingConfig({})
  );
}

export function buildShopifyHostedPricingUrl(
  shopDomain: string,
  appHandle: string | null,
): string {
  const shopHandle = SHOP_DOMAIN.exec(shopDomain)?.[1];
  if (!shopHandle || !appHandle || !APP_HANDLE.test(appHandle)) {
    throw new Error(
      'Shopify hosted pricing requires a linked shop and app handle.',
    );
  }
  return `https://admin.shopify.com/store/${shopHandle.toLowerCase()}/charges/${appHandle}/pricing_plans`;
}
