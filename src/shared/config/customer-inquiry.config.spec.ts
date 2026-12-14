import {
  CUSTOMER_INQUIRY_CONFIG,
  parseCustomerInquiryConfig,
  readCustomerInquiryConfig,
} from './customer-inquiry.config';
import { validateEnv } from './env-validation';

describe('customer inquiry config', () => {
  it('defaults the attribution window to 7 days', () => {
    expect(parseCustomerInquiryConfig({})).toEqual({ windowDays: 7 });
    expect(
      parseCustomerInquiryConfig({
        CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS: ' ',
      }),
    ).toEqual({ windowDays: 7 });
    expect(readCustomerInquiryConfig({ get: () => undefined })).toEqual({
      windowDays: 7,
    });
  });

  it('accepts whole days from 1 to 30', () => {
    for (const days of ['1', '14', '30'])
      expect(
        parseCustomerInquiryConfig({
          CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS: days,
        }),
      ).toEqual({ windowDays: Number(days) });
  });

  it.each(['0', '31', '2.5', '-1', 'seven'])('rejects %s', (days) => {
    expect(() =>
      parseCustomerInquiryConfig({
        CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS: days,
      }),
    ).toThrow('CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS');
  });

  it('is parsed by environment validation', () => {
    const env = validateEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://synthetic',
      CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS: '5',
    });
    expect(env[CUSTOMER_INQUIRY_CONFIG]).toEqual({ windowDays: 5 });
  });
});
