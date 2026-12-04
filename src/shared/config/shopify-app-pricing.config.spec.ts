import {
  buildShopifyHostedPricingUrl,
  parseShopifyAppPricingConfig,
} from './shopify-app-pricing.config';

const credentials = {
  SHOPIFY_PARTNER_ID: '123',
  SHOPIFY_PARTNER_APP_GID: 'gid://shopify/App/456',
  SHOPIFY_PARTNER_API_ACCESS_TOKEN: 'fixture-token',
  SHOPIFY_APP_HANDLE: 'akeed-fixture',
};

describe('Shopify App Pricing configuration', () => {
  it('defaults to legacy and permits a checkout pause without credentials', () => {
    expect(parseShopifyAppPricingConfig({})).toEqual({
      mode: 'legacy',
      appHandle: null,
      partner: null,
    });
    expect(
      parseShopifyAppPricingConfig({ SHOPIFY_APP_PRICING_MODE: 'paused' }),
    ).toMatchObject({ mode: 'paused', partner: null });
  });

  it('requires the complete hosted configuration and preserves reads when paused', () => {
    expect(() =>
      parseShopifyAppPricingConfig({ SHOPIFY_APP_PRICING_MODE: 'hosted' }),
    ).toThrow('SHOPIFY_APP_HANDLE');
    expect(
      parseShopifyAppPricingConfig({
        ...credentials,
        SHOPIFY_APP_PRICING_MODE: 'hosted',
      }),
    ).toMatchObject({ mode: 'hosted', appHandle: 'akeed-fixture' });
    expect(
      parseShopifyAppPricingConfig({
        ...credentials,
        SHOPIFY_APP_PRICING_MODE: 'paused',
      }).partner,
    ).toEqual({
      partnerId: '123',
      appGid: 'gid://shopify/App/456',
      accessToken: 'fixture-token',
    });
  });

  it.each([
    { SHOPIFY_APP_PRICING_MODE: 'coordinate' },
    { ...credentials, SHOPIFY_PARTNER_ID: '123/api' },
    { ...credentials, SHOPIFY_PARTNER_APP_GID: 'gid://shopify/Shop/456' },
    {
      ...credentials,
      SHOPIFY_PARTNER_API_ACCESS_TOKEN: 'token\r\nnext-header',
    },
    { ...credentials, SHOPIFY_APP_HANDLE: 'akeed/../elsewhere' },
  ])('rejects invalid configuration without disclosing values', (env) => {
    expect(() => parseShopifyAppPricingConfig(env)).toThrow(/SHOPIFY_/);
  });

  it('builds hosted links only from a canonical Shopify domain and app handle', () => {
    expect(
      buildShopifyHostedPricingUrl('Akeed-Test.myshopify.com', 'akeed-fixture'),
    ).toBe(
      'https://admin.shopify.com/store/akeed-test/charges/akeed-fixture/pricing_plans',
    );
    expect(() =>
      buildShopifyHostedPricingUrl(
        'akeed.myshopify.com.evil.test',
        'akeed-fixture',
      ),
    ).toThrow('requires a linked shop');
    expect(() =>
      buildShopifyHostedPricingUrl('akeed.myshopify.com', '..'),
    ).toThrow();
  });
});
