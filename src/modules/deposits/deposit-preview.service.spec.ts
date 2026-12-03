import { BadRequestException } from '@nestjs/common';
import {
  DepositPreviewService,
  previewLanguage,
} from './deposit-preview.service';
import {
  DEFAULT_DEPOSIT_SETTINGS,
  type DepositSettings,
} from '../../shared/deposits/deposit.types';

const REQUEST_EN =
  'Thanks, we have your reply for order {{order}} from {{store}}.\nTo ship it, we need a deposit of {{amount}}.\nInstaPay: use the button below{{instapay}}\nVodafone Cash or any wallet: {{wallet}}\nAccount name: {{holder}}\n{{note}}\nIf the deposit is not received within {{hours}} hours, the order will be canceled.\nAfter you transfer, send a screenshot of the receipt here in this chat';

const store = {
  id: 'integration-1',
  orgId: 'org-1',
  platformType: 'shopify',
  countryCode: 'EG',
  storeName: 'Cairo Store',
  defaultLanguage: 'en',
};

function build(settings: Partial<DepositSettings>, text = REQUEST_EN) {
  const prepared: DepositSettings = {
    ...DEFAULT_DEPOSIT_SETTINGS,
    enabled: true,
    amountType: 'fixed',
    amountValue: 20000,
    accountHolderName: 'Ahmed Samy',
    instapayUrl: 'https://ipn.eg/S/synthetic/instapay/7Hk2',
    walletNumber: '01001234567',
    ...settings,
  };
  const depositSettings = {
    prepare: jest.fn().mockResolvedValue(prepared),
    availability: jest.fn().mockReturnValue({ currency: 'EGP' }),
    save: jest.fn(),
  };
  const messageTexts = {
    resolve: jest.fn((purpose: string) =>
      Promise.resolve(
        purpose === 'deposit_request' ? { body: text, style: 'default' } : null,
      ),
    ),
  };
  const service = new DepositPreviewService(
    depositSettings as never,
    messageTexts as never,
  );
  return { service, depositSettings, messageTexts };
}

describe('DepositPreviewService', () => {
  it('fills the request for the sample order without saving', async () => {
    const { service, depositSettings } = build({});
    const preview = await service.preview(store, { amountValue: 200 });

    expect(depositSettings.prepare).toHaveBeenCalledWith(store, {
      amountValue: 200,
    });
    expect(depositSettings.save).not.toHaveBeenCalled();
    expect(preview.language).toBe('en');
    expect(preview.body).toContain('order #1042 from Cairo Store');
    expect(preview.body).toContain('Account name: Ahmed Samy');
    expect(preview.body).toContain('01001234567');
    expect(preview.body).not.toContain('{{');
    expect(preview.button).toEqual({ label: 'Pay with InstaPay' });
  });

  it('drops the wallet, note, button and cancellation lines when unset', async () => {
    const { service } = build({
      walletNumber: null,
      instapayUrl: null,
      note: null,
      autoCancelUnpaid: false,
    });
    const preview = await service.preview(store, {});

    expect(preview.body).not.toContain('wallet');
    expect(preview.body).not.toContain('InstaPay');
    expect(preview.body).not.toContain('canceled');
    expect(preview.button).toBeNull();
  });

  it('adds the cancellation line when unpaid orders are canceled', async () => {
    const { service } = build({ autoCancelUnpaid: true, overdueHours: 12 });
    const preview = await service.preview(store, {});

    expect(preview.body).toContain('within 12 hours');
  });

  it('rounds a percentage of the sample total up to a whole unit', async () => {
    const { service } = build({ amountType: 'percent', amountValue: 15 });
    const preview = await service.preview(store, {});

    expect(preview.depositAmount).toContain('150');
  });

  it('asks for the amount and payee before previewing', async () => {
    const noAmount = build({ amountType: null, amountValue: null });
    await expect(noAmount.service.preview(store, {})).rejects.toMatchObject({
      response: {
        code: 'SETTINGS_DEPOSIT_AMOUNT_INVALID',
        field: 'amountValue',
      },
    });

    const noHolder = build({ accountHolderName: null });
    await expect(noHolder.service.preview(store, {})).rejects.toMatchObject({
      response: {
        code: 'SETTINGS_DEPOSIT_PAYEE_REQUIRED',
        field: 'accountHolderName',
      },
    });
  });

  it('refuses when the language has no request text', async () => {
    const { service } = build({}, '');
    await expect(service.preview(store, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('previews in the requested language, else the store language, else Arabic', () => {
    expect(previewLanguage('fr', 'en')).toBe('fr');
    expect(previewLanguage('xx', 'tr')).toBe('tr');
    expect(previewLanguage(undefined, 'auto')).toBe('ar');
  });
});
