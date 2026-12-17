import { validateEnv } from './env-validation';

const meta = {
  WA_ACCESS_TOKEN: 'token',
  WA_PHONE_NUMBER_ID: 'phone',
  WA_VERIFY_TOKEN: 'verify',
  META_APP_SECRET: 'a-real-secret',
  FREE_PLAN_CLAIM_PHONE_KEY: 'k'.repeat(32),
  CUSTOMER_PHONE_HASH_KEY: 'c'.repeat(32),
};

describe('validateEnv', () => {
  it('accepts optional database diagnostics and preserves their values', () => {
    expect(
      validateEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://x/db',
        DATABASE_LATENCY_PROBE: 'false',
        DATABASE_IDLE_TIMEOUT_SECONDS: '300',
      }),
    ).toMatchObject({
      DATABASE_LATENCY_PROBE: 'false',
      DATABASE_IDLE_TIMEOUT_SECONDS: '300',
    });
  });
  it('accepts a fully configured environment', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://localhost/db',
        ...meta,
      }),
    ).not.toThrow();
  });

  it('requires a free-plan claim key of at least 32 characters when deployed', () => {
    const withoutKey: Record<string, string> = { ...meta };
    delete withoutKey.FREE_PLAN_CLAIM_PHONE_KEY;
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://localhost/db',
    };
    expect(() => validateEnv({ ...base, ...withoutKey })).toThrow(
      /FREE_PLAN_CLAIM_PHONE_KEY is required/,
    );
    expect(() =>
      validateEnv({ ...base, ...meta, FREE_PLAN_CLAIM_PHONE_KEY: 'short' }),
    ).toThrow(/FREE_PLAN_CLAIM_PHONE_KEY must be at least 32/);
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://localhost/db',
        ...withoutKey,
      }),
    ).not.toThrow();
  });

  it('requires its own customer phone hash key of at least 32 characters when deployed', () => {
    const withoutKey: Record<string, string> = { ...meta };
    delete withoutKey.CUSTOMER_PHONE_HASH_KEY;
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://localhost/db',
    };
    expect(() => validateEnv({ ...base, ...withoutKey })).toThrow(
      /CUSTOMER_PHONE_HASH_KEY is required/,
    );
    expect(() =>
      validateEnv({ ...base, ...meta, CUSTOMER_PHONE_HASH_KEY: 'short' }),
    ).toThrow(/CUSTOMER_PHONE_HASH_KEY must be at least 32/);
    expect(() =>
      validateEnv({
        ...base,
        ...meta,
        CUSTOMER_PHONE_HASH_KEY: meta.FREE_PLAN_CLAIM_PHONE_KEY,
      }),
    ).toThrow(/must differ from FREE_PLAN_CLAIM_PHONE_KEY/);
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://localhost/db',
        ...withoutKey,
      }),
    ).not.toThrow();
  });

  it('accepts a numeric META_PIXEL_ID and rejects anything else', () => {
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://localhost/db',
      ...meta,
    };
    expect(() =>
      validateEnv({ ...base, META_PIXEL_ID: '2079384036148209' }),
    ).not.toThrow();
    expect(() =>
      validateEnv({ ...base, META_PIXEL_ID: 'akeed-pixel' }),
    ).toThrow(/META_PIXEL_ID must be the numeric/);
  });

  it('names every missing Meta variable rather than failing on the first', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://localhost/db',
      }),
    ).toThrow(/WA_ACCESS_TOKEN[\s\S]*META_APP_SECRET/);
  });

  it('rejects the .env.example placeholder secret outside development', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://localhost/db',
        ...meta,
        META_APP_SECRET: '07d18791af2d3a95ee5086da1d86bcbc',
      }),
    ).toThrow(/META_APP_SECRET is still set to the/);
  });

  it('tolerates the placeholder locally so a fresh checkout still boots', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://localhost/db',
        ...meta,
        META_APP_SECRET: '07d18791af2d3a95ee5086da1d86bcbc',
      }),
    ).not.toThrow();
  });

  it('does not demand Meta credentials from the test environment', () => {
    expect(() =>
      validateEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://x/db' }),
    ).not.toThrow();
  });

  it('still requires DATABASE_URL everywhere', () => {
    expect(() => validateEnv({ NODE_ENV: 'test' })).toThrow(
      /DATABASE_URL is required/,
    );
  });

  it('parses the own-number switches, off by default', () => {
    const env = validateEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://x/db',
    });
    expect(env.whatsappOwnNumber).toEqual({
      connectEnabled: false,
      sendingEnabled: false,
      embeddedSignupConfigId: null,
      metaAppId: null,
      connectPageBaseUrl: null,
      templateSubmitIntervalMs: 2_000,
      templateBatchSize: 10,
    });
  });

  it('ignores a retired own-number allowlist during startup validation', () => {
    const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x/db' };
    expect(
      validateEnv({
        ...base,
        WHATSAPP_OWN_NUMBER_PILOT_ORG_IDS:
          'YOUR_TEST_MERCHANT_ORGANIZATION_UUID',
      }).whatsappOwnNumber,
    ).toEqual(validateEnv(base).whatsappOwnNumber);
  });

  it('parses the database bounds and fails boot on a malformed one', () => {
    const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x/db' };
    expect(validateEnv(base).databaseResilience).toMatchObject({
      queryTimeoutMs: 15_000,
      watchdogEnabled: false,
      recycleEnabled: false,
    });
    expect(() =>
      validateEnv({ ...base, DATABASE_QUERY_TIMEOUT_MS: '30s' }),
    ).toThrow(/DATABASE_QUERY_TIMEOUT_MS must be a positive whole number/);
  });

  it('fails boot when own-number connect is on without its signup settings', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://x/db',
        WHATSAPP_OWN_NUMBER_CONNECT_ENABLED: 'true',
      }),
    ).toThrow(/META_EMBEDDED_SIGNUP_CONFIG_ID is required/);
  });

  it('treats a whitespace-only value as missing', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://x/db',
        ...meta,
        WA_VERIFY_TOKEN: '   ',
      }),
    ).toThrow(/WA_VERIFY_TOKEN is required/);
  });
});
