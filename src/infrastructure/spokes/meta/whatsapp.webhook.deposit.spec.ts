import { Logger } from '@nestjs/common';
import { MESSAGE_IMPROVEMENT_SWITCHES_OFF } from '../../../shared/config/whatsapp-template.config';
import type { DepositPlan } from '../../../shared/deposits/deposit-plan';
import type { WhatsAppWebhookPayloadDto } from './dto/whatsapp-webhook.dto';
import { WhatsAppWebhookService } from './whatsapp.webhook.service';

/* eslint-disable @typescript-eslint/no-unsafe-argument */

const VERIFICATION_ID = '11111111-2222-4333-8444-555555555555';
const TIMESTAMP = '1700000000';
const REPLIED_AT = '2023-11-14T22:13:20.000Z';

const PLAN: DepositPlan = {
  orgId: 'org-1',
  integrationId: 'int-1',
  verificationId: VERIFICATION_ID,
  orderId: 'order-1',
  confirmationCycle: 1,
  amountMinor: 5000,
  currency: 'EGP',
  orderTotalMinor: 100000,
  amountType: 'fixed',
  amountValue: 5000,
  overdueHours: 24,
};

function button(payload: string, context?: string): WhatsAppWebhookPayloadDto {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messages: [
                {
                  id: 'wamid.customer-1',
                  from: '201012345678',
                  timestamp: TIMESTAMP,
                  type: 'button',
                  button: { payload },
                  ...(context ? { context: { id: context } } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  } as WhatsAppWebhookPayloadDto;
}

function setup(
  options: { plan?: DepositPlan | null; statusAfter?: string } = {},
) {
  const plan = options.plan === undefined ? PLAN : options.plan;
  const statusAfter =
    options.statusAfter ?? (plan ? 'awaiting_deposit' : 'confirmed');
  const before = {
    id: VERIFICATION_ID,
    orgId: 'org-1',
    status: 'read',
    merchantCanceledAt: null,
    confirmationCycle: 1,
  };
  const after = {
    ...before,
    status: statusAfter,
    confirmationSource: 'customer',
  };
  const verificationsRepo = {
    // The first read is before the answer; later ones see what it saved.
    findById: jest.fn().mockResolvedValueOnce(before).mockResolvedValue(after),
    findByWaMessageId: jest.fn().mockResolvedValue(before),
    updateStatus: jest.fn().mockResolvedValue([{ id: VERIFICATION_ID }]),
  };
  const verificationHub = {
    finalizeVerification: jest.fn().mockResolvedValue(undefined),
  };
  const messageDispatches = {
    findByProviderMessageId: jest.fn().mockResolvedValue(undefined),
    acknowledgmentEnabledForVerification: jest.fn().mockResolvedValue(true),
  };
  const adminLifecycles = {
    recordMessageStatus: jest.fn().mockResolvedValue(undefined),
  };
  const automation = {
    enqueueAcknowledgment: jest.fn().mockResolvedValue(undefined),
    enqueueDepositRequest: jest.fn().mockResolvedValue(undefined),
  };
  const changeRequests = {
    applyCustomerAnswer: jest.fn().mockResolvedValue({ outcome: 'applied' }),
    resolveByCustomerAnswer: jest.fn().mockResolvedValue({ outcome: 'none' }),
  };
  const planner = { planForConfirm: jest.fn().mockResolvedValue(plan) };
  const switches = {
    ...MESSAGE_IMPROVEMENT_SWITCHES_OFF,
    acknowledgment: true,
  };
  const service = new WhatsAppWebhookService(
    verificationsRepo as any,
    verificationHub as any,
    messageDispatches as any,
    adminLifecycles as any,
    { current: () => switches } as any,
    undefined,
    automation as any,
    undefined,
    undefined,
    undefined,
    changeRequests as any,
    undefined,
    undefined,
    undefined,
    planner as any,
  );
  return {
    service,
    verificationsRepo,
    verificationHub,
    adminLifecycles,
    automation,
    changeRequests,
    planner,
  };
}

describe('WhatsAppWebhookService: deposit on Confirm', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('a cycle button', () => {
    const payload = `cr1|confirmed|${VERIFICATION_ID}|1`;
    // This path reads the verification only after the answer is saved.
    const cycleSetup = (options: Parameters<typeof setup>[0] = {}) => {
      const s = setup(options);
      s.verificationsRepo.findById.mockReset().mockResolvedValue({
        id: VERIFICATION_ID,
        orgId: 'org-1',
        status:
          options.statusAfter ??
          (options.plan === null ? 'confirmed' : 'awaiting_deposit'),
        confirmationSource: 'customer',
        confirmationCycle: 1,
      });
      return s;
    };

    it('opens the deposit with the answer and asks for it instead of thanking', async () => {
      const s = cycleSetup();
      await s.service.processIncomingOrThrow(button(payload, 'wamid.sent-1'));

      expect(s.planner.planForConfirm).toHaveBeenCalledWith({
        verificationId: VERIFICATION_ID,
      });
      expect(s.changeRequests.applyCustomerAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ intent: 'confirmed', deposit: PLAN }),
      );
      expect(s.automation.enqueueDepositRequest).toHaveBeenCalledWith({
        verificationId: VERIFICATION_ID,
        orgId: 'org-1',
        confirmationCycle: 1,
        repliedAt: REPLIED_AT,
      });
      expect(s.verificationHub.finalizeVerification).not.toHaveBeenCalled();
      expect(s.automation.enqueueAcknowledgment).not.toHaveBeenCalled();
      expect(s.adminLifecycles.recordMessageStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'confirmed' }),
      );
    });

    it('confirms as before when the order asks for no deposit', async () => {
      const s = cycleSetup({ plan: null });
      await s.service.processIncomingOrThrow(button(payload, 'wamid.sent-1'));

      const [input] = s.changeRequests.applyCustomerAnswer.mock.calls[0] as [
        Record<string, unknown>,
      ];
      expect(input).not.toHaveProperty('deposit');
      expect(s.verificationHub.finalizeVerification).toHaveBeenCalled();
      expect(s.automation.enqueueAcknowledgment).toHaveBeenCalled();
      expect(s.automation.enqueueDepositRequest).not.toHaveBeenCalled();
    });

    it('plans nothing for a Cancel', async () => {
      const s = cycleSetup({ statusAfter: 'canceled' });
      await s.service.processIncomingOrThrow(
        button(`cr1|canceled|${VERIFICATION_ID}|1`, 'wamid.sent-1'),
      );
      expect(s.planner.planForConfirm).not.toHaveBeenCalled();
      expect(s.automation.enqueueDepositRequest).not.toHaveBeenCalled();
    });

    it('queues the request again when a replay finds the order waiting', async () => {
      const s = cycleSetup({ plan: null, statusAfter: 'awaiting_deposit' });
      s.changeRequests.applyCustomerAnswer.mockResolvedValue({
        outcome: 'already_applied',
      });
      await s.service.processIncomingOrThrow(button(payload, 'wamid.sent-1'));

      expect(s.automation.enqueueDepositRequest).toHaveBeenCalled();
      expect(s.verificationHub.finalizeVerification).not.toHaveBeenCalled();
      expect(s.automation.enqueueAcknowledgment).not.toHaveBeenCalled();
    });
  });

  describe('a legacy button', () => {
    it('passes the plan to the status update and asks for the deposit', async () => {
      const s = setup();
      await s.service.processIncomingOrThrow(
        button(`confirm_${VERIFICATION_ID}`),
      );

      expect(s.planner.planForConfirm).toHaveBeenCalledWith({
        verificationId: VERIFICATION_ID,
        orgId: 'org-1',
      });
      expect(s.verificationsRepo.updateStatus).toHaveBeenCalledWith(
        VERIFICATION_ID,
        'confirmed',
        undefined,
        TIMESTAMP,
        expect.objectContaining({ confirmationSource: 'customer' }),
        undefined,
        1,
        PLAN,
      );
      expect(s.automation.enqueueDepositRequest).toHaveBeenCalled();
      expect(s.verificationHub.finalizeVerification).not.toHaveBeenCalled();
      expect(s.automation.enqueueAcknowledgment).not.toHaveBeenCalled();
    });

    it('confirms as before when the order asks for no deposit', async () => {
      const s = setup({ plan: null });
      await s.service.processIncomingOrThrow(
        button(`confirm_${VERIFICATION_ID}`),
      );

      expect(s.verificationsRepo.updateStatus.mock.calls[0]).toHaveLength(7);
      expect(s.verificationHub.finalizeVerification).toHaveBeenCalled();
      expect(s.automation.enqueueAcknowledgment).toHaveBeenCalled();
      expect(s.automation.enqueueDepositRequest).not.toHaveBeenCalled();
    });

    it('finishes a retry whose saved answer is awaiting_deposit', async () => {
      const s = setup({ plan: null });
      const saved = {
        id: VERIFICATION_ID,
        orgId: 'org-1',
        status: 'awaiting_deposit',
        confirmationSource: 'customer',
        customerActionAt: REPLIED_AT,
        customerActionEventId: 'wamid.customer-1',
        merchantCanceledAt: null,
        confirmationCycle: 1,
      };
      s.verificationsRepo.findById.mockReset().mockResolvedValue(saved);
      s.verificationsRepo.updateStatus.mockResolvedValue([]);
      await s.service.processIncomingOrThrow(
        button(`confirm_${VERIFICATION_ID}`),
        { isRetry: true },
      );

      expect(s.automation.enqueueDepositRequest).toHaveBeenCalled();
      expect(s.verificationHub.finalizeVerification).not.toHaveBeenCalled();
    });
  });
});
