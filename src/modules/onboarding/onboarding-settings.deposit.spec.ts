import { usageAccountingFixture } from '../../../test/contracts/usage-accounting-fixture';
import { seededTemplateRegistry } from '../../shared/messaging/testing/seeded-template-registry';
import { DEFAULT_DEPOSIT_SETTINGS } from '../../shared/deposits/deposit.types';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { DepositSettingsService } from '../deposits/deposit-settings.service';
import { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import { OnboardingService } from './onboarding.service';

const owner: AuthenticatedUser = {
  userId: '6b0f6f3a-2a54-4f43-9d3c-0f6c1c3c9a11',
  orgId: 'org-1',
  role: 'owner',
  source: 'supabase',
};
const viewer: AuthenticatedUser = { ...owner, role: 'viewer' };

const egyptianStore = {
  id: 'int-1',
  orgId: 'org-1',
  platformType: 'shopify',
  platformStoreUrl: 'merchant.myshopify.com',
  isActive: true,
  billingStatus: 'active',
  billingPlanId: 'basic',
  billingActivatedAt: '2026-05-01T00:00:00.000Z',
  onboardingStatus: 'completed',
  isAutoVerifyEnabled: true,
  defaultLanguage: 'auto',
  codTemplateArVariant: 'standard',
  codTemplateEnVariant: 'friendly',
  merchantWhatsappPhone: '+201148675077',
  allowanceCountryCode: null,
  countryCode: 'EG',
  storeName: 'Akeed Fashion',
  shippingCurrency: 'egp',
};
const saudiStore = {
  ...egyptianStore,
  merchantWhatsappPhone: '+966500000000',
  countryCode: 'SA',
};

function build(options: {
  switchOn?: boolean;
  store?: Record<string, unknown>;
}) {
  const store = options.store ?? egyptianStore;
  const repository = {
    find: jest.fn().mockResolvedValue({ ...DEFAULT_DEPOSIT_SETTINGS }),
    save: jest.fn().mockResolvedValue(undefined),
  };
  const deposits = new DepositSettingsService(
    {
      get: (name: string) =>
        name === 'depositRequests'
          ? { enabled: options.switchOn !== false }
          : undefined,
    } as never,
    repository as never,
  );
  const onboardingState = {
    resolveCurrentIntegration: jest.fn().mockResolvedValue(store),
    prefillStoreNameIfMissing: jest.fn().mockResolvedValue(store),
    toState: jest.fn().mockReturnValue({ integrationId: 'int-1' }),
    updateSettings: jest.fn().mockResolvedValue(undefined),
  };
  const registry = seededTemplateRegistry();
  const service = new OnboardingService(
    onboardingState as never,
    {
      getBillingPlans: jest
        .fn()
        .mockResolvedValue({ plans: [], isFreePlanClaimed: false }),
    } as never,
    new BillingEntitlementService(
      {
        getEntitlementSource: jest.fn().mockResolvedValue(store),
        getIntegrationUsageForPeriod: jest
          .fn()
          .mockResolvedValue({ consumedCount: 0, includedLimit: 300 }),
      } as never,
      usageAccountingFixture(),
    ),
    {
      readStatus: jest.fn().mockResolvedValue(null),
      messagePrices: () => ({
        akeedMessagePriceMinor: 100,
        ownNumberMessagePriceMinor: 50,
      }),
    } as never,
    registry as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    deposits,
  );
  jest.spyOn(service, 'getState').mockResolvedValue({} as never);
  return { service, repository, onboardingState };
}

const validDeposit = {
  enabled: true,
  amountType: 'fixed',
  amountValue: 50,
  accountHolderName: 'Ahmed',
  instapayUrl: 'https://ipn.eg/S/merchant/instapay/AbC123',
};

describe('/api/settings: deposit settings', () => {
  it('shows the deposit settings to an Egyptian Shopify store', async () => {
    const { service } = build({});
    const settings = await service.getSettings(owner);
    expect(settings.deposit).toMatchObject({
      currency: 'EGP',
      enabled: false,
      overdueHours: 24,
    });
  });

  it.each([
    ['the switch is off', { switchOn: false }],
    ['the store is not in Egypt', { store: saudiStore }],
    [
      'the platform has no deposit flow',
      { store: { ...egyptianStore, platformType: 'standalone' } },
    ],
  ])('leaves the field out when %s', async (_case, options) => {
    const settings = await build(options).service.getSettings(owner);
    expect(settings).not.toHaveProperty('deposit');
  });

  it('saves a valid change in minor units, after the rest of the form', async () => {
    const { service, repository, onboardingState } = build({});
    await service.updateSettings(owner, {
      storeName: 'Akeed Fashion',
      deposit: validDeposit,
    } as never);
    expect(onboardingState.updateSettings).toHaveBeenCalled();
    expect(repository.save).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      expect.objectContaining({ enabled: true, amountValue: 5000 }),
      owner.userId,
    );
  });

  it('keeps no updater id that is not a UUID', async () => {
    const { service, repository } = build({});
    await service.updateSettings({ ...owner, userId: '12345' }, {
      storeName: 'Akeed Fashion',
      deposit: validDeposit,
    } as never);
    expect((repository.save.mock.calls[0] as unknown[])[3]).toBeNull();
  });

  it.each([
    ['the switch is off', { switchOn: false }],
    ['the store is not in Egypt', { store: saudiStore }],
  ])('refuses SETTINGS_DEPOSIT_UNAVAILABLE when %s', async (_case, options) => {
    const { service, onboardingState } = build(options);
    await expect(
      service.updateSettings(owner, {
        storeName: 'Akeed Fashion',
        deposit: validDeposit,
      } as never),
    ).rejects.toMatchObject({
      response: { code: 'SETTINGS_DEPOSIT_UNAVAILABLE' },
    });
    expect(onboardingState.updateSettings).not.toHaveBeenCalled();
  });

  it('refuses a link on another host and saves nothing', async () => {
    const { service, repository, onboardingState } = build({});
    await expect(
      service.updateSettings(owner, {
        storeName: 'Akeed Fashion',
        deposit: { ...validDeposit, instapayUrl: 'https://pay.example/x' },
      } as never),
    ).rejects.toMatchObject({
      response: { code: 'SETTINGS_DEPOSIT_LINK_INVALID', field: 'instapayUrl' },
    });
    expect(onboardingState.updateSettings).not.toHaveBeenCalled();
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('refuses a viewer before reading anything', async () => {
    const { service, repository } = build({});
    await expect(
      service.updateSettings(viewer, {
        storeName: 'Akeed Fashion',
        deposit: validDeposit,
      } as never),
    ).rejects.toMatchObject({
      response: { code: 'ONBOARDING_CONFIGURATION_READ_ONLY' },
    });
    expect(repository.find).not.toHaveBeenCalled();
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('leaves deposit settings alone when the form sends none', async () => {
    const { service, repository } = build({});
    await service.updateSettings(owner, {
      storeName: 'Akeed Fashion',
    } as never);
    expect(repository.find).not.toHaveBeenCalled();
    expect(repository.save).not.toHaveBeenCalled();
  });
});
