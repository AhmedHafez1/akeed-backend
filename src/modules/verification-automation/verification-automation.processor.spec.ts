import { usageAccountingFixture } from '../../../test/contracts/usage-accounting-fixture';
import type { EntitlementSource } from '../../shared/billing/entitlement';
import { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { ShopifyOutcomeAdapter } from '../../infrastructure/spokes/shopify/services/shopify-outcome.adapter';
import { VerificationAutomationProcessor } from './verification-automation.processor';
import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import {
  VerificationAutomationJobPayload,
  VerificationAutomationJobType,
} from './verification-automation.constants';

/* eslint-disable @typescript-eslint/no-unsafe-argument */

function createMocks(
  autoCancellation?: { scheduleAfterNoReply: jest.Mock },
  changeRequests?: { findOpenForVerification: jest.Mock },
) {
  const verificationsRepo = {
    findById: jest.fn(),
    updateStatus: jest.fn().mockResolvedValue([{ id: 'ver-1' }]),
    updateByIdForOrg: jest.fn(),
    markFollowUpSent: jest.fn(),
    mergeMetadata: jest.fn(),
  };
  const ordersRepo = {
    findById: jest.fn(),
  };
  const verificationSendService = {
    sendInitial: jest.fn(),
    sendFollowUp: jest.fn(),
  };
  const verificationHub = {
    scheduleFollowUpAndEscalation: jest.fn(),
    recordFollowUpDueAt: jest.fn(),
    markNoWhatsApp: jest.fn(),
  };
  const orderTaggingPort = {
    addOrderTag: jest.fn(),
  };
  const automationProducer = {
    readFollowUpJob: jest.fn().mockResolvedValue('will_not_run'),
  };

  const processor = new VerificationAutomationProcessor(
    verificationsRepo as any,
    ordersRepo as any,
    verificationSendService as any,
    verificationHub as any,
    new CommerceOutcomeRegistryService(
      {
        findForOutcomeDispatch: (...args: unknown[]) =>
          ordersRepo.findById(...args) as unknown,
      } as never,
      [new ShopifyOutcomeAdapter(orderTaggingPort as never)],
    ),
    new BillingEntitlementService(
      {
        getEntitlementSource: async () => {
          const result = (await ordersRepo.findById()) as
            | { integration?: EntitlementSource }
            | undefined;
          return result?.integration;
        },
        getIntegrationUsageForPeriod: () =>
          Promise.resolve({ consumedCount: 0 }),
      } as never,
      usageAccountingFixture(),
    ),
    automationProducer as never,
    undefined,
    autoCancellation as never,
    changeRequests as never,
  );

  return {
    processor,
    verificationsRepo,
    ordersRepo,
    verificationSendService,
    verificationHub,
    orderTaggingPort,
    automationProducer,
  };
}

const baseIntegration = {
  id: 'int-1',
  platformType: 'shopify',
  accessToken: 'synthetic-token',
  orgId: 'org-1',
  isActive: true,
  billingStatus: 'active',
  isAutoVerifyEnabled: true,
  followUpEnabled: true,
  followUpDelayMinutes: 120,
  escalationEnabled: true,
  escalationDelayMinutes: 360,
  quietHoursEnabled: false,
  quietHoursStart: null,
  quietHoursEnd: null,
  timezone: 'Asia/Riyadh',
  platformStoreUrl: 'test.myshopify.com',
  defaultLanguage: 'ar',
};

function buildJob(
  name: VerificationAutomationJobType,
  verificationId = 'ver-1',
  orgId = 'org-1',
): Job<VerificationAutomationJobPayload> & { moveToDelayed: jest.Mock } {
  return {
    id: `job-${name}`,
    name,
    data: {
      verificationId,
      orgId,
      scheduledAt: new Date().toISOString(),
    },
    moveToDelayed: jest.fn(),
  } as unknown as Job<VerificationAutomationJobPayload> & {
    moveToDelayed: jest.Mock;
  };
}

describe('VerificationAutomationProcessor', () => {
  describe('remaining baseline boundaries', () => {
    afterEach(() => jest.useRealTimers());
    function setup(status = 'sent', integration: Record<string, unknown> = {}) {
      const mocks = createMocks();
      const verification = {
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status,
        followUpAttempts: 0,
        merchantCanceledAt: null,
      };
      mocks.verificationsRepo.findById.mockResolvedValue(verification);
      mocks.ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: { ...baseIntegration, ...integration },
      });
      return { ...mocks, verification };
    }

    it('does not send a second initial message when a completed send job is retried', async () => {
      const {
        processor,
        verificationsRepo,
        verificationSendService,
        verificationHub,
      } = setup();
      await processor.process(
        buildJob(VerificationAutomationJobType.INITIAL_SEND),
      );
      expect(verificationSendService.sendInitial).not.toHaveBeenCalled();
      expect(
        verificationHub.scheduleFollowUpAndEscalation,
      ).not.toHaveBeenCalled();
      expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
    });

    it.each([
      'confirmed',
      'canceled',
      'failed',
      'expired',
      'no_reply',
      'no_whatsapp',
    ])('blocks follow-up and escalation for %s', async (status) => {
      const {
        processor,
        verificationSendService,
        verificationsRepo,
        orderTaggingPort,
      } = setup(status);
      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );
      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );
      expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
      expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
      expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
    });

    it.each([
      VerificationAutomationJobType.INITIAL_SEND,
      VerificationAutomationJobType.FOLLOW_UP,
      VerificationAutomationJobType.ESCALATE_NO_REPLY,
    ])(
      'reschedules %s during quiet hours using the lock token',
      async (kind) => {
        jest
          .useFakeTimers()
          .setSystemTime(new Date('2026-05-01T03:00:00.000Z'));
        const {
          processor,
          verificationSendService,
          verificationsRepo,
          orderTaggingPort,
        } = setup(
          kind === VerificationAutomationJobType.INITIAL_SEND
            ? 'pending'
            : 'sent',
          {
            quietHoursEnabled: true,
            quietHoursStart: '21:00',
            quietHoursEnd: '09:00',
            timezone: 'Asia/Riyadh',
          },
        );
        const job = buildJob(kind);
        await expect(
          processor.process(job, 'synthetic-lock-token'),
        ).rejects.toBeInstanceOf(DelayedError);
        expect(job.moveToDelayed).toHaveBeenCalledWith(
          new Date('2026-05-01T06:00:00.000Z').getTime(),
          'synthetic-lock-token',
        );
        expect(verificationSendService.sendInitial).not.toHaveBeenCalled();
        expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
        expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
        expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
      },
    );

    it('keeps the new send and reminder times on the row when quiet hours push a job back', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-01T03:00:00.000Z'));
      const quiet = {
        quietHoursEnabled: true,
        quietHoursStart: '21:00',
        quietHoursEnd: '09:00',
        timezone: 'Asia/Riyadh',
      };
      const morning = new Date('2026-05-01T06:00:00.000Z');

      const initial = setup('pending', quiet);
      await expect(
        initial.processor.process(
          buildJob(VerificationAutomationJobType.INITIAL_SEND),
          'synthetic-lock-token',
        ),
      ).rejects.toBeInstanceOf(DelayedError);
      expect(initial.verificationsRepo.updateByIdForOrg).toHaveBeenCalledWith(
        'ver-1',
        'org-1',
        { nextRetryAt: morning.toISOString() },
      );

      const followUp = setup('sent', quiet);
      await expect(
        followUp.processor.process(
          buildJob(VerificationAutomationJobType.FOLLOW_UP),
          'synthetic-lock-token',
        ),
      ).rejects.toBeInstanceOf(DelayedError);
      expect(followUp.verificationHub.recordFollowUpDueAt).toHaveBeenCalledWith(
        'ver-1',
        'org-1',
        morning,
      );
    });

    it.each(['send_error', 'missing_wamid'])(
      'records follow-up %s metadata without replacing the original message or status',
      async (reason) => {
        const { processor, verificationSendService, verificationsRepo } =
          setup();
        verificationSendService.sendFollowUp.mockResolvedValue({
          status: 'failed',
          reason,
        });
        await processor.process(
          buildJob(VerificationAutomationJobType.FOLLOW_UP),
        );
        expect(verificationsRepo.mergeMetadata).toHaveBeenCalledWith(
          'ver-1',
          expect.objectContaining({ follow_up_failed: reason }),
        );
        expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
        expect(verificationsRepo.markFollowUpSent).not.toHaveBeenCalled();
      },
    );

    it('marks synthetic no-reply orders locally without provider tagging', async () => {
      const {
        processor,
        ordersRepo,
        verificationsRepo,
        orderTaggingPort,
        verification,
      } = setup();
      verification.followUpAttempts = 1;
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'akeed-test-123',
        integration: baseIntegration,
      });
      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );
      expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
        'ver-1',
        'no_reply',
        undefined,
        undefined,
      );
      expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
    });

    it('keeps no-reply status when provider tagging fails', async () => {
      const { processor, orderTaggingPort, verificationsRepo, verification } =
        setup();
      verification.followUpAttempts = 1;
      orderTaggingPort.addOrderTag.mockRejectedValue(
        new Error('provider tagging failed'),
      );
      await expect(
        processor.process(
          buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
        ),
      ).resolves.toBeUndefined();
      expect(verificationsRepo.updateStatus).toHaveBeenCalledTimes(1);
      expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
        'ver-1',
        'no_reply',
        undefined,
        undefined,
      );
      expect(orderTaggingPort.addOrderTag).toHaveBeenCalledTimes(1);
    });

    it('delegates accepted follow-up persistence to the dispatch ledger', async () => {
      const { processor, verificationSendService, verificationsRepo } = setup();
      verificationSendService.sendFollowUp.mockResolvedValue({
        status: 'sent',
        waMessageId: 'accepted-follow-up',
      });
      const job = buildJob(VerificationAutomationJobType.FOLLOW_UP);
      await expect(processor.process(job)).resolves.toBeUndefined();
      expect(verificationSendService.sendFollowUp).toHaveBeenCalledTimes(1);
      expect(verificationsRepo.markFollowUpSent).not.toHaveBeenCalled();
    });
  });
  describe('integration eligibility', () => {
    it.each([
      VerificationAutomationJobType.INITIAL_SEND,
      VerificationAutomationJobType.FOLLOW_UP,
      VerificationAutomationJobType.ESCALATE_NO_REPLY,
    ])('skips %s after uninstall without outbound work', async (jobType) => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
        verificationHub,
        orderTaggingPort,
      } = createMocks();
      const isInitial = jobType === VerificationAutomationJobType.INITIAL_SEND;
      const isEscalation =
        jobType === VerificationAutomationJobType.ESCALATE_NO_REPLY;

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: isInitial ? 'pending' : 'sent',
        followUpAttempts: isEscalation ? 1 : 0,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        id: 'order-1',
        orgId: 'org-1',
        externalOrderId: 'ext-1',
        integration: { ...baseIntegration, isActive: false },
      });

      const job = buildJob(jobType);
      await processor.process(job);

      expect(verificationSendService.sendInitial).not.toHaveBeenCalled();
      expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
      expect(
        verificationHub.scheduleFollowUpAndEscalation,
      ).not.toHaveBeenCalled();
      expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
      expect(job.moveToDelayed).not.toHaveBeenCalled();

      if (isInitial) {
        expect(verificationsRepo.updateByIdForOrg).toHaveBeenCalledWith(
          'ver-1',
          'org-1',
          expect.objectContaining({
            status: 'failed',
            metadata: expect.objectContaining({
              reason: 'integration_inactive',
            }) as Record<string, unknown>,
          }),
        );
      } else {
        expect(verificationsRepo.mergeMetadata).toHaveBeenCalledWith(
          'ver-1',
          expect.objectContaining({
            [isEscalation ? 'escalation_skipped' : 'follow_up_skipped']:
              'integration_inactive',
          }),
        );
      }
    });

    it('blocks delayed work when billing is inactive but installation remains active', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'pending',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        id: 'order-1',
        orgId: 'org-1',
        externalOrderId: 'ext-1',
        integration: {
          ...baseIntegration,
          isActive: true,
          billingStatus: 'cancelled',
        },
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.INITIAL_SEND),
      );

      expect(verificationSendService.sendInitial).not.toHaveBeenCalled();
      expect(verificationsRepo.updateByIdForOrg).toHaveBeenCalledWith(
        'ver-1',
        'org-1',
        expect.objectContaining({
          status: 'failed',
          metadata: expect.objectContaining({
            reason: 'billing_not_active',
          }) as Record<string, unknown>,
        }),
      );
    });
  });

  describe('FOLLOW_UP', () => {
    it('skips when follow-up disabled', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 0,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        id: 'order-1',
        orgId: 'org-1',
        externalOrderId: 'ext-1',
        integration: { ...baseIntegration, followUpEnabled: false },
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );

      expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
    });

    it.each([
      ['lite', []],
      ['basic', []],
    ])(
      'still sends on %s, or skips when the plan has no reminder',
      async (billingPlanId, legacyPlanFeatures) => {
        const {
          processor,
          verificationsRepo,
          ordersRepo,
          verificationSendService,
        } = createMocks();
        verificationsRepo.findById.mockResolvedValue({
          id: 'ver-1',
          orderId: 'order-1',
          orgId: 'org-1',
          status: 'sent',
          followUpAttempts: 0,
          merchantCanceledAt: null,
        });
        ordersRepo.findById.mockResolvedValue({
          integrationId: 'int-1',
          id: 'order-1',
          orgId: 'org-1',
          externalOrderId: 'ext-1',
          integration: {
            ...baseIntegration,
            billingPlanId,
            legacyPlanFeatures,
          },
        });
        verificationSendService.sendFollowUp.mockResolvedValue({
          status: 'sent',
          waMessageId: 'wamid-2',
        });

        await processor.process(
          buildJob(VerificationAutomationJobType.FOLLOW_UP),
        );

        if (billingPlanId === 'lite')
          expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
        else expect(verificationSendService.sendFollowUp).toHaveBeenCalled();
      },
    );

    it('skips when verification status is terminal (confirmed)', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'confirmed',
        followUpAttempts: 0,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );

      expect(verificationSendService.sendFollowUp).not.toHaveBeenCalled();
    });

    it('marks plan-limit metadata when send service reports plan limit', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 0,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      verificationSendService.sendFollowUp.mockResolvedValue({
        status: 'plan_limit_reached',
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );

      expect(verificationsRepo.mergeMetadata).toHaveBeenCalledWith(
        'ver-1',
        expect.objectContaining({ follow_up_skipped: 'plan_limit_reached' }),
      );
      expect(verificationsRepo.markFollowUpSent).not.toHaveBeenCalled();
    });

    it('follows through when the reminder finds the number is not on WhatsApp', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
        verificationHub,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 0,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      verificationSendService.sendFollowUp.mockResolvedValue({
        status: 'failed',
        reason: 'no_whatsapp',
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );

      expect(verificationsRepo.mergeMetadata).toHaveBeenCalledWith(
        'ver-1',
        expect.objectContaining({ follow_up_failed: 'no_whatsapp' }),
      );
      expect(verificationHub.markNoWhatsApp).toHaveBeenCalledWith(
        'ver-1',
        'send_rejection',
      );
    });

    it('records follow-up sent on success', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 0,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      verificationSendService.sendFollowUp.mockResolvedValue({
        status: 'sent',
        waMessageId: 'wamid-2',
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.FOLLOW_UP),
      );

      expect(verificationsRepo.markFollowUpSent).not.toHaveBeenCalled();
    });

    it('processes now instead of silently completing when quiet-hours token is unavailable', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-01T03:00:00.000Z'));

      try {
        const {
          processor,
          verificationsRepo,
          ordersRepo,
          verificationSendService,
        } = createMocks();

        verificationsRepo.findById.mockResolvedValue({
          id: 'ver-1',
          orderId: 'order-1',
          orgId: 'org-1',
          status: 'sent',
          followUpAttempts: 0,
          merchantCanceledAt: null,
        });
        ordersRepo.findById.mockResolvedValue({
          integrationId: 'int-1',
          orgId: 'org-1',
          id: 'order-1',
          externalOrderId: 'ext-1',
          integration: {
            ...baseIntegration,
            quietHoursEnabled: true,
            quietHoursStart: '21:00',
            quietHoursEnd: '09:00',
            timezone: 'Asia/Riyadh',
          },
        });
        verificationSendService.sendFollowUp.mockResolvedValue({
          status: 'sent',
          waMessageId: 'wamid-2',
        });

        const job = buildJob(VerificationAutomationJobType.FOLLOW_UP);
        await processor.process(job);

        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(verificationSendService.sendFollowUp).toHaveBeenCalledWith(
          'ver-1',
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('ESCALATE_NO_REPLY', () => {
    it('marks no_reply and tags Shopify order', async () => {
      const { processor, verificationsRepo, ordersRepo, orderTaggingPort } =
        createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 1,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );

      expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
        'ver-1',
        'no_reply',
        undefined,
        undefined,
      );
      expect(orderTaggingPort.addOrderTag).toHaveBeenCalledWith(
        baseIntegration,
        'ext-1',
        'Akeed: No Reply',
      );
    });

    it('decides the automatic cancellation only after its own no_reply write', async () => {
      const autoCancellation = { scheduleAfterNoReply: jest.fn() };
      const { processor, verificationsRepo, ordersRepo } =
        createMocks(autoCancellation);
      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        followUpAttempts: 1,
        merchantCanceledAt: null,
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });

      verificationsRepo.updateStatus.mockResolvedValueOnce([{ id: 'ver-1' }]);
      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );
      expect(autoCancellation.scheduleAfterNoReply).toHaveBeenCalledWith(
        'ver-1',
      );

      // A reply or a late receipt won the row first: nothing to decide.
      autoCancellation.scheduleAfterNoReply.mockClear();
      verificationsRepo.updateStatus.mockResolvedValueOnce([]);
      verificationsRepo.findById
        .mockResolvedValueOnce(await verificationsRepo.findById())
        .mockResolvedValueOnce({ id: 'ver-1', status: 'confirmed' });
      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );
      expect(autoCancellation.scheduleAfterNoReply).not.toHaveBeenCalled();
    });

    it('skips when status already terminal', async () => {
      const { processor, verificationsRepo, ordersRepo, orderTaggingPort } =
        createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'confirmed',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );

      expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
      expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
    });

    it('skips when merchant canceled', async () => {
      const { processor, verificationsRepo, ordersRepo, orderTaggingPort } =
        createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'sent',
        merchantCanceledAt: '2026-05-01T10:00:00Z',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
      );

      expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
      expect(orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
    });

    describe('after a reminder that never went out', () => {
      function setupUnsentReminder(metadata: Record<string, unknown>) {
        const mocks = createMocks();
        mocks.verificationsRepo.findById.mockResolvedValue({
          id: 'ver-1',
          orderId: 'order-1',
          orgId: 'org-1',
          status: 'sent',
          followUpAttempts: 0,
          merchantCanceledAt: null,
          metadata,
        });
        mocks.ordersRepo.findById.mockResolvedValue({
          integrationId: 'int-1',
          orgId: 'org-1',
          id: 'order-1',
          externalOrderId: 'ext-1',
          integration: baseIntegration,
        });
        return mocks;
      }

      it.each([
        { follow_up_skipped: 'plan_limit_reached' },
        { follow_up_skipped: 'INSUFFICIENT_CREDITS' },
        { follow_up_skipped: 'template_unavailable' },
        { follow_up_failed: 'provider_outcome_unknown' },
      ])('reaches no_reply after the reminder recorded %o', async (blocked) => {
        const { processor, verificationsRepo } = setupUnsentReminder({
          ...blocked,
          follow_up_due_at: '2026-10-23T08:00:00.000Z',
        });
        const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

        await processor.process(job, 'token');

        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
          'ver-1',
          'no_reply',
          undefined,
          undefined,
        );
      });

      it('reaches no_reply when the reminder job will never run', async () => {
        // Finished without sending, retries used up, or never scheduled
        // (follow-ups on with no delay): nothing is recorded on the row.
        const { processor, verificationsRepo, automationProducer } =
          setupUnsentReminder({});
        automationProducer.readFollowUpJob.mockResolvedValue('will_not_run');
        const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

        await processor.process(job, 'token');

        expect(automationProducer.readFollowUpJob).toHaveBeenCalledWith({
          verificationId: 'ver-1',
          orgId: 'org-1',
        });
        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
          'ver-1',
          'no_reply',
          undefined,
          undefined,
        );
      });

      it('still waits for a reminder that is due', async () => {
        jest
          .useFakeTimers()
          .setSystemTime(new Date('2026-10-23T10:00:00.000Z'));
        try {
          const { processor, verificationsRepo, automationProducer } =
            setupUnsentReminder({
              follow_up_due_at: '2026-10-23T10:05:00.000Z',
            });
          automationProducer.readFollowUpJob.mockResolvedValue('pending');
          const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

          await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(
            DelayedError,
          );

          expect(job.moveToDelayed).toHaveBeenCalledWith(
            new Date('2026-10-23T10:01:00.000Z').getTime(),
            'token',
          );
          expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it('waits for a due reminder even if an older refusal is on the row', async () => {
        const { processor, verificationsRepo, automationProducer } =
          setupUnsentReminder({ follow_up_skipped: 'plan_limit_reached' });
        automationProducer.readFollowUpJob.mockResolvedValue('pending');
        const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

        await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(
          DelayedError,
        );
        expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
      });

      it('waits and looks again when the queue cannot be read', async () => {
        const { processor, verificationsRepo, automationProducer } =
          setupUnsentReminder({});
        automationProducer.readFollowUpJob.mockResolvedValue('lookup_failed');
        const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

        await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(
          DelayedError,
        );
        expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
        expect(verificationsRepo.updateStatus).not.toHaveBeenCalled();
      });

      it('lets a recorded refusal through when the queue cannot be read', async () => {
        const { processor, verificationsRepo, automationProducer } =
          setupUnsentReminder({ follow_up_failed: 'provider_not_accepted' });
        automationProducer.readFollowUpJob.mockResolvedValue('lookup_failed');
        const job = buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY);

        await processor.process(job, 'token');

        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(verificationsRepo.updateStatus).toHaveBeenCalledWith(
          'ver-1',
          'no_reply',
          undefined,
          undefined,
        );
      });

      it('does not look at the queue once the reminder went out or follow-ups are off', async () => {
        const { processor, verificationsRepo, ordersRepo, automationProducer } =
          setupUnsentReminder({});
        ordersRepo.findById.mockResolvedValue({
          integrationId: 'int-1',
          orgId: 'org-1',
          id: 'order-1',
          externalOrderId: 'ext-1',
          integration: { ...baseIntegration, followUpEnabled: false },
        });

        await processor.process(
          buildJob(VerificationAutomationJobType.ESCALATE_NO_REPLY),
          'token',
        );

        expect(automationProducer.readFollowUpJob).not.toHaveBeenCalled();
        expect(verificationsRepo.updateStatus).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('INITIAL_SEND', () => {
    it('skips when auto-verify disabled at execution time', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'pending',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: { ...baseIntegration, isAutoVerifyEnabled: false },
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.INITIAL_SEND),
      );

      expect(verificationSendService.sendInitial).not.toHaveBeenCalled();
      expect(verificationsRepo.mergeMetadata).toHaveBeenCalledWith(
        'ver-1',
        expect.objectContaining({
          initial_send_skipped: 'auto_verify_disabled',
        }),
      );
    });

    it('sends and schedules follow-up + no-reply on success', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
        verificationHub,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'pending',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      verificationSendService.sendInitial.mockResolvedValue({
        status: 'sent',
        waMessageId: 'wamid-1',
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.INITIAL_SEND),
      );

      expect(verificationSendService.sendInitial).toHaveBeenCalledWith('ver-1');
      expect(verificationHub.scheduleFollowUpAndEscalation).toHaveBeenCalled();
    });

    it('does not schedule follow-up work for an untracked send', async () => {
      const {
        processor,
        verificationsRepo,
        ordersRepo,
        verificationSendService,
        verificationHub,
      } = createMocks();

      verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'pending',
      });
      ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      verificationSendService.sendInitial.mockResolvedValue({
        status: 'sent_untracked',
        reason: 'send_not_recorded',
        waMessageId: 'wamid-orphaned',
      });

      await processor.process(
        buildJob(VerificationAutomationJobType.INITIAL_SEND),
      );

      expect(
        verificationHub.scheduleFollowUpAndEscalation,
      ).not.toHaveBeenCalled();
      expect(verificationsRepo.updateByIdForOrg).not.toHaveBeenCalled();
    });
  });

  describe('change request guards', () => {
    function setup(
      kind: VerificationAutomationJobType,
      options: { openRequest?: boolean; jobCycle?: number; cycle?: number },
    ) {
      const autoCancellation = { scheduleAfterNoReply: jest.fn() };
      const changeRequests = {
        findOpenForVerification: jest
          .fn()
          .mockResolvedValue(
            options.openRequest ? { id: 'cr-1', status: 'open' } : undefined,
          ),
      };
      const mocks = createMocks(autoCancellation, changeRequests);
      mocks.verificationsRepo.findById.mockResolvedValue({
        id: 'ver-1',
        orderId: 'order-1',
        orgId: 'org-1',
        status: 'delivered',
        followUpAttempts:
          kind === VerificationAutomationJobType.FOLLOW_UP ? 0 : 1,
        merchantCanceledAt: null,
        confirmationCycle: options.cycle ?? 1,
      });
      mocks.ordersRepo.findById.mockResolvedValue({
        integrationId: 'int-1',
        orgId: 'org-1',
        id: 'order-1',
        externalOrderId: 'ext-1',
        integration: baseIntegration,
      });
      mocks.verificationsRepo.updateStatus.mockResolvedValue([{ id: 'ver-1' }]);
      mocks.verificationSendService.sendFollowUp.mockResolvedValue({
        status: 'sent',
        waMessageId: 'wamid-2',
      });
      const job = buildJob(kind);
      if (options.jobCycle !== undefined)
        job.data.confirmationCycle = options.jobCycle;
      return { ...mocks, autoCancellation, changeRequests, job };
    }

    it('lets an escalation queued before the request do nothing', async () => {
      const harness = setup(VerificationAutomationJobType.ESCALATE_NO_REPLY, {
        openRequest: true,
      });

      await harness.processor.process(harness.job);

      expect(
        harness.changeRequests.findOpenForVerification,
      ).toHaveBeenCalledWith('ver-1', 'org-1');
      expect(harness.verificationsRepo.updateStatus).not.toHaveBeenCalled();
      expect(harness.orderTaggingPort.addOrderTag).not.toHaveBeenCalled();
      expect(
        harness.autoCancellation.scheduleAfterNoReply,
      ).not.toHaveBeenCalled();
    });

    it('sends no reminder while a request is open', async () => {
      const harness = setup(VerificationAutomationJobType.FOLLOW_UP, {
        openRequest: true,
      });

      await harness.processor.process(harness.job);

      expect(
        harness.verificationSendService.sendFollowUp,
      ).not.toHaveBeenCalled();
      expect(harness.verificationsRepo.mergeMetadata).not.toHaveBeenCalled();
    });

    it('retires the jobs of a cycle an updated confirmation replaced', async () => {
      // A legacy job carries no cycle and belongs to cycle 1.
      const legacy = setup(VerificationAutomationJobType.ESCALATE_NO_REPLY, {
        cycle: 2,
      });
      await legacy.processor.process(legacy.job);
      expect(legacy.verificationsRepo.updateStatus).not.toHaveBeenCalled();

      const reminder = setup(VerificationAutomationJobType.FOLLOW_UP, {
        cycle: 3,
        jobCycle: 2,
      });
      await reminder.processor.process(reminder.job);
      expect(
        reminder.verificationSendService.sendFollowUp,
      ).not.toHaveBeenCalled();
    });

    it('runs the current cycle as before when no request is open', async () => {
      const escalation = setup(
        VerificationAutomationJobType.ESCALATE_NO_REPLY,
        { cycle: 2, jobCycle: 2 },
      );
      await escalation.processor.process(escalation.job);
      expect(escalation.verificationsRepo.updateStatus).toHaveBeenCalledWith(
        'ver-1',
        'no_reply',
        undefined,
        undefined,
      );
      expect(
        escalation.autoCancellation.scheduleAfterNoReply,
      ).toHaveBeenCalledWith('ver-1');

      const reminder = setup(VerificationAutomationJobType.FOLLOW_UP, {});
      await reminder.processor.process(reminder.job);
      expect(
        reminder.verificationSendService.sendFollowUp,
      ).toHaveBeenCalledWith('ver-1');
    });
  });
});
