import type { ConfigService } from '@nestjs/config';

export const SHOPIFY_OVERAGE_CONFIG = 'shopifyOverage';

/** The usage meter's event handle on every paid Shopify plan. */
export const SHOPIFY_OVERAGE_EVENT_HANDLE = 'extra-message';

/**
 * Shopify extra messages (overage). Off by default; when on, only the shops in
 * the pilot list can use it, unless the list is exactly `*`.
 */
export interface ShopifyOverageConfig {
  enabled: boolean;
  /** Lower-case `*.myshopify.com` domains, or null for every shop (`*`). */
  pilotShops: ReadonlySet<string> | null;
  /**
   * How long a settled charge waits before it is reported to Shopify, so a
   * late "failed" status usually arrives first and nothing has to be reversed.
   */
  reportDelayMs: number;
  /** App Events API version, such as `2026-10`. */
  appEventsApiVersion: string;
}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const DEFAULT_REPORT_DELAY_MINUTES = 30;
const DEFAULT_APP_EVENTS_API_VERSION = '2026-10';
const API_VERSION = /^(?:\d{4}-\d{2}|unstable)$/;

export function parseShopifyOverageConfig(
  config: Record<string, unknown>,
): ShopifyOverageConfig {
  const read = (key: string) => {
    const value = config[key];
    return typeof value === 'string' ? value.trim() : '';
  };
  const enabledRaw = read('SHOPIFY_OVERAGE_ENABLED').toLowerCase() || 'false';
  if (enabledRaw !== 'true' && enabledRaw !== 'false')
    throw new Error('SHOPIFY_OVERAGE_ENABLED must be true or false.');
  const enabled = enabledRaw === 'true';

  const pilotRaw = read('SHOPIFY_OVERAGE_PILOT_SHOPS');
  let pilotShops: Set<string> | null = new Set();
  if (pilotRaw === '*') pilotShops = null;
  else if (pilotRaw) {
    for (const entry of pilotRaw.split(',')) {
      const shop = entry.trim().toLowerCase();
      if (!SHOP_DOMAIN.test(shop))
        throw new Error(
          'SHOPIFY_OVERAGE_PILOT_SHOPS must be * or a comma-separated list of *.myshopify.com domains.',
        );
      pilotShops.add(shop);
    }
  }

  const delayRaw = read('SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES');
  const delayMinutes = delayRaw
    ? Number(delayRaw)
    : DEFAULT_REPORT_DELAY_MINUTES;
  if (!Number.isInteger(delayMinutes) || delayMinutes < 0 || delayMinutes > 240)
    throw new Error(
      'SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES must be a whole number from 0 to 240.',
    );

  const appEventsApiVersion =
    read('SHOPIFY_APP_EVENTS_API_VERSION') || DEFAULT_APP_EVENTS_API_VERSION;
  if (!API_VERSION.test(appEventsApiVersion))
    throw new Error(
      'SHOPIFY_APP_EVENTS_API_VERSION must look like 2026-10 or be unstable.',
    );

  return {
    enabled,
    pilotShops,
    reportDelayMs: delayMinutes * 60_000,
    appEventsApiVersion,
  };
}

export function getShopifyOverageConfig(
  config: Pick<ConfigService, 'get'> | undefined,
): ShopifyOverageConfig {
  return (
    config?.get<ShopifyOverageConfig>(SHOPIFY_OVERAGE_CONFIG) ??
    parseShopifyOverageConfig({})
  );
}

/** Whether the switch lets `shopDomain` use extra messages. */
export function isShopifyOverageOpenFor(
  config: ShopifyOverageConfig,
  shopDomain: string | null | undefined,
): boolean {
  if (!config.enabled) return false;
  if (config.pilotShops === null) return true;
  const shop = shopDomain?.trim().toLowerCase();
  return !!shop && config.pilotShops.has(shop);
}
