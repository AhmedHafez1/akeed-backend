import {
  isShopifyOverageOpenFor,
  parseShopifyOverageConfig,
} from './shopify-overage.config';

describe('Shopify overage config', () => {
  it('is off with nobody in the pilot by default', () => {
    const config = parseShopifyOverageConfig({});
    expect(config.enabled).toBe(false);
    expect(config.reportDelayMs).toBe(30 * 60_000);
    expect(config.appEventsApiVersion).toBe('2026-10');
    expect(isShopifyOverageOpenFor(config, 'a.myshopify.com')).toBe(false);
  });

  it('opens only to pilot shops when on', () => {
    const config = parseShopifyOverageConfig({
      SHOPIFY_OVERAGE_ENABLED: 'true',
      SHOPIFY_OVERAGE_PILOT_SHOPS: ' A.myshopify.com, b.myshopify.com ',
    });
    expect(isShopifyOverageOpenFor(config, 'a.myshopify.com')).toBe(true);
    expect(isShopifyOverageOpenFor(config, 'B.MYSHOPIFY.COM')).toBe(true);
    expect(isShopifyOverageOpenFor(config, 'c.myshopify.com')).toBe(false);
    expect(isShopifyOverageOpenFor(config, null)).toBe(false);
  });

  it('opens to every shop only with an explicit *', () => {
    const on = { SHOPIFY_OVERAGE_ENABLED: 'true' };
    expect(
      isShopifyOverageOpenFor(parseShopifyOverageConfig(on), 'a.myshopify.com'),
    ).toBe(false);
    expect(
      isShopifyOverageOpenFor(
        parseShopifyOverageConfig({ ...on, SHOPIFY_OVERAGE_PILOT_SHOPS: '*' }),
        'a.myshopify.com',
      ),
    ).toBe(true);
  });

  it('keeps the pilot closed while the switch is off', () => {
    const config = parseShopifyOverageConfig({
      SHOPIFY_OVERAGE_PILOT_SHOPS: '*',
    });
    expect(isShopifyOverageOpenFor(config, 'a.myshopify.com')).toBe(false);
  });

  it.each([
    [{ SHOPIFY_OVERAGE_ENABLED: 'yes' }],
    [{ SHOPIFY_OVERAGE_PILOT_SHOPS: 'shop.com' }],
    [{ SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES: '-1' }],
    [{ SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES: '241' }],
    [{ SHOPIFY_APP_EVENTS_API_VERSION: '2026/10' }],
  ])('rejects %o at boot', (values) => {
    expect(() => parseShopifyOverageConfig(values)).toThrow();
  });
});
