import { CustomerPhoneArchiveRepository } from '../../infrastructure/database/repositories/customer-phone-archive.repository';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';
import {
  customerRiskLevel,
  type CustomerHistory,
  type RiskLevel,
} from '../../shared/verification/customer-history';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { isPlanFeatureAvailable } from '../../shared/billing/plan-features.policy';
import { NormalizedOrder } from '../../shared/interfaces/order.interface';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { integrations, orders } from '../../infrastructure/database/schema';
import { OrderEligibilityService } from './order-eligibility.service';
import { VerificationSendService } from './verification-send.service';
import { BillingEntitlementService } from './billing-entitlement.service';
import { CreditEligibilityService } from './credit-eligibility.service';
import { AdminStoreLifecyclesRepository } from '../../infrastructure/database/repositories/admin-store-lifecycles.repository';
import { VerificationAutomationProducer } from '../verification-automation/verification-automation.producer';
import { OutboundWebhookProducer } from '../outbound-webhooks/outbound-webhook.producer';
import { AutoCancellationProducer } from '../auto-cancellation/auto-cancellation.producer';
import { CustomerCancellationsRepository } from '../../infrastructure/database/repositories/customer-cancellations.repository';
import { adjustForQuietHours } from '../../shared/utils/quiet-hours.util';
import { isSendFailureReason } from '../../shared/verification/verification-lifecycle';
import { isCapacityBlockReason } from '../../shared/verification/capacity-block';
import { explicitInitialSendMetadata } from '../../shared/verification/explicit-initial-send';
import { UsageAlertService } from './usage-alert.service';
import {
  DUPLICATE_ORDER_WINDOW_HOURS,
  shouldCheckForDuplicate,
} from '../../shared/verification/duplicate-order.policy';
import { NO_WHATSAPP_SEND_REASON } from '../../shared/verification/delivery-failure.policy';
import type { TemplateLanguage } from '../../shared/messaging/template-registry.types';
import {
  isSyntheticOrder,
  isSyntheticTestOrderId,
} from '../../shared/commerce/synthetic-order';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';

type IntegrationRecord = typeof integrations.$inferSelect;

type SkippedResult = { skipped: true; reason: string; orderId?: string };
type ProcessedResult = {
  orderId: string;
  verificationId: string;
  existing?: true;
};
type HandleNewOrderResult = SkippedResult | ProcessedResult;
type SyntheticTestResult =
  | SkippedResult
  | (ProcessedResult & {
      deliveryStatus:
        | 'sent'
        | 'sent_untracked'
        | 'failed'
        | 'plan_limit_reached'
        | 'skipped'
        | 'outcome_unknown'
        | 'recovery_pending';
      reason?: string;
    });
/**
 * `onboarding` is the free test a merchant sends to their own phone during
 * setup. It may run before onboarding completes and without a plan, is never
 * charged, and always sends immediately (quiet hours and send delay apply only
 * to real orders).
 */
export type SyntheticTestMode = 'dashboard' | 'onboarding';

type RiskSnapshot = {
  riskLevel: RiskLevel | null;
  riskCounts: CustomerHistory | null;
};

type PreparedVerification = {
  order: Awaited<ReturnType<OrdersRepository['create']>>;
  verification: {
    id: string;
    status?: string | null;
    lastSentAt?: string | null;
  };
  existing: boolean;
  /** This call created the verification at `blocked`. */
  blocked?: boolean;
  /** This call created the verification at `on_hold`. */
  held?: boolean;
};

@Injectable()
export class VerificationHubService {
  private readonly logger = new Logger(VerificationHubService.name);

  constructor(
    private ordersRepo: OrdersRepository,
    private verificationsRepo: VerificationsRepository,
    private readonly commerceOutcomes: CommerceOutcomeRegistryService,
    private orderEligibilityService: OrderEligibilityService,
    private verificationSendService: VerificationSendService,
    private readonly billingEntitlementService: BillingEntitlementService,
    private readonly creditEligibility: CreditEligibilityService,
    private readonly automationProducer: VerificationAutomationProducer,
    @Optional()
    private readonly adminLifecycles?: AdminStoreLifecyclesRepository,
    @Optional()
    private readonly usageAlerts?: UsageAlertService,
    @Optional()
    private readonly outboundWebhooks?: OutboundWebhookProducer,
    @Optional()
    private readonly customerCancellations?: CustomerCancellationsRepository,
    @Optional()
    private readonly cancellationQueue?: AutoCancellationProducer,
    @Optional() private readonly phoneHasher?: CustomerPhoneHasher,
    @Optional() private readonly phoneArchive?: CustomerPhoneArchiveRepository,
  ) {}

  async handleNewOrder(
    orderData: NormalizedOrder,
    integration: IntegrationRecord,
    options: { explicitlyRequested?: boolean } = {},
  ): Promise<HandleNewOrderResult> {
    const denial = await this.validateIntegrationCanVerify(
      orderData,
      integration,
      options.explicitlyRequested,
    );
    // Out of plan allowance or credits: the order is still kept, at
    // `blocked`, so it is not lost and recovery can send it later.
    const capacityDenial = isCapacityBlockReason(denial) ? denial : null;
    if (denial && !capacityDenial) {
      return { skipped: true, reason: denial };
    }

    const isTestOrder = isSyntheticTestOrderId(orderData.externalOrderId);
    if (!isTestOrder) {
      await this.adminLifecycles?.markMilestone(
        integration.id,
        'firstEligibleOrderAt',
        undefined,
        { eligible_real_cod_detected: 'captured_exact' },
      );
    }

    this.logger.log(
      buildBackendLog(VerificationHubService.name, {
        action: 'verification-order-process',
        outcome: 'success',
        orgId: integration.orgId,
        shopDomain: integration.platformStoreUrl,
        integrationId: integration.id,
        orderId: orderData.externalOrderId,
      }),
    );

    const prepared = await this.prepareVerification(orderData, integration, {
      capacityDenial,
      blockOnCapacity: true,
      checkDuplicate: shouldCheckForDuplicate({
        explicitlyRequested: Boolean(options.explicitlyRequested),
        isTestOrder,
        duplicateReviewed: Boolean(orderData.duplicateReviewed),
        customerPhone: orderData.customerPhone,
        totalPrice: orderData.totalPrice,
      }),
      initialSendMetadata: options.explicitlyRequested
        ? explicitInitialSendMetadata
        : undefined,
    });
    if ('skipped' in prepared) return prepared;
    const { order, verification } = prepared;
    // A possible duplicate waits for the merchant: nothing is sent.
    if (prepared.held) {
      return { orderId: order.id, verificationId: verification.id };
    }
    if (prepared.blocked) {
      await this.usageAlerts?.evaluateOrg(order.orgId);
      return { orderId: order.id, verificationId: verification.id };
    }
    if (prepared.existing) {
      if (options.explicitlyRequested) {
        return {
          orderId: order.id,
          verificationId: verification.id,
          existing: true,
        };
      }
      // Still out of capacity: a redelivery leaves the order where it is
      // rather than reopening it only to block it again.
      if (capacityDenial) {
        return { orderId: order.id, verificationId: verification.id };
      }
      // A re-delivered or merchant-retried ingestion event may resume a
      // verification that never actually sent. Both guards below are status
      // based, and the dispatch ledger keys one logical send per verification,
      // so this is safe for every platform: an already-sent verification is
      // never re-sent.
      const reopened =
        await this.verificationsRepo.reopenRetryableInitialFailure(
          verification.id,
          order.orgId,
        );
      if (
        reopened ||
        (verification.status === 'pending' && !verification.lastSentAt)
      ) {
        await this.dispatchInitialSend(verification, order, integration);
      }
      return { orderId: order.id, verificationId: verification.id };
    }

    await this.dispatchInitialSend(verification, order, integration);

    return { orderId: order.id, verificationId: verification.id };
  }

  async handleSyntheticTestOrder(
    orderData: NormalizedOrder,
    integration: IntegrationRecord,
    mode: SyntheticTestMode = 'dashboard',
    options: { language?: TemplateLanguage } = {},
  ): Promise<SyntheticTestResult> {
    const billingExempt = mode === 'onboarding';
    const sourceReason = await this.validateSyntheticTestSource(
      orderData,
      integration,
      billingExempt,
    );
    if (sourceReason) return { skipped: true, reason: sourceReason };

    const prepared = await this.prepareVerification(orderData, integration, {
      skipSlotCheck: billingExempt,
    });
    if ('skipped' in prepared) return prepared;
    const { order, verification } = prepared;
    if (prepared.existing) {
      return {
        orderId: order.id,
        verificationId: verification.id,
        deliveryStatus: 'skipped',
        reason: 'verification_already_exists',
      };
    }
    const delivery = await this.verificationSendService.sendInitial(
      verification.id,
      {
        billingExempt,
        ...(options.language ? { testLanguage: options.language } : {}),
      },
    );

    // A test order is never kept for recovery: it reports its result now.
    await this.applyInitialSendFailure(verification.id, order.orgId, delivery, {
      blockOnCapacity: false,
    });

    return {
      orderId: order.id,
      verificationId: verification.id,
      deliveryStatus: delivery.status,
      reason: delivery.reason,
    };
  }

  /**
   * Schedules the follow-up send and the no-reply escalation, applying
   * quiet-hours adjustment and ensuring no-reply runs strictly after a
   * follow-up attempt when follow-ups are enabled.
   */
  async scheduleFollowUpAndEscalation(params: {
    verificationId: string;
    orgId: string;
    integration: IntegrationRecord;
    baselineSentAt: Date;
    reminderAlreadySent?: boolean;
  }): Promise<void> {
    // An undeliverable receipt that beat the acceptance is applied while the
    // acceptance is recorded, so the row can already be `no_whatsapp` here.
    // Nothing is scheduled for it; the side effects run instead.
    const current = await this.verificationsRepo.findById(
      params.verificationId,
    );
    if (current?.status === 'no_whatsapp') {
      await this.markNoWhatsApp(params.verificationId, 'parked_receipt');
      return;
    }
    const { integration, baselineSentAt } = params;
    const baseMs = baselineSentAt.getTime();
    // Jobs carry the cycle they were scheduled for, so they retire with it.
    const cycle =
      typeof current?.confirmationCycle === 'number'
        ? { confirmationCycle: current.confirmationCycle }
        : {};

    const quietConfig = {
      enabled: integration.quietHoursEnabled,
      start: integration.quietHoursStart,
      end: integration.quietHoursEnd,
      timezone: integration.timezone,
    };

    let followUpDueAt: Date | null = null;
    if (
      integration.followUpEnabled &&
      isPlanFeatureAvailable(integration, 'reminder') &&
      !params.reminderAlreadySent &&
      (integration.followUpDelayMinutes ?? 0) > 0
    ) {
      followUpDueAt = adjustForQuietHours(
        new Date(baseMs + integration.followUpDelayMinutes * 60_000),
        quietConfig,
      );
      await this.automationProducer.enqueueFollowUp({
        verificationId: params.verificationId,
        orgId: params.orgId,
        dueAt: followUpDueAt,
        ...cycle,
      });
      await this.recordFollowUpDueAt(
        params.verificationId,
        params.orgId,
        followUpDueAt,
      );
    }

    const escalationMinutes = Math.max(
      0,
      integration.escalationDelayMinutes ?? 0,
    );
    if (integration.escalationEnabled && escalationMinutes > 0) {
      let escalationDueAt = adjustForQuietHours(
        new Date(baseMs + escalationMinutes * 60_000),
        quietConfig,
      );

      // Preserve at least one follow-up attempt before no-reply fires.
      if (followUpDueAt && escalationDueAt <= followUpDueAt) {
        escalationDueAt = new Date(followUpDueAt.getTime() + 60_000);
      }

      await this.automationProducer.enqueueNoReplyEscalation({
        verificationId: params.verificationId,
        orgId: params.orgId,
        dueAt: escalationDueAt,
        ...cycle,
      });
    }
  }

  /**
   * Keeps the reminder's due time on the row so the dashboard can say "Reminder
   * scheduled for 9:00" -- the job itself lives only in the queue. Display
   * only: the message and its follow-up job already exist, so a failed write
   * is logged rather than thrown (a throw would retry work that succeeded).
   */
  async recordFollowUpDueAt(
    verificationId: string,
    orgId: string,
    dueAt: Date,
  ): Promise<void> {
    try {
      await this.verificationsRepo.mergeMetadata(verificationId, {
        follow_up_due_at: dueAt.toISOString(),
      });
    } catch (error) {
      this.logger.warn(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-follow-up-due-record',
          outcome: 'failure',
          orgId,
          verificationId,
          ...normalizeError(error),
        }),
      );
    }
  }

  /**
   * What follows a verification reaching `no_whatsapp`: the reminder and the
   * no-reply escalation are removed, the dashboard's reminder hint is cleared,
   * and the order is tagged in its store.
   *
   * Callers invoke it only after their own write made the transition, so a
   * duplicate or late receipt never gets here. It re-reads the row and does
   * nothing unless it is still `no_whatsapp` (a customer reply may have won in
   * between). Never throws: the provider receipt that led here is already
   * recorded, and the processor's status guard covers a reminder this misses.
   */
  async markNoWhatsApp(
    verificationId: string,
    via: 'receipt' | 'send_rejection' | 'parked_receipt',
  ): Promise<void> {
    try {
      const verification =
        await this.verificationsRepo.findById(verificationId);
      if (!verification || verification.status !== 'no_whatsapp') {
        this.logger.log(
          buildBackendLog(VerificationHubService.name, {
            action: 'verification-no-whatsapp',
            outcome: 'skipped',
            verificationId,
            via,
            reason: verification ? 'status_changed' : 'not_found',
          }),
        );
        return;
      }
      const orgId = verification.orgId;
      await this.automationProducer.cancelPendingReminders({
        verificationId,
        orgId,
      });
      await this.verificationsRepo.removeMetadataKeys(verificationId, [
        'follow_up_due_at',
      ]);

      const order = await this.ordersRepo.findById(verification.orderId);
      let tag: 'dispatched' | 'skipped' = 'skipped';
      if (
        order &&
        order.orgId === orgId &&
        order.integrationId &&
        !isSyntheticOrder(order)
      ) {
        await this.commerceOutcomes.dispatch({
          orgId,
          integrationId: order.integrationId,
          externalOrderId: order.externalOrderId,
          action: 'automatic_no_whatsapp_tagging',
          correlationId: verificationId,
        });
        tag = 'dispatched';
      }
      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-no-whatsapp',
          outcome: 'success',
          orgId,
          verificationId,
          via,
          providerErrorCode: verification.deliveryErrorCode ?? 'unknown',
          tag,
        }),
      );
    } catch (error) {
      this.logger.error(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-no-whatsapp',
          outcome: 'failure',
          verificationId,
          via,
          ...normalizeError(error),
        }),
      );
    }
  }

  async finalizeVerification(
    verificationId: string,
    status: string,
    options: { skipIfSynced?: boolean } = {},
  ) {
    this.logger.log(
      buildBackendLog(VerificationHubService.name, {
        action: 'verification-finalize',
        outcome: 'success',
        verificationId,
        status,
      }),
    );

    const verification = await this.verificationsRepo.findById(verificationId);
    if (!verification) return;

    const order = await this.ordersRepo.findById(verification.orderId);
    if (!order || order.orgId !== verification.orgId) return;

    if (status === 'confirmed' || status === 'canceled') {
      // The answer's outbound webhook event, if any, was written with it;
      // this only makes its delivery prompt. Never throws.
      await this.outboundWebhooks?.kickDue();
    }

    if (
      !isSyntheticOrder(order) &&
      (status === 'confirmed' || status === 'canceled')
    ) {
      await this.synchronizeExternalOrder(
        order,
        status,
        verification.id,
        verification.orgId,
        options,
      );
      if (
        status === 'canceled' &&
        this.customerCancellations &&
        this.cancellationQueue
      ) {
        const [request] =
          await this.customerCancellations.findByVerificationIds(
            verification.orgId,
            [verification.id],
          );
        if (request?.status === 'queued')
          await this.cancellationQueue.enqueueCustomerCancellation(
            request.id,
            new Date(request.nextCheckAt),
          );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Returns a skip reason string if the integration is not eligible for
   * verification, or `null` if processing should continue.
   */
  private async validateIntegrationCanVerify(
    orderData: NormalizedOrder,
    integration: IntegrationRecord,
    explicitlyRequested = false,
  ): Promise<string | null> {
    const eligibility =
      this.orderEligibilityService.evaluateOrderForVerification({
        order: orderData,
        integration,
      });
    if (!eligibility.eligible) {
      const signalSuffix = eligibility.matchedSignal
        ? `, signal=${eligibility.matchedSignal}`
        : '';
      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-order-eligibility-check',
          outcome: 'skipped',
          orgId: integration.orgId,
          shopDomain: integration.platformStoreUrl,
          integrationId: integration.id,
          orderId: orderData.externalOrderId,
          reason: `${eligibility.reason}${signalSuffix}`,
        }),
      );
      return eligibility.reason;
    }

    if (!explicitlyRequested && !integration.isAutoVerifyEnabled) {
      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-order-eligibility-check',
          outcome: 'skipped',
          orgId: integration.orgId,
          integrationId: integration.id,
          orderId: orderData.externalOrderId,
          reason: 'auto_verify_disabled',
        }),
      );
      return 'auto_verify_disabled';
    }

    if (integration.onboardingStatus !== 'completed') {
      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-order-eligibility-check',
          outcome: 'skipped',
          orgId: integration.orgId,
          integrationId: integration.id,
          orderId: orderData.externalOrderId,
          reason: 'onboarding_incomplete',
          onboardingStatus: integration.onboardingStatus ?? 'unknown',
        }),
      );
      return 'onboarding_incomplete';
    }

    return (
      this.billingEntitlementService.evaluateAccess(integration, {
        id: orderData.integrationId,
        orgId: orderData.orgId,
      }).reason ?? (await this.creditEligibility.resolveDenial(integration))
    );
  }

  private async validateSyntheticTestSource(
    orderData: NormalizedOrder,
    integration: IntegrationRecord,
    billingExempt = false,
  ): Promise<string | null> {
    if (
      orderData.orgId !== integration.orgId ||
      orderData.integrationId !== integration.id
    ) {
      return 'source_identity_mismatch';
    }
    if (!integration.isActive) return 'integration_inactive';
    if (billingExempt) return null;
    if (integration.onboardingStatus !== 'completed') {
      return 'onboarding_incomplete';
    }
    return (
      this.billingEntitlementService.evaluateAccess(integration, {
        id: orderData.integrationId,
        orgId: orderData.orgId,
      }).reason ?? (await this.creditEligibility.resolveDenial(integration))
    );
  }

  private async findOrCreateOrder(orderData: NormalizedOrder) {
    const existing = await this.ordersRepo.findBySourceExternalId({
      orgId: orderData.orgId,
      integrationId: orderData.integrationId,
      externalOrderId: orderData.externalOrderId,
    });
    if (existing) return existing;

    return this.ordersRepo.createIfAbsent({
      ...this.toOrderInsertPayload(orderData),
      integrationId: orderData.integrationId,
      externalOrderId: orderData.externalOrderId,
    });
  }

  private async riskSnapshot(
    order: PreparedVerification['order'],
  ): Promise<RiskSnapshot> {
    const empty = { riskLevel: null, riskCounts: null };
    if (isSyntheticOrder(order)) return empty;
    try {
      const phoneHash = this.phoneHasher?.hash(order.customerPhone);
      if (!phoneHash || !this.phoneArchive) return empty;
      const history = await this.phoneArchive.findOrderHistory(order.orgId, [
        { orderId: order.id, phoneHash },
      ]);
      const counts = history.get(order.id);
      return counts
        ? { riskLevel: customerRiskLevel(counts), riskCounts: counts }
        : empty;
    } catch {
      // Query errors may contain sensitive parameters.
      this.logger.warn(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-risk-snapshot',
          outcome: 'failure',
          orgId: order.orgId,
        }),
      );
      return empty;
    }
  }

  private async prepareVerification(
    orderData: NormalizedOrder,
    integration: IntegrationRecord,
    options: {
      skipSlotCheck?: boolean;
      /** A capacity refusal already known before the slot check. */
      capacityDenial?: string | null;
      /** Keep a capacity-refused order at `blocked` instead of skipping. */
      blockOnCapacity?: boolean;
      /** Hold the order when an earlier one of the store looks the same. */
      checkDuplicate?: boolean;
      initialSendMetadata?: Record<string, unknown>;
    } = {},
  ): Promise<SkippedResult | PreparedVerification> {
    const order = await this.findOrCreateOrder(orderData);
    const existingVerification = await this.verificationsRepo.findByOrderId(
      order.id,
    );
    if (existingVerification) {
      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-create-for-order',
          outcome: 'skipped',
          orgId: integration.orgId,
          integrationId: integration.id,
          orderId: order.id,
          verificationId: existingVerification.id,
          reason: 'verification_already_exists',
        }),
      );
      return {
        order,
        verification: existingVerification,
        existing: true,
      };
    }

    const snapshot = await this.riskSnapshot(order);

    // Before the capacity check: a held order takes no capacity, and the send
    // path checks capacity again if the merchant sends it.
    if (options.checkDuplicate) {
      const duplicateOfOrderId = await this.ordersRepo.findPossibleDuplicateOf({
        orgId: order.orgId,
        orderId: order.id,
        windowHours: DUPLICATE_ORDER_WINDOW_HOURS,
      });
      if (duplicateOfOrderId) {
        return this.createHeldVerification(
          order,
          integration,
          duplicateOfOrderId,
          snapshot,
          options.initialSendMetadata,
        );
      }
    }

    const slotCheck = options.capacityDenial
      ? { available: false as const, reason: options.capacityDenial }
      : options.skipSlotCheck
        ? { available: true as const }
        : await this.billingEntitlementService.hasAvailableSlot(integration);
    if (!slotCheck.available) {
      const reason = slotCheck.reason ?? 'plan_limit_reached';
      if (options.blockOnCapacity && isCapacityBlockReason(reason)) {
        return this.createBlockedVerification(
          order,
          integration,
          reason,
          snapshot,
          options.initialSendMetadata,
        );
      }
      this.logger.warn(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-create-for-order',
          outcome: 'skipped',
          orgId: integration.orgId,
          shopDomain: integration.platformStoreUrl,
          integrationId: integration.id,
          orderId: order.id,
          consumedCount:
            'consumedCount' in slotCheck ? slotCheck.consumedCount : undefined,
          includedLimit:
            'includedLimit' in slotCheck ? slotCheck.includedLimit : undefined,
          reason,
        }),
      );
      return {
        skipped: true,
        reason,
        orderId: order.id,
      };
    }

    const created = await this.verificationsRepo.createForOrderIfAbsent({
      ...snapshot,
      orgId: order.orgId,
      orderId: order.id,
      status: 'pending',
      ...(options.initialSendMetadata
        ? { metadata: options.initialSendMetadata }
        : {}),
    });
    return {
      order,
      verification: created.verification,
      existing: !created.created,
    };
  }

  /**
   * Holds an order that looks like a duplicate of an earlier one of the same
   * store. Nothing is sent and no usage or credit is taken; the merchant
   * sends it or cancels it from Needs action.
   */
  private async createHeldVerification(
    order: PreparedVerification['order'],
    integration: IntegrationRecord,
    duplicateOfOrderId: string,
    snapshot: RiskSnapshot,
    initialSendMetadata?: Record<string, unknown>,
  ): Promise<PreparedVerification> {
    const created = await this.verificationsRepo.createForOrderIfAbsent({
      ...snapshot,
      orgId: order.orgId,
      orderId: order.id,
      status: 'on_hold',
      duplicateOfOrderId,
      metadata: {
        ...initialSendMetadata,
        reason: 'possible_duplicate',
        held_at: new Date().toISOString(),
      },
    });
    this.logger.log(
      buildBackendLog(VerificationHubService.name, {
        action: 'verification-duplicate-hold',
        outcome: 'skipped',
        orgId: integration.orgId,
        integrationId: integration.id,
        orderId: order.id,
        verificationId: created.verification.id,
        duplicateOfOrderId,
        reason: 'possible_duplicate',
      }),
    );
    return {
      order,
      verification: created.verification,
      existing: !created.created,
      held: created.created,
    };
  }

  /**
   * Keeps an order that arrived without sending capacity. Nothing is sent and
   * no usage or credit is taken; capacity recovery sends it once the merchant
   * recharges, upgrades or the allowance resets.
   */
  private async createBlockedVerification(
    order: PreparedVerification['order'],
    integration: IntegrationRecord,
    reason: string,
    snapshot: RiskSnapshot,
    initialSendMetadata?: Record<string, unknown>,
  ): Promise<PreparedVerification> {
    const created = await this.verificationsRepo.createForOrderIfAbsent({
      ...snapshot,
      orgId: order.orgId,
      orderId: order.id,
      status: 'blocked',
      metadata: {
        ...initialSendMetadata,
        reason,
        kind: 'initial',
        blocked_at: new Date().toISOString(),
      },
    });
    this.logger.warn(
      buildBackendLog(VerificationHubService.name, {
        action: 'verification-capacity-block',
        outcome: 'skipped',
        orgId: integration.orgId,
        integrationId: integration.id,
        orderId: order.id,
        verificationId: created.verification.id,
        reason,
      }),
    );
    return {
      order,
      verification: created.verification,
      existing: !created.created,
      blocked: created.created,
    };
  }

  /**
   * Sends a verification that capacity recovery has just reopened, through
   * the same path as a new order: the send delay and quiet hours apply, and
   * the dispatch ledger keeps it to one message.
   */
  async resumeInitialSend(
    verificationId: string,
    order: { id: string; orgId: string },
    integration: IntegrationRecord,
  ): Promise<void> {
    await this.dispatchInitialSend({ id: verificationId }, order, integration);
  }

  /**
   * Routes to the delayed or immediate send path based on integration config.
   */
  private async dispatchInitialSend(
    verification: { id: string },
    order: { id: string; orgId: string },
    integration: IntegrationRecord,
  ): Promise<void> {
    const sendDelayMinutes = Math.max(0, integration.sendDelayMinutes ?? 0);
    const quietConfig = {
      enabled: integration.quietHoursEnabled,
      start: integration.quietHoursStart,
      end: integration.quietHoursEnd,
      timezone: integration.timezone,
    };
    const desiredDueAt = new Date(Date.now() + sendDelayMinutes * 60_000);
    const adjustedDueAt = adjustForQuietHours(desiredDueAt, quietConfig);

    if (
      sendDelayMinutes > 0 ||
      adjustedDueAt.getTime() > desiredDueAt.getTime()
    ) {
      await this.automationProducer.enqueueInitialSend({
        verificationId: verification.id,
        orgId: order.orgId,
        dueAt: adjustedDueAt,
      });
      // Lets the dashboard show a night order as "scheduled for 9:00" instead
      // of an unexplained pending row. The status itself stays `pending`.
      await this.verificationsRepo.updateByIdForOrg(
        verification.id,
        order.orgId,
        { nextRetryAt: adjustedDueAt.toISOString() },
      );

      this.logger.log(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-initial-send-schedule',
          outcome: 'success',
          orgId: order.orgId,
          verificationId: verification.id,
          dueAt: adjustedDueAt.toISOString(),
        }),
      );
      return;
    }

    const sendOutcome = await this.verificationSendService.sendInitial(
      verification.id,
    );

    if (sendOutcome.status === 'sent') {
      await this.scheduleFollowUpAndEscalation({
        verificationId: verification.id,
        orgId: order.orgId,
        integration,
        baselineSentAt: sendOutcome.sentAt
          ? new Date(sendOutcome.sentAt)
          : new Date(),
      });
      return;
    }

    if (sendOutcome.status === 'sent_untracked') {
      // The message reached the customer, but nothing in the database records
      // it -- so there is no row to schedule follow-up or escalation against,
      // and no failure to project either. The send path has already logged the
      // orphan with everything needed to investigate it.
      return;
    }

    await this.applyInitialSendFailure(
      verification.id,
      order.orgId,
      sendOutcome,
    );
  }

  /**
   * Projects a non-delivering initial send outcome onto the verification.
   *
   * Shared by the immediate send path, the synthetic test path and the
   * automation processor so the outcome-to-status mapping exists once. Outcomes
   * that are neither a plan-limit rejection nor a recognised send failure leave
   * the verification untouched for a later retry.
   */
  async applyInitialSendFailure(
    verificationId: string,
    orgId: string,
    outcome: { status: string; reason?: string },
    options: { blockOnCapacity?: boolean } = {},
  ): Promise<void> {
    if (outcome.status === 'recovery_pending') return;
    if (
      outcome.status === 'failed' &&
      outcome.reason === NO_WHATSAPP_SEND_REASON
    ) {
      // The send path has already written `no_whatsapp`.
      await this.markNoWhatsApp(verificationId, 'send_rejection');
      return;
    }
    let reason: string | undefined;
    if (outcome.status === 'plan_limit_reached') {
      // Always the canonical constant: the retry taxonomy
      // (reopenRetryableInitialFailure, the dashboard lifecycle projection)
      // matches this reason by exact string, so a decorated variant such as
      // `plan_limit:1000/1000` would silently make the order unretryable.
      reason = 'plan_limit_reached';
    } else if (
      outcome.status === 'skipped' &&
      isSendFailureReason(outcome.reason)
    ) {
      reason = outcome.reason;
    }
    if (!reason) {
      // `outcome_unknown` and transient skips (`dispatch_in_progress`) land
      // here. Leaving the verification untouched is correct — the send path
      // owns those projections — but returning silently made a stranded row
      // look like a clean success in the logs, which is how these went
      // unnoticed at `pending`.
      this.logger.warn(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-initial-send-unhandled',
          outcome: 'skipped',
          orgId,
          verificationId,
          status: outcome.status,
          reason: outcome.reason ?? 'unspecified',
        }),
      );
      return;
    }

    if ((options.blockOnCapacity ?? true) && isCapacityBlockReason(reason)) {
      // Out of capacity at send time: nothing was sent or charged, so the
      // order waits at `blocked` for recovery instead of reading as failed.
      await this.verificationsRepo.updateByIdForOrg(verificationId, orgId, {
        status: 'blocked',
        metadata: {
          reason,
          kind: 'initial',
          blocked_at: new Date().toISOString(),
        },
      });
      await this.usageAlerts?.evaluateOrg(orgId);
      return;
    }

    await this.verificationsRepo.updateByIdForOrg(verificationId, orgId, {
      status: 'failed',
      metadata: { reason, kind: 'initial' },
    });
  }

  private async synchronizeExternalOrder(
    order: NonNullable<Awaited<ReturnType<OrdersRepository['findById']>>>,
    status: 'confirmed' | 'canceled',
    verificationId: string,
    orgId: string,
    options: { skipIfSynced?: boolean },
  ): Promise<void> {
    if (!order.integrationId) {
      this.logger.warn(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-outcome-dispatch',
          outcome: 'skipped',
          orgId,
          verificationId,
          reason: 'missing_linked_integration',
        }),
      );
      return;
    }
    try {
      await this.commerceOutcomes.dispatch({
        orgId,
        integrationId: order.integrationId,
        externalOrderId: order.externalOrderId,
        action:
          status === 'confirmed'
            ? 'customer_confirmation'
            : 'customer_cancellation',
        correlationId: verificationId,
        // The customer has answered; a source that tracks synchronization
        // keeps trying to tell the store without anyone asking again.
        retryInBackground: true,
        ...(options.skipIfSynced ? { skipIfSynced: true } : {}),
      });
    } catch (error) {
      this.logger.error(
        buildBackendLog(VerificationHubService.name, {
          action: 'verification-outcome-dispatch',
          outcome: 'failure',
          orgId,
          verificationId,
          ...normalizeError(error),
        }),
      );
    }
  }

  private toOrderInsertPayload(
    orderData: NormalizedOrder,
  ): typeof orders.$inferInsert {
    return {
      orgId: orderData.orgId,
      integrationId: orderData.integrationId,
      externalOrderId: orderData.externalOrderId,
      orderNumber: orderData.orderNumber,
      customerPhone: orderData.customerPhone,
      customerName: orderData.customerName,
      totalPrice: orderData.totalPrice,
      currency: orderData.currency,
      paymentMethod: orderData.paymentMethod,
      rawPayload: orderData.rawPayload,
      lineItems: orderData.lineItems?.length ? orderData.lineItems : null,
      shippingRegion: orderData.shippingRegion || null,
      shippingAddress: orderData.shippingAddress || null,
      customerLanguage: orderData.customerLanguage || null,
      isTest: isSyntheticTestOrderId(orderData.externalOrderId),
    };
  }
}
