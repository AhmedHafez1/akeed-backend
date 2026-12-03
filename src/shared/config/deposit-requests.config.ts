export const DEPOSIT_REQUESTS_CONFIG = 'depositRequests';

/** Whether COD deposit requests run at all. */
export interface DepositRequestsConfig {
  /**
   * Off: the deposit settings are hidden and refused, and no order is asked
   * for a deposit. Orders already waiting for a deposit keep their record.
   */
  enabled: boolean;
}

export const DEPOSIT_REQUESTS_OFF: DepositRequestsConfig = { enabled: false };

export function parseDepositRequestsConfig(
  config: Record<string, unknown>,
): DepositRequestsConfig {
  const value = config.DEPOSIT_REQUESTS_ENABLED;
  const flag = typeof value === 'string' ? value.trim() : '';
  if (flag && flag !== 'true' && flag !== 'false')
    throw new Error(
      'Invalid environment configuration:\n - DEPOSIT_REQUESTS_ENABLED must be true or false.',
    );
  return { enabled: flag === 'true' };
}

export function readDepositRequestsConfig(config: {
  get<T>(key: string): T | undefined;
}): DepositRequestsConfig {
  return (
    config.get<DepositRequestsConfig>(DEPOSIT_REQUESTS_CONFIG) ??
    DEPOSIT_REQUESTS_OFF
  );
}
