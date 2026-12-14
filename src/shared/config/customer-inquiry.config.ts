export const CUSTOMER_INQUIRY_CONFIG = 'customerInquiry';

/** How customer text without an explicit order reference is attributed. */
export interface CustomerInquiryConfig {
  /**
   * An unquoted message goes to the customer's latest confirmation or reminder
   * accepted within this many days. Explicit references are not limited by it.
   */
  windowDays: number;
}

export const CUSTOMER_INQUIRY_DEFAULTS: CustomerInquiryConfig = {
  windowDays: 7,
};

export function parseCustomerInquiryConfig(
  config: Record<string, unknown>,
): CustomerInquiryConfig {
  const value = config.CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS;
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return CUSTOMER_INQUIRY_DEFAULTS;
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || days < 1 || days > 30)
    throw new Error(
      'Invalid environment configuration:\n - CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS must be a whole number from 1 to 30.',
    );
  return { windowDays: days };
}

export function readCustomerInquiryConfig(config: {
  get<T>(key: string): T | undefined;
}): CustomerInquiryConfig {
  return (
    config.get<CustomerInquiryConfig>(CUSTOMER_INQUIRY_CONFIG) ??
    CUSTOMER_INQUIRY_DEFAULTS
  );
}
