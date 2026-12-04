import { Logger } from '@nestjs/common';
import {
  MESSAGE_IMPROVEMENT_SWITCHES_OFF,
  type MessageImprovementSwitchState,
} from '../../shared/config/whatsapp-template.config';
import type { FreeFormTextOutcome } from '../../shared/ports/messaging.port';
import {
  CustomerReplyFollowUpService,
  type CustomerReplyFollowUp,
} from './customer-reply-follow-up.service';

const NOW = Date.parse('2026-10-06T12:00:00.000Z');
const TEXTS: Record<string, string> = {
  'ack_confirmed.ar.default': 'تم تأكيد طلبك رقم #{{order}} من {{store}}.',
  'ack_confirmed.ar.egyptian': 'طلبك رقم #{{order}} من {{store}} اتأكد.',
  'ack_canceled.en.default':
    'Your order #{{order}} from {{store}} is cancelled.',
  'unresolved_reply_nudge.en.default': 'Please tap a button.',
  'fallback_store_name.en.default': 'our store',
};

function setup(
  options: {
    switches?: Partial<MessageImprovementSwitchState>;
    verification?: Record<string, unknown>;
    order?: Record<string, unknown>;
    integration?: Record<string, unknown>;
    dispatch?: { resolvedLanguage: 'ar' | 'en'; variantKey: string } | null;
    claimed?: boolean;
    billingOutcome?: string;
    send?: FreeFormTextOutcome | Error;
    texts?: Record<string, string>;
    connection?: Record<string, unknown> | null;
    ownNumberSending?: boolean;
    depositSwitch?: boolean;
  } = {},
) {
  const verification = {
    id: 'ver-1',
    orgId: 'org-1',
    orderId: 'order-1',
    status: 'confirmed',
    confirmationSource: 'customer',
    cancellationSource: null,
    merchantCanceledAt: null,
    ...options.verification,
  };
  const order = {
    id: 'order-1',
    orgId: 'org-1',
    isTest: false,
    customerPhone: '+201001112223',
    orderNumber: '1117',
    externalOrderId: 'ext-1',
    integration: {
      id: 'int-1',
      orgId: 'org-1',
      isActive: true,
      acknowledgmentEnabled: true,
      defaultLanguage: 'auto',
      storeName: 'Nour',
      ...options.integration,
    },
    ...options.order,
  };
  const serviceMessages = {
    claim: jest
      .fn()
      .mockResolvedValue(options.claimed === false ? null : { id: 'msg-1' }),
    linkDispatch: jest.fn().mockResolvedValue(undefined),
    markSent: jest.fn().mockResolvedValue(undefined),
    markNotSent: jest.fn().mockResolvedValue(undefined),
  };
  const texts = options.texts ?? TEXTS;
  const messageTexts = {
    resolve: jest.fn(
      (purpose: string, language: string, style?: string | null) => {
        const own = style
          ? texts[`${purpose}.${language}.${style}`]
          : undefined;
        const found = own ?? texts[`${purpose}.${language}.default`];
        return Promise.resolve(
          found ? { body: found, style: own ? style : 'default' } : null,
        );
      },
    ),
  };
  const send = options.send ?? {
    outcome: 'accepted',
    providerMessageId: 'wamid.text-1',
  };
  const messagingPort = {
    sendVerificationTemplate: jest.fn(),
    sendFreeFormText: jest.fn(() =>
      send instanceof Error ? Promise.reject(send) : Promise.resolve(send),
    ),
  };
  const dispatches = {
    claim: jest.fn().mockResolvedValue({
      outcome: options.billingOutcome ?? 'claimed',
      dispatch: {
        id: 'dispatch-1',
        generation: 1,
        senderPhoneNumberId: 'merchant-phone',
        senderConnectionId: 'connection-1',
        senderConnectionGeneration: 2,
      },
    }),
    markAccepted: jest.fn().mockResolvedValue({ outcome: 'accepted' }),
    resolveNotAccepted: jest.fn().mockResolvedValue({ id: 'dispatch-1' }),
    markOutcomeUnknown: jest.fn().mockResolvedValue(1),
    markFailedProviderOutcome: jest.fn().mockResolvedValue(1),
    findLatestAcceptedIdentity: jest
      .fn()
      .mockResolvedValue(
        options.dispatch === undefined
          ? { resolvedLanguage: 'ar', variantKey: 'ar.egyptian_v2' }
          : options.dispatch,
      ),
  };
  const switches = {
    ...MESSAGE_IMPROVEMENT_SWITCHES_OFF,
    acknowledgment: true,
    unresolvedReplyNudge: true,
    ...options.switches,
  };
  const service = new CustomerReplyFollowUpService(
    { findById: jest.fn().mockResolvedValue(verification) } as never,
    { findById: jest.fn().mockResolvedValue(order) } as never,
    dispatches as never,
    serviceMessages as never,
    messageTexts as never,
    messagingPort as never,
    { current: () => switches } as never,
    undefined,
    {
      findByOrg: jest.fn().mockResolvedValue(
        options.connection === null
          ? null
          : {
              id: 'connection-1',
              orgId: 'org-1',
              phoneNumberId: 'merchant-phone',
              signupGeneration: 2,
              state: 'active',
              degradedClass: null,
              thankYouEnabled: true,
              ...options.connection,
            },
      ),
    } as never,
    {
      get: (name: string) =>
        name === 'whatsappOwnNumber'
          ? { sendingEnabled: options.ownNumberSending !== false }
          : name === 'depositRequests'
            ? { enabled: options.depositSwitch === true }
            : undefined,
    } as never,
  );
  return { service, serviceMessages, messagingPort, messageTexts, dispatches };
}

const ACK: CustomerReplyFollowUp = {
  kind: 'acknowledgment',
  verificationId: 'ver-1',
  orgId: 'org-1',
  repliedAt: new Date(NOW - 60_000).toISOString(),
  intent: 'confirmed',
};
const NUDGE: CustomerReplyFollowUp = {
  kind: 'nudge',
  verificationId: 'ver-1',
  orgId: 'org-1',
  repliedAt: new Date(NOW - 60_000).toISOString(),
};

const MERCHANT_ACK: CustomerReplyFollowUp = {
  ...ACK,
  receivingSender: {
    connectionId: 'connection-1',
    phoneNumberId: 'merchant-phone',
    signupGeneration: 2,
  },
};

describe('CustomerReplyFollowUpService', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('an uninstalled store', () => {
    it.each([
      ['the Akeed-number acknowledgment', ACK],
      ['the unresolved-reply nudge', NUDGE],
      ['the merchant-number thank-you', MERCHANT_ACK],
    ])('sends nothing for %s', async (_label, request) => {
      const s = setup({
        integration: { isActive: false },
        verification: request.kind === 'nudge' ? { status: 'sent' } : undefined,
      });
      await expect(s.service.handle(request)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'integration_inactive',
      });
      expect(s.serviceMessages.claim).not.toHaveBeenCalled();
      expect(s.dispatches.claim).not.toHaveBeenCalled();
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });
  });

  describe('merchant-number thank-yous', () => {
    it.each([
      { integration: { acknowledgmentEnabled: false } },
      { integration: { acknowledgmentEnabledAt: new Date(NOW).toISOString() } },
      { switches: { acknowledgment: false } },
    ])(
      'respects unified opt-in and switch before claiming (%o)',
      async (options) => {
        const s = setup(options);
        await expect(s.service.handle(MERCHANT_ACK)).resolves.toMatchObject({
          outcome: 'ineligible',
        });
        expect(s.dispatches.claim).not.toHaveBeenCalled();
        expect(s.serviceMessages.claim).not.toHaveBeenCalled();
        expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      },
    );

    it('does not send from the merchant number without capacity', async () => {
      const s = setup({ billingOutcome: 'blocked' });
      await expect(s.service.handle(MERCHANT_ACK)).resolves.toMatchObject({
        outcome: 'skipped',
        reason: 'billing_unavailable',
      });
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it('releases capacity when the connection generation changed during the billing claim', async () => {
      const s = setup();
      s.dispatches.claim.mockResolvedValue({
        outcome: 'claimed',
        dispatch: {
          id: 'dispatch-1',
          generation: 1,
          senderPhoneNumberId: 'merchant-phone',
          senderConnectionId: 'connection-1',
          senderConnectionGeneration: 3,
        },
      });
      await s.service.handle(MERCHANT_ACK);
      expect(s.dispatches.resolveNotAccepted).toHaveBeenCalledWith(
        'dispatch-1',
        undefined,
        true,
      );
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });
    it('bills the receiving number and ignores the obsolete connection preference', async () => {
      const s = setup({ connection: { thankYouEnabled: false } });
      await expect(s.service.handle(MERCHANT_ACK)).resolves.toEqual({
        outcome: 'sent',
        providerMessageId: 'wamid.text-1',
      });
      expect(s.messagingPort.sendFreeFormText).toHaveBeenCalledWith({
        to: '+201001112223',
        body: 'طلبك رقم #1117 من Nour اتأكد.',
        verificationId: 'ver-1',
        dispatchContext: { orgId: 'org-1', dispatchId: 'dispatch-1' },
        sender: {
          ...MERCHANT_ACK.receivingSender,
          kind: 'merchant_own',
          orgId: 'org-1',
          serviceMessageId: 'msg-1',
        },
      });
      expect(s.serviceMessages.claim).toHaveBeenCalledWith(
        expect.objectContaining({ sender: MERCHANT_ACK.receivingSender }),
      );
      expect(s.dispatches.claim).toHaveBeenCalledWith(
        expect.objectContaining({
          sender: {
            kind: 'merchant_own',
            connectionId: 'connection-1',
            reason: 'own_number_thank_you',
            units: 1,
          },
        }),
      );
      expect(s.serviceMessages.linkDispatch).toHaveBeenCalledWith(
        'msg-1',
        'org-1',
        'dispatch-1',
      );
      expect(s.dispatches.markAccepted).toHaveBeenCalled();
    });

    it.each([
      { id: 'other-connection' },
      { orgId: 'other-org' },
      { phoneNumberId: 'other-phone' },
      { signupGeneration: 3 },
      { state: 'disconnected' },
      { state: 'offboarded' },
      { state: 'connecting' },
      { degradedClass: 'payment' },
      null,
    ])(
      'does not send with unavailable or changed connection %o',
      async (connection) => {
        const s = setup({ connection });
        await expect(s.service.handle(MERCHANT_ACK)).resolves.toMatchObject({
          outcome: 'ineligible',
        });
        expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
        expect(s.serviceMessages.claim).not.toHaveBeenCalled();
        expect(s.dispatches.claim).not.toHaveBeenCalled();
      },
    );

    it('honors the own-number kill switch', async () => {
      const s = setup({ ownNumberSending: false });
      await expect(s.service.handle(MERCHANT_ACK)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'switch_off',
      });
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it.each([
      { order: { isTest: true } },
      { verification: { merchantCanceledAt: '2026-10-06' } },
      { verification: { orgId: 'other-org' } },
      { order: { orgId: 'other-org' } },
      { verification: { confirmationSource: 'merchant' } },
      { claimed: false },
    ])(
      'retains order eligibility and once-only guards: %o',
      async (options) => {
        const s = setup(options);
        await expect(s.service.handle(MERCHANT_ACK)).resolves.toMatchObject({
          outcome: 'ineligible',
        });
        expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      },
    );

    it.each([
      [{ outcome: 'window_closed' }, 'skipped', 'window_closed'],
      [{ outcome: 'rejected', code: '131042' }, 'failed', 'provider_rejected'],
      [{ outcome: 'failed', code: 'timeout' }, 'failed', 'provider_error'],
      [new Error('network'), 'failed', 'provider_error'],
    ] as const)(
      'settles %o without fallback or retry',
      async (send, outcome, reason) => {
        const s = setup({ send });
        await expect(s.service.handle(MERCHANT_ACK)).resolves.toEqual({
          outcome,
          reason,
        });
        expect(s.serviceMessages.markNotSent).toHaveBeenCalledWith(
          expect.objectContaining({ state: outcome, reason }),
        );
        expect(s.messagingPort.sendFreeFormText).toHaveBeenCalledTimes(1);
        expect(s.messagingPort.sendVerificationTemplate).not.toHaveBeenCalled();
        expect(s.dispatches.claim).toHaveBeenCalledTimes(1);
        if (reason === 'window_closed' || reason === 'provider_rejected')
          expect(s.dispatches.resolveNotAccepted).toHaveBeenCalledWith(
            'dispatch-1',
            undefined,
            true,
          );
        else
          expect(s.dispatches.markFailedProviderOutcome).toHaveBeenCalledWith(
            'dispatch-1',
            'provider_error',
          );
      },
    );

    it('records an expired reply without a provider call', async () => {
      const s = setup();
      await expect(
        s.service.handle({
          ...MERCHANT_ACK,
          repliedAt: new Date(NOW - 24 * 60 * 60_000).toISOString(),
        }),
      ).resolves.toEqual({ outcome: 'skipped', reason: 'outside_window' });
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      expect(s.serviceMessages.markNotSent).toHaveBeenCalled();
    });

    it('never sends an unresolved-reply nudge from a merchant job', async () => {
      const s = setup();
      await s.service.handle({ ...MERCHANT_ACK, kind: 'nudge' });
      expect(s.messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });
  });

  describe('merchant opt-in and paid accounting', () => {
    it('does not charge for an older reply replayed after opt-in', async () => {
      const { service, messagingPort, dispatches } = setup({
        integration: { acknowledgmentEnabledAt: new Date(NOW).toISOString() },
      });
      expect(await service.handle(ACK)).toMatchObject({
        outcome: 'ineligible',
        reason: 'merchant_disabled',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      expect(dispatches.claim).not.toHaveBeenCalled();
    });
    it.each([
      ['starter', [], 'plan_locked'],
      ['lite', ['thank_you'], 'plan_locked'],
      ['starter', ['thank_you'], null],
      ['basic', [], null],
    ])(
      'checks the Shopify plan includes thank-you messages (%s, %j)',
      async (billingPlanId, legacyPlanFeatures, reason) => {
        const { service, dispatches } = setup({
          integration: {
            platformType: 'shopify',
            billingPlanId,
            legacyPlanFeatures,
          },
        });
        const result = await service.handle(ACK);
        if (reason) {
          expect(result).toEqual({ outcome: 'ineligible', reason });
          expect(dispatches.claim).not.toHaveBeenCalled();
        } else expect(result).not.toMatchObject({ reason: 'plan_locked' });
      },
    );
    it.each([false, undefined])(
      'requires explicit opt-in (%s)',
      async (acknowledgmentEnabled) => {
        const { service, serviceMessages, dispatches, messagingPort } = setup({
          integration: { acknowledgmentEnabled },
        });
        expect(await service.handle(ACK)).toEqual({
          outcome: 'ineligible',
          reason: 'merchant_disabled',
        });
        expect(serviceMessages.claim).not.toHaveBeenCalled();
        expect(dispatches.claim).not.toHaveBeenCalled();
        expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      },
    );
    it('reserves a normal message and consumes it only on acceptance', async () => {
      const { service, serviceMessages, dispatches, messagingPort } = setup();
      await service.handle(ACK);
      expect(dispatches.claim).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'acknowledgment',
          templateName: null,
          orgId: 'org-1',
          integrationId: 'int-1',
        }),
      );
      expect(serviceMessages.linkDispatch).toHaveBeenCalledWith(
        'msg-1',
        'org-1',
        'dispatch-1',
      );
      expect(
        serviceMessages.linkDispatch.mock.invocationCallOrder[0],
      ).toBeLessThan(
        messagingPort.sendFreeFormText.mock.invocationCallOrder[0],
      );
      expect(dispatches.markAccepted).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'acknowledgment',
          providerMessageId: 'wamid.text-1',
        }),
      );
    });
    it('does not contact the provider when capacity is exhausted', async () => {
      const { service, dispatches, messagingPort } = setup({
        billingOutcome: 'blocked',
      });
      expect(await service.handle(ACK)).toMatchObject({
        outcome: 'skipped',
        reason: 'billing_unavailable',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      expect(dispatches.markAccepted).not.toHaveBeenCalled();
    });
    it.each([
      { outcome: 'window_closed' as const },
      { outcome: 'rejected' as const, code: 'rejected' },
    ])('releases a confirmed non-send (%s)', async (send) => {
      const { service, dispatches } = setup({ send });
      await service.handle(ACK);
      expect(dispatches.resolveNotAccepted).toHaveBeenCalledWith(
        'dispatch-1',
        undefined,
        true,
      );
      expect(dispatches.markAccepted).not.toHaveBeenCalled();
    });
    it.each([
      { outcome: 'failed' as const, code: 'timeout' },
      new Error('timeout'),
    ])('parks unclear sends for reconciliation (%s)', async (send) => {
      const { service, dispatches } = setup({ send });
      await service.handle(ACK);
      expect(dispatches.markOutcomeUnknown).not.toHaveBeenCalled();
      expect(dispatches.markFailedProviderOutcome).toHaveBeenCalledWith(
        'dispatch-1',
        'provider_error',
      );
      expect(dispatches.resolveNotAccepted).not.toHaveBeenCalled();
    });
    it('salvages a known provider id when acceptance persistence fails', async () => {
      const { service, dispatches } = setup();
      dispatches.markAccepted.mockRejectedValue(
        new Error('database unavailable'),
      );
      await service.handle(ACK);
      expect(dispatches.markOutcomeUnknown).toHaveBeenCalledWith(
        'dispatch-1',
        'acceptance_persistence_failed',
        'wamid.text-1',
      );
    });
    it('records the sent message even when every billing write fails', async () => {
      const { service, dispatches, serviceMessages } = setup();
      dispatches.markAccepted.mockRejectedValue(
        new Error('database unavailable'),
      );
      dispatches.markOutcomeUnknown.mockRejectedValue(
        new Error('database unavailable'),
      );
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'sent',
        providerMessageId: 'wamid.text-1',
      });
      expect(serviceMessages.markSent).toHaveBeenCalledWith(
        expect.objectContaining({ providerMessageId: 'wamid.text-1' }),
      );
    });
    it('never reserves a message credit for nudges', async () => {
      const { service, dispatches } = setup({
        verification: { status: 'read' },
        dispatch: { resolvedLanguage: 'en', variantKey: 'en.friendly' },
      });
      await service.handle(NUDGE);
      expect(dispatches.claim).not.toHaveBeenCalled();
    });
  });
  describe('acknowledgment', () => {
    it('sends once after a customer confirms, in the language and dialect of the latest send', async () => {
      const { service, serviceMessages, messagingPort } = setup();
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'sent',
        providerMessageId: 'wamid.text-1',
      });
      expect(serviceMessages.claim).toHaveBeenCalledWith({
        orgId: 'org-1',
        verificationId: 'ver-1',
        kind: 'acknowledgment',
        repliedAt: ACK.repliedAt,
      });
      expect(messagingPort.sendFreeFormText).toHaveBeenCalledWith({
        to: '+201001112223',
        body: 'طلبك رقم #1117 من Nour اتأكد.',
        verificationId: 'ver-1',
        dispatchContext: { orgId: 'org-1', dispatchId: 'dispatch-1' },
      });
      expect(serviceMessages.markSent).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'msg-1',
          providerMessageId: 'wamid.text-1',
          text: {
            purpose: 'ack_confirmed',
            language: 'ar',
            style: 'egyptian',
          },
        }),
      );
    });

    it('sends after a customer cancel, and uses the default text when the dialect has none', async () => {
      const { service, messagingPort } = setup({
        verification: {
          status: 'canceled',
          confirmationSource: null,
          cancellationSource: 'customer',
        },
        dispatch: { resolvedLanguage: 'en', variantKey: 'en.direct' },
      });
      await service.handle({ ...ACK, intent: 'canceled' });
      expect(messagingPort.sendFreeFormText).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'Your order #1117 from Nour is cancelled.',
        }),
      );
    });

    it.each([
      [
        'a merchant cancellation',
        {
          verification: {
            status: 'canceled',
            cancellationSource: 'merchant',
            merchantCanceledAt: '2026-10-06T11:00:00Z',
          },
        },
        'canceled',
        'merchant_canceled',
      ],
      [
        'a cancellation another source recorded',
        {
          verification: {
            status: 'canceled',
            confirmationSource: null,
            cancellationSource: 'merchant',
          },
        },
        'canceled',
        'not_customer_answer',
      ],
      [
        'an automatic no_reply',
        { verification: { status: 'no_reply', confirmationSource: null } },
        'confirmed',
        'not_customer_answer',
      ],
      ['a test order', { order: { isTest: true } }, 'confirmed', 'test_order'],
      [
        'the switch off',
        { switches: { acknowledgment: false } },
        'confirmed',
        'switch_off',
      ],
    ] as const)(
      'never sends after %s, and claims nothing',
      async (_label, options, intent, reason) => {
        const { service, serviceMessages, messagingPort } = setup(options);
        await expect(service.handle({ ...ACK, intent })).resolves.toEqual({
          outcome: 'ineligible',
          reason,
        });
        expect(serviceMessages.claim).not.toHaveBeenCalled();
        expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
      },
    );

    it('a replay finds the claim taken and sends nothing', async () => {
      const { service, messagingPort } = setup({ claimed: false });
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'already_handled',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });
  });

  describe('window and outcomes', () => {
    it('outside the 24-hour window, records the skip and sends nothing', async () => {
      const { service, serviceMessages, messagingPort } = setup();
      await expect(
        service.handle({
          ...ACK,
          repliedAt: new Date(NOW - 24 * 3_600_000).toISOString(),
        }),
      ).resolves.toEqual({ outcome: 'skipped', reason: 'outside_window' });
      expect(serviceMessages.markNotSent).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'msg-1',
          state: 'skipped',
          reason: 'outside_window',
        }),
      );
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it('records 131047 as a window_closed skip, never a retry', async () => {
      const { service, serviceMessages, messagingPort } = setup({
        send: { outcome: 'window_closed' },
      });
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'skipped',
        reason: 'window_closed',
      });
      expect(messagingPort.sendFreeFormText).toHaveBeenCalledTimes(1);
      expect(serviceMessages.markNotSent).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'skipped', reason: 'window_closed' }),
      );
    });

    it.each([
      [{ outcome: 'rejected', code: 'provider_rejected' }, 'provider_rejected'],
      [{ outcome: 'failed', code: 'x' }, 'provider_error'],
      [new Error('boom'), 'provider_error'],
    ] as const)('records a failed send as failed, %#', async (send, reason) => {
      const { service, serviceMessages } = setup({ send });
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'failed',
        reason,
      });
      expect(serviceMessages.markNotSent).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'failed', reason }),
      );
    });

    it('with no text for the language, records text_unavailable', async () => {
      const { service, messagingPort } = setup({ texts: {} });
      await expect(service.handle(ACK)).resolves.toEqual({
        outcome: 'skipped',
        reason: 'text_unavailable',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it('fills a missing store name from the fallback text, and skips when there is none', async () => {
      const fallback = setup({
        verification: {
          status: 'canceled',
          confirmationSource: null,
          cancellationSource: 'customer',
        },
        dispatch: { resolvedLanguage: 'en', variantKey: 'en.friendly' },
        integration: { storeName: ' ' },
      });
      await fallback.service.handle({ ...ACK, intent: 'canceled' });
      expect(fallback.messagingPort.sendFreeFormText).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'Your order #1117 from our store is cancelled.',
        }),
      );
      const none = setup({ integration: { storeName: null } });
      await expect(none.service.handle(ACK)).resolves.toEqual({
        outcome: 'skipped',
        reason: 'text_unavailable',
      });
    });

    it('without an accepted send, reads the language from the number', async () => {
      const { service, messageTexts } = setup({
        dispatch: null,
        order: { customerPhone: '+14155550101' },
        verification: { status: 'pending', confirmationSource: null },
      });
      await service.handle(NUDGE);
      expect(messageTexts.resolve).toHaveBeenCalledWith(
        'unresolved_reply_nudge',
        'en',
        null,
      );
    });
  });

  describe('nudge', () => {
    it('sends one nudge while the verification is open', async () => {
      const { service, serviceMessages, messagingPort } = setup({
        verification: { status: 'read', confirmationSource: null },
        dispatch: { resolvedLanguage: 'en', variantKey: 'en.friendly' },
      });
      await expect(service.handle(NUDGE)).resolves.toMatchObject({
        outcome: 'sent',
      });
      expect(serviceMessages.claim).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'nudge' }),
      );
      expect(messagingPort.sendFreeFormText).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'Please tap a button.' }),
      );
    });

    it.each(['confirmed', 'canceled', 'no_reply', 'failed', 'expired'])(
      'sends nothing once the verification is %s',
      async (status) => {
        const { service, serviceMessages } = setup({
          verification: { status },
        });
        await expect(service.handle(NUDGE)).resolves.toEqual({
          outcome: 'ineligible',
          reason: 'verification_closed',
        });
        expect(serviceMessages.claim).not.toHaveBeenCalled();
      },
    );

    it('with the switch off, sends nothing', async () => {
      const { service } = setup({
        switches: { unresolvedReplyNudge: false },
        verification: { status: 'sent' },
      });
      await expect(service.handle(NUDGE)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'switch_off',
      });
    });
  });
  describe('deposit request', () => {
    const DEPOSIT: CustomerReplyFollowUp = {
      kind: 'deposit_request',
      verificationId: 'ver-1',
      orgId: 'org-1',
      repliedAt: new Date(NOW - 60_000).toISOString(),
      intent: 'confirmed',
      confirmationCycle: 2,
      deposit: {
        amountMinor: 5000,
        currency: 'EGP',
        holder: 'Ahmed',
        wallet: '01000000000',
        note: null,
        overdueHours: null,
        instapayUrl: 'https://ipn.eg/S/x',
      },
    };
    const DEPOSIT_TEXTS = {
      ...TEXTS,
      'deposit_request.en.default': [
        'Order #{{order}} from {{store}}: deposit {{amount}}.',
        'InstaPay below{{instapay}}',
        'Wallet: {{wallet}}',
        'Name: {{holder}}',
        '{{note}}',
        'Canceled after {{hours}} hours.',
      ].join('\n'),
    };
    const waiting = {
      status: 'awaiting_deposit',
      confirmationSource: 'customer',
      confirmationCycle: 2,
    };
    const english = {
      resolvedLanguage: 'en' as const,
      variantKey: 'en.default',
    };

    it('stays off without its own switch', async () => {
      const { service } = setup({
        verification: waiting,
        texts: DEPOSIT_TEXTS,
      });
      await expect(service.handle(DEPOSIT)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'switch_off',
      });
    });

    it('sends the filled request with the InstaPay button, billed once for its cycle', async () => {
      const { service, serviceMessages, messagingPort, dispatches } = setup({
        depositSwitch: true,
        verification: waiting,
        texts: DEPOSIT_TEXTS,
        dispatch: english,
      });
      await expect(service.handle(DEPOSIT)).resolves.toEqual({
        outcome: 'sent',
        providerMessageId: 'wamid.text-1',
      });
      expect(serviceMessages.claim).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'deposit_request',
          confirmationCycle: 2,
        }),
      );
      expect(dispatches.claim).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'deposit_request',
          confirmationCycle: 2,
        }),
      );
      const sent = messagingPort.sendFreeFormText.mock.calls[0] as unknown as [
        { body: string; urlButton?: unknown },
      ];
      expect(sent[0].body).toBe(
        'Order #1117 from Nour: deposit EGP 50.00.\nInstaPay below\nWallet: 01000000000\nName: Ahmed',
      );
      expect(sent[0].urlButton).toEqual({
        displayText: 'Pay with InstaPay',
        url: 'https://ipn.eg/S/x',
      });
    });

    it('sends plain text without an InstaPay link', async () => {
      const { service, messagingPort } = setup({
        depositSwitch: true,
        verification: waiting,
        texts: DEPOSIT_TEXTS,
        dispatch: english,
      });
      await service.handle({
        ...DEPOSIT,
        deposit: { ...DEPOSIT.deposit!, instapayUrl: null, overdueHours: 24 },
      });
      const sent = messagingPort.sendFreeFormText.mock.calls[0] as unknown as [
        { body: string; urlButton?: unknown },
      ];
      expect(sent[0].urlButton).toBeUndefined();
      expect(sent[0].body).not.toContain('InstaPay');
      expect(sent[0].body).toContain('Canceled after 24 hours.');
    });

    it.each([
      ['the order no longer waits', { ...waiting, status: 'confirmed' }],
      ['another cycle', { ...waiting, confirmationCycle: 3 }],
      [
        'the merchant confirmed',
        { ...waiting, confirmationSource: 'merchant' },
      ],
    ])('sends nothing when %s', async (_case, verification) => {
      const { service, messagingPort } = setup({
        depositSwitch: true,
        verification,
        texts: DEPOSIT_TEXTS,
      });
      await expect(service.handle(DEPOSIT)).resolves.toEqual({
        outcome: 'ineligible',
        reason: 'not_customer_answer',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it('skips with text_unavailable when the text cannot be filled', async () => {
      const { service, messagingPort } = setup({
        depositSwitch: true,
        verification: waiting,
        dispatch: english,
        texts: { ...TEXTS, 'deposit_request.en.default': '{{order}} {{iban}}' },
      });
      await expect(service.handle(DEPOSIT)).resolves.toEqual({
        outcome: 'skipped',
        reason: 'text_unavailable',
      });
      expect(messagingPort.sendFreeFormText).not.toHaveBeenCalled();
    });

    it('reports billing_unavailable without allowance', async () => {
      const { service } = setup({
        depositSwitch: true,
        verification: waiting,
        texts: DEPOSIT_TEXTS,
        dispatch: english,
        billingOutcome: 'plan_limit_reached',
      });
      await expect(service.handle(DEPOSIT)).resolves.toEqual({
        outcome: 'skipped',
        reason: 'billing_unavailable',
      });
    });
  });
});
