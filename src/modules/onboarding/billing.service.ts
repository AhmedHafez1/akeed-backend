import { getBillingManagement } from '../../shared/billing/entitlement';
import { planFeatures } from '../../shared/billing/plan-features.policy';
import {
  BadRequestException,
  ForbiddenException,
  BadGatewayException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ShopifyHostedBillingService } from '../../infrastructure/spokes/shopify/services/shopify-hosted-billing.service';
import { CapacityRecoveryProducer } from '../capacity-recovery/capacity-recovery.producer';
import { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import { BillingFreePlanClaimsRepository } from '../../infrastructure/database/repositories/billing-free-plan-claims.repository';
import { IntegrationMonthlyUsageRepository } from '../../infrastructure/database/repositories/integration-monthly-usage.repository';
import { integrations } from '../../infrastructure/database/schema';
import { AdminStoreLifecyclesRepository } from '../../infrastructure/database/repositories/admin-store-lifecycles.repository';
import {
  ONBOARDING_LANGUAGES,
  type OnboardingBillingPlanId,
  type OnboardingBillingPlanDto,
  type OnboardingBillingResponseDto,
  type OnboardingBillingPlansResponseDto,
} from './dto/onboarding.dto';
import {
  SUBSCRIPTION_BILLING_PORT,
  type SubscriptionBillingPort,
  type CreateSubscriptionInput,
  type CreatedSubscription,
} from '../../shared/ports/subscription-billing.port';
import {
  type BillingPlanConfig,
  buildBillingReturnUrl,
  buildPostBillingRedirectUrl,
} from './onboarding.service.helpers';
import { BillingConfigService } from './billing-config.service';
import {
  PAID_THROUGH_BILLING_STATUS,
  isBillingStatusActive,
  isPaidThroughActive,
} from '../../shared/utils/billing.util';
import { paidThroughTrialDays } from '../../shared/billing/paid-through.policy';
import { renewableSubscriptionPlanId } from '../../shared/billing/usage-alert.policy';
import { isCancelledSubscriptionReplacement } from '../../shared/billing/subscription-renewal.policy';
import {
  isCountryPricedPlan,
  isOneTimeBillingPlan,
  isOwnNumberUnlimited,
  resolvePeriodicPlanAllowances,
} from '../../shared/billing/billing-plan';
import {
  resolveAllowanceCountry,
  resolveOverageRateMicros,
} from '../../shared/billing/basic-allowance-countries';
import {
  getBillingPeriodStart,
  getBillingPeriodEnd,
  getOneTimePeriodStart,
} from '../../shared/billing/billing-period';
import { hashClaimPhone } from '../../shared/billing/free-plan-claim-phone';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';

type IntegrationRecord = typeof integrations.$inferSelect;

export interface BillingCallbackParams {
  shop: string;
  chargeId: string;
  host?: string;
}

export type StarterActivationResult =
  | 'activated'
  | 'already_active'
  | 'resumed'
  | 'resumed_paid_through'
  | 'already_claimed'
  | 'not_applicable';

type FreePlanClaimResult = 'activated' | 'already_claimed' | 'phone_required';

interface BillingChargeResolution {
  status: string;
  subscriptionId: string;
  trialDays?: number;
}

const MS_PER_DAY = 86_400_000;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly freePlanClaimsRepo: BillingFreePlanClaimsRepository,
    private readonly monthlyUsageRepo: IntegrationMonthlyUsageRepository,
    @Inject(SUBSCRIPTION_BILLING_PORT)
    private readonly subscriptionBilling: SubscriptionBillingPort,
    private readonly billingConfig: BillingConfigService,
    @Optional()
    private readonly adminLifecycles?: AdminStoreLifecyclesRepository,
    @Optional()
    private readonly capacityRecovery?: CapacityRecoveryProducer,
    @Optional()
    private readonly hostedBilling?: ShopifyHostedBillingService,
  ) {}

  checkoutMode(integration: IntegrationRecord) {
    if (integration.platformType !== 'shopify') return undefined;
    const mode = this.hostedBilling?.mode ?? 'legacy';
    return mode === 'legacy' && integration.shopifyHostedBilling
      ? 'paused'
      : mode;
  }

  async refreshHostedBilling(integration: IntegrationRecord) {
    return this.hostedBilling?.refreshForApp(integration) ?? integration;
  }

  async getBillingPlans(
    integration: IntegrationRecord,
  ): Promise<OnboardingBillingPlansResponseDto> {
    const billingManagement = getBillingManagement(integration);
    if (billingManagement.mode === 'manual')
      return {
        plans: [],
        isFreePlanClaimed: false,
        currentPlanId: null,
        paidThroughAt: null,
        billingManagement,
      };
    const plans = this.billingConfig.resolveAllPlans();

    // A store with free messages left can still pick Starter: that resumes
    // its first grant instead of claiming a second one.
    const isFreePlanClaimed =
      (await this.freePlanClaimsRepo.hasClaim({
        platformType: integration.platformType,
        shopDomain: integration.platformStoreUrl,
        phoneHash: this.claimPhoneHash(integration),
      })) && !(await this.findResumableFreePlan(integration));

    return {
      billingManagement,
      billingCheckoutMode: this.checkoutMode(integration),
      periodEnd:
        integration.billingActivatedAt &&
        integration.billingPlanId &&
        !isOneTimeBillingPlan(integration.billingPlanId)
          ? getBillingPeriodEnd(
              getBillingPeriodStart(integration.billingActivatedAt),
            )
          : null,
      plans: plans.map<OnboardingBillingPlanDto>((plan) => {
        const allowance = this.storeAllowance(integration, plan);
        const extraMessageRate =
          integration.platformType === 'shopify'
            ? resolveOverageRateMicros(
                plan.id,
                resolveAllowanceCountry(integration),
              )
            : null;
        return {
          id: plan.id,
          name: plan.name,
          amount: plan.amount,
          currencyCode: plan.currencyCode,
          includedVerifications: allowance.includedLimit,
          ownNumberIncludedVerifications: allowance.ownNumberIncludedLimit,
          ...(isCountryPricedPlan(plan.id)
            ? { allowanceVariesByCountry: true }
            : {}),
          features: planFeatures(plan.id),
          ownNumberUnlimited: isOwnNumberUnlimited(plan.id),
          ...(extraMessageRate === null
            ? {}
            : { extraMessageRateMicros: extraMessageRate }),
        };
      }),
      isFreePlanClaimed,
      currentPlanId: isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
      )
        ? integration.billingPlanId
        : null,
      paidThroughAt: this.livePaidThroughAt(integration),
    };
  }

  /**
   * The allowance this store gets, or keeps, on `plan`. The plan it holds now
   * is read with its own activation date, so a grandfathered allowance shows
   * as it is; any other plan would be a new activation.
   */
  private storeAllowance(
    integration: IntegrationRecord,
    plan: Pick<BillingPlanConfig, 'id'>,
    activatedAt?: string | null,
  ) {
    return resolvePeriodicPlanAllowances(plan.id, 'shopify', {
      allowanceCountryCode: resolveAllowanceCountry(integration),
      billingActivatedAt:
        activatedAt !== undefined
          ? activatedAt
          : integration.billingPlanId === plan.id
            ? integration.billingActivatedAt
            : null,
    });
  }

  /** Stamps the store's allowance country once, the first time it is known. */
  private allowanceCountryStamp(integration: IntegrationRecord) {
    return integration.allowanceCountryCode
      ? undefined
      : (resolveAllowanceCountry(integration) ?? undefined);
  }

  async initiateBilling(
    integration: IntegrationRecord,
    planId: OnboardingBillingPlanId,
    host?: string,
    options: { renew?: boolean } = {},
  ): Promise<OnboardingBillingResponseDto> {
    if (!getBillingManagement(integration).canManageBilling) {
      throw new ForbiddenException(
        'Subscription billing is unavailable for this source',
      );
    }
    const billingPlan = this.billingConfig.resolvePlan(planId);
    const mode = this.checkoutMode(integration);
    if (mode === 'hosted' && this.isInPaidThrough(integration)) {
      throw new BadRequestException({
        code: 'SHOPIFY_PAID_THROUGH_ACTIVE',
        message: 'Your existing paid period must end before you select a plan.',
      });
    }
    if (mode === 'hosted' && options.renew) {
      throw new BadRequestException({
        code: 'SHOPIFY_EARLY_RENEWAL_UNAVAILABLE',
        message:
          'Your allowance resets at the start of the next billing cycle.',
      });
    }
    const needsShopifyCheckout =
      billingPlan.amount > 0 ||
      (integration.billingPlanId !== 'starter' &&
        Boolean(integration.billingPlanId) &&
        isBillingStatusActive(
          integration.billingStatus,
          integration.paidThroughAt,
        ) &&
        !this.isInPaidThrough(integration));
    if (mode === 'paused' && needsShopifyCheckout) {
      throw new ServiceUnavailableException({
        code: 'SHOPIFY_CHECKOUT_UNAVAILABLE',
        message: 'Shopify checkout is temporarily unavailable.',
      });
    }
    if (mode === 'hosted' && needsShopifyCheckout && this.hostedBilling) {
      const confirmationUrl =
        await this.hostedBilling.startCheckout(integration);
      return { confirmationUrl };
    }
    await this.adminLifecycles?.markMilestone(
      integration.id,
      'planSelectedAt',
      undefined,
      { plan_selected: 'captured_exact' },
    );

    // Same-plan guard: skip if already active on the requested plan, unless
    // the merchant asked to buy their recurring paid plan again (a renewal).
    // A store in a resumed paid-through period has no subscription yet:
    // choosing its plan subscribes to keep it after that period, so it is
    // never short-circuited here.
    const isSamePlan =
      planId === integration.billingPlanId &&
      isBillingStatusActive(integration.billingStatus) &&
      !this.isInPaidThrough(integration);
    const isRenewal =
      options.renew === true &&
      renewableSubscriptionPlanId({
        planId: integration.billingPlanId,
        billingStatus: integration.billingStatus,
      }) === planId;
    if (isSamePlan && !isRenewal) {
      return {
        confirmationUrl: this.createPostBillingRedirectUrl({
          shop: integration.platformStoreUrl,
          host,
        }),
      };
    }

    if (billingPlan.amount === 0) {
      return await this.initiateFreePlan(integration, billingPlan, host);
    }

    if (!this.billingConfig.isBillingRequired()) {
      // Important: Only use this bypass in development
      return await this.initiateWithoutPaying(integration, billingPlan, host);
    }

    return await this.initiatePaidPlan(integration, billingPlan, host, {
      replaceImmediately: isRenewal,
    });
  }

  private async initiatePaidPlan(
    integration: IntegrationRecord,
    billingPlan: BillingPlanConfig,
    host: string | undefined,
    options: { replaceImmediately: boolean },
  ) {
    // Create the new subscription on Shopify BEFORE modifying local state.
    // The old subscription stays active until the merchant confirms the new one.
    const checkout = await this.createPaidPlanCheckout(
      integration,
      billingPlan,
      host,
      options.replaceImmediately,
    );

    // Keep the current plan and status so verification processing continues.
    const initiatedAt = new Date().toISOString();
    await this.integrationsRepo.beginShopifyBillingCheckout({
      integrationId: integration.id,
      orgId: integration.orgId,
      planId: billingPlan.id,
      initiatedAt,
      observedStatusAt: integration.billingStatusUpdatedAt,
      renewal:
        options.replaceImmediately &&
        integration.shopifySubscriptionId &&
        checkout.subscriptionId
          ? {
              previousSubscriptionId: integration.shopifySubscriptionId,
              replacementSubscriptionId: checkout.subscriptionId,
              planId: billingPlan.id,
              initiatedAt,
            }
          : null,
    });

    return { confirmationUrl: checkout.confirmationUrl };
  }

  private async initiateWithoutPaying(
    integration: IntegrationRecord,
    billingPlan: BillingPlanConfig,
    host: string | undefined,
  ) {
    await this.cancelExistingSubscriptionIfAny(integration);
    await this.persistBillingState({
      integrationId: integration.id,
      planId: billingPlan.id,
      status: 'not_required',
      markInitiatedAt: true,
      markActivatedAt: true,
      clearCanceledAt: true,
      shopifySubscriptionId: null,
      allowanceCountryCode: this.allowanceCountryStamp(integration),
    });

    await this.resetUsageForPlanChange(
      integration.id,
      this.storeAllowance(integration, billingPlan, null).includedLimit,
    );

    this.logger.log(
      buildBackendLog(BillingService.name, {
        action: 'billing-initiate-without-paying',
        outcome: 'success',
        orgId: integration.orgId,
        shopDomain: integration.platformStoreUrl,
        integrationId: integration.id,
        billingPlanId: billingPlan.id,
        billingStatus: 'not_required',
      }),
    );

    return {
      confirmationUrl: await this.completeOnboardingAndBuildRedirect({
        integrationId: integration.id,
        shop: integration.platformStoreUrl,
        host,
      }),
    };
  }

  /**
   * Onboarding v2 grants Starter without a plan picker. A store that already
   * has an active plan keeps it. A reinstalled store, whose one free claim is
   * used, gets its Starter plan back while free messages remain; otherwise it
   * is left planless instead of failing setup. Setup then offers a plan;
   * saving configuration alone does not make confirmations live.
   */
  async activateStarterSilently(
    integration: IntegrationRecord,
  ): Promise<StarterActivationResult> {
    if (!getBillingManagement(integration).canManageBilling) {
      return 'not_applicable';
    }
    if (
      integration.billingPlanId &&
      isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
      )
    ) {
      return 'already_active';
    }
    // Before Starter: a store that had never claimed Starter would otherwise
    // get it, with a usage reset, in place of the plan it paid for.
    if (await this.resumePaidPlanIfPaidThrough(integration)) {
      return 'resumed_paid_through';
    }
    const starterPlan = this.billingConfig
      .resolveAllPlans()
      .find((plan) => plan.amount === 0);
    if (!starterPlan) return 'not_applicable';

    const claim = await this.claimAndActivateFreePlan(integration, starterPlan);
    if (claim === 'activated') return 'activated';
    return (await this.resumeFreePlanIfAllowanceLeft(integration))
      ? 'resumed'
      : 'already_claimed';
  }

  private async initiateFreePlan(
    integration: IntegrationRecord,
    billingPlan: BillingPlanConfig,
    host: string | undefined,
  ) {
    const claim = await this.claimAndActivateFreePlan(integration, billingPlan);

    if (
      claim !== 'activated' &&
      !(await this.resumeFreePlanIfAllowanceLeft(integration))
    ) {
      if (claim === 'phone_required') {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message:
            'Add your WhatsApp number in Settings before activating the Starter plan.',
          code: 'BILLING_FREE_PLAN_PHONE_REQUIRED',
        });
      }
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message:
          'The Starter plan has already been used. Please choose a paid plan.',
        code: 'BILLING_FREE_PLAN_ALREADY_CLAIMED',
      });
    }

    return {
      confirmationUrl: await this.completeOnboardingAndBuildRedirect({
        integrationId: integration.id,
        shop: integration.platformStoreUrl,
        host,
      }),
    };
  }

  private async claimAndActivateFreePlan(
    integration: IntegrationRecord,
    billingPlan: BillingPlanConfig,
  ): Promise<FreePlanClaimResult> {
    // The number is part of the claim: without one, a merchant could take
    // the free plan again on every new store.
    const phoneHash = this.claimPhoneHash(integration);
    if (!phoneHash) return 'phone_required';

    const claimCreated = await this.freePlanClaimsRepo.createIfNew({
      orgId: integration.orgId,
      platformType: integration.platformType,
      shopDomain: integration.platformStoreUrl,
      phoneHash,
    });

    if (!claimCreated) return 'already_claimed';

    try {
      await this.cancelExistingSubscriptionIfAny(integration);

      await this.persistBillingState({
        integrationId: integration.id,
        planId: billingPlan.id,
        status: 'active',
        markInitiatedAt: true,
        markActivatedAt: true,
        clearCanceledAt: true,
        shopifySubscriptionId: null,
        allowanceCountryCode: this.allowanceCountryStamp(integration),
      });

      await this.resetUsageForPlanChange(
        integration.id,
        this.storeAllowance(integration, billingPlan, null).includedLimit,
      );
    } catch (error) {
      await this.safeRollbackFreePlanClaim({
        platformType: integration.platformType,
        shopDomain: integration.platformStoreUrl,
      });
      throw error;
    }

    this.logger.log(
      buildBackendLog(BillingService.name, {
        action: 'billing-initiate-free-plan',
        outcome: 'success',
        orgId: integration.orgId,
        shopDomain: integration.platformStoreUrl,
        integrationId: integration.id,
        billingPlanId: billingPlan.id,
        billingStatus: 'active',
      }),
    );

    return 'activated';
  }

  private claimPhoneHash(integration: IntegrationRecord): string | null {
    const phone = integration.merchantWhatsappPhone?.trim();
    if (!phone) return null;
    return hashClaimPhone(phone, this.billingConfig.getFreePlanClaimPhoneKey());
  }

  /**
   * The free plan a store may take up again: it held the one-time plan, the
   * plan stopped (uninstall cancels it) and part of the allowance is unused.
   */
  private async findResumableFreePlan(
    integration: IntegrationRecord,
  ): Promise<BillingPlanConfig | null> {
    if (
      !getBillingManagement(integration).canManageBilling ||
      !integration.billingActivatedAt ||
      isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
      )
    ) {
      return null;
    }
    const freePlan = this.billingConfig
      .resolveAllPlans()
      .find(
        (plan) =>
          plan.amount === 0 &&
          plan.id === integration.billingPlanId &&
          isOneTimeBillingPlan(plan.id),
      );
    if (!freePlan) return null;

    const usage = await this.monthlyUsageRepo.getIntegrationUsageForPeriod({
      integrationId: integration.id,
      periodStart: getOneTimePeriodStart(integration.billingActivatedAt),
    });
    return usage.consumedCount <
      this.storeAllowance(integration, freePlan).includedLimit
      ? freePlan
      : null;
  }

  /**
   * Reactivates the free plan as it was. The activation date and the usage
   * counters are left alone: together they key the one-time allowance, so the
   * store gets back what it had left, never a second grant.
   */
  private async resumeFreePlanIfAllowanceLeft(
    integration: IntegrationRecord,
  ): Promise<boolean> {
    const freePlan = await this.findResumableFreePlan(integration);
    if (!freePlan) return false;

    await this.persistBillingState({
      integrationId: integration.id,
      status: 'active',
      clearCanceledAt: true,
      shopifySubscriptionId: null,
    });

    this.logger.log(
      buildBackendLog(BillingService.name, {
        action: 'billing-resume-free-plan',
        outcome: 'success',
        orgId: integration.orgId,
        shopDomain: integration.platformStoreUrl,
        integrationId: integration.id,
        billingPlanId: freePlan.id,
        billingStatus: 'active',
      }),
    );

    return true;
  }

  /**
   * The paid plan a reinstalled store may take up again: it uninstalled with
   * days left in a period it had paid for (`paidThroughAt`, set once at
   * uninstall) and that time has not passed.
   */
  private findResumablePaidPlan(
    integration: IntegrationRecord,
    now = new Date(),
  ): BillingPlanConfig | null {
    if (
      !getBillingManagement(integration).canManageBilling ||
      !integration.billingPlanId ||
      !integration.billingActivatedAt ||
      !integration.paidThroughAt ||
      new Date(integration.paidThroughAt).getTime() <= now.getTime() ||
      isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
        now,
      )
    ) {
      return null;
    }
    const plan = this.billingConfig
      .resolveAllPlans()
      .find(
        (candidate) =>
          candidate.id === integration.billingPlanId && candidate.amount > 0,
      );
    return plan ?? null;
  }

  /**
   * Gives a reinstalled store back the paid plan it had, without a Shopify
   * subscription, until `paidThroughAt`. The plan, the activation date and
   * the usage counters are left alone: together they key the period, so the
   * store gets back exactly what it had left, never a fresh allowance. The
   * date itself is never moved here.
   */
  private async resumePaidPlanIfPaidThrough(
    integration: IntegrationRecord,
  ): Promise<boolean> {
    const plan = this.findResumablePaidPlan(integration);
    if (!plan) return false;

    await this.persistBillingState({
      integrationId: integration.id,
      pendingBillingPlanId: null,
      status: PAID_THROUGH_BILLING_STATUS,
      clearCanceledAt: true,
      shopifySubscriptionId: null,
    });
    // The plan is usable again: orders that waited for capacity can go.
    await this.capacityRecovery?.request(integration.orgId, 'plan_activated');

    this.logger.log(
      buildBackendLog(BillingService.name, {
        action: 'billing-resume-paid-through',
        outcome: 'success',
        orgId: integration.orgId,
        shopDomain: integration.platformStoreUrl,
        integrationId: integration.id,
        billingPlanId: plan.id,
        billingStatus: PAID_THROUGH_BILLING_STATUS,
        paidThroughAt: integration.paidThroughAt,
      }),
    );
    return true;
  }

  private isInPaidThrough(
    integration: IntegrationRecord,
    now = new Date(),
  ): boolean {
    return isPaidThroughActive(
      integration.billingStatus,
      integration.paidThroughAt,
      now,
    );
  }

  private livePaidThroughAt(integration: IntegrationRecord): string | null {
    return this.isInPaidThrough(integration) ? integration.paidThroughAt : null;
  }

  async handleBillingCallback(
    callbackParams: BillingCallbackParams,
  ): Promise<string> {
    const resolvedIntegration = await this.resolveIntegrationByShop(
      callbackParams.shop,
    );
    const integration = await this.refreshHostedBilling(resolvedIntegration);
    if (integration.shopifyHostedBilling) {
      return this.createPostBillingRedirectUrl({
        shop: callbackParams.shop,
        host: callbackParams.host,
      });
    }
    const billingResolution = await this.resolveBillingStatusFromCharge({
      integration,
      shop: callbackParams.shop,
      chargeId: callbackParams.chargeId,
    });

    // A reopened return URL names the live subscription. Activating it again
    // would cancel it and move the store's billing period.
    if (
      billingResolution.status === 'active' &&
      billingResolution.subscriptionId === integration.shopifySubscriptionId
    ) {
      await this.persistBillingState({
        legacyCheckout: this.protectLegacyCheckout(integration),
        integrationId: integration.id,
        pendingBillingPlanId: null,
        status: billingResolution.status,
        clearCanceledAt: true,
      });
      return this.createPostBillingRedirectUrl({
        shop: callbackParams.shop,
        host: callbackParams.host,
      });
    }

    if (billingResolution.status === 'active') {
      if (
        this.protectLegacyCheckout(integration) &&
        !integration.pendingBillingPlanId
      ) {
        return this.createPostBillingRedirectUrl({
          shop: callbackParams.shop,
          host: callbackParams.host,
        });
      }
      return this.activateNewSubscription(
        integration,
        billingResolution,
        callbackParams,
      );
    }

    // Merchant declined or subscription was not approved.
    // Clear the pending plan. If the merchant already has an active plan,
    // keep it intact so verification processing continues.
    const hasActivePlan = isBillingStatusActive(
      integration.billingStatus,
      integration.paidThroughAt,
    );
    const isCanceledStatus = this.isCanceledBillingStatus(
      billingResolution.status,
    );
    await this.persistBillingState({
      legacyCheckout: this.protectLegacyCheckout(integration),
      integrationId: integration.id,
      pendingBillingPlanId: null,
      // Only write the declined/canceled status if there is no active plan
      // (e.g. first onboarding). Otherwise preserve the current active status.
      ...(hasActivePlan
        ? {}
        : {
            status: billingResolution.status,
            markCanceledAt: isCanceledStatus,
            clearCanceledAt: !isCanceledStatus,
          }),
    });

    return this.createPostBillingRedirectUrl({
      shop: callbackParams.shop,
      host: callbackParams.host,
    });
  }

  private async activateNewSubscription(
    integration: IntegrationRecord,
    billingResolution: BillingChargeResolution,
    callbackParams: BillingCallbackParams,
  ): Promise<string> {
    // Cancel the previous subscription only after the new one is confirmed.
    // A store in a paid-through period has none (its id is null): no-op.
    const legacyCheckout = this.protectLegacyCheckout(integration);
    if (!legacyCheckout) {
      await this.cancelExistingSubscriptionIfAny(integration);
    }

    // Promote the pending plan to the active plan.
    const activatedPlanId =
      integration.pendingBillingPlanId ?? integration.billingPlanId;
    const activatedPlan = activatedPlanId
      ? this.billingConfig.resolvePlan(activatedPlanId)
      : null;

    const now = new Date();
    const paidThrough = this.isInPaidThrough(integration, now);
    const keepsPaidPeriod =
      paidThrough && activatedPlanId === integration.billingPlanId;
    // Subscribing during a paid-through period: Shopify's first charge comes
    // after the trial days. The same plan keeps its period and counters (the
    // old anchor ends with the paid days); another plan is anchored at that
    // first charge, so later periods line up with Shopify's.
    // A subscription approved with trial days after its paid-through period
    // ended is anchored the same way: its first charge, not its approval.
    const trialDays = paidThrough
      ? (billingResolution.trialDays ??
        paidThroughTrialDays(integration.paidThroughAt, now))
      : (billingResolution.trialDays ?? 0);
    const trialAnchor =
      !keepsPaidPeriod && trialDays > 0
        ? new Date(now.getTime() + trialDays * MS_PER_DAY).toISOString()
        : null;

    const saved = await this.persistBillingState({
      legacyCheckout,
      integrationId: integration.id,
      planId: activatedPlanId ?? undefined,
      pendingBillingPlanId: null,
      status: billingResolution.status,
      shopifySubscriptionId: billingResolution.subscriptionId,
      markActivatedAt: !paidThrough,
      activatedAt: trialAnchor ?? undefined,
      clearCanceledAt: true,
      // The live subscription governs from now on.
      clearPaidThroughAt: Boolean(integration.paidThroughAt),
      allowanceCountryCode: this.allowanceCountryStamp(integration),
    });
    if (!saved) {
      return this.createPostBillingRedirectUrl({
        shop: callbackParams.shop,
        host: callbackParams.host,
      });
    }

    if (activatedPlan && activatedPlan.amount > 0) {
      await this.adminLifecycles?.markMilestone(
        integration.id,
        'paidSubscriptionActivatedAt',
        undefined,
        { paid_subscription_activated: 'captured_exact' },
      );
      const isRenewal =
        keepsPaidPeriod ||
        renewableSubscriptionPlanId({
          planId: integration.billingPlanId,
          billingStatus: integration.billingStatus,
        }) === activatedPlan.id ||
        isCancelledSubscriptionReplacement({
          previousSubscriptionId: integration.shopifySubscriptionId,
          replacementSubscriptionId: billingResolution.subscriptionId,
          planId: activatedPlan.id,
          previousPlanId: integration.billingPlanId,
          status: integration.billingStatus,
          initiatedAt: integration.billingInitiatedAt,
          canceledAt: integration.billingCanceledAt,
          metadata: integration.metadata,
          now,
        });
      await this.adminLifecycles?.recordEvent(
        integration.id,
        isRenewal ? 'plan_renewed' : 'plan_upgraded',
        { planId: activatedPlan.id },
      );
    }

    if (keepsPaidPeriod) {
      // Same plan: the store keeps what it had left until the paid days end;
      // the normal next period starts after that. No fresh allowance.
      this.logger.log(
        buildBackendLog(BillingService.name, {
          action: 'billing-subscribe-during-paid-through',
          outcome: 'success',
          orgId: integration.orgId,
          shopDomain: callbackParams.shop,
          integrationId: integration.id,
          billingPlanId: activatedPlanId,
          usageKept: true,
        }),
      );
    } else {
      // Reset usage counters so the new plan starts with a clean slate.
      await this.resetUsageForPlanChange(
        integration.id,
        activatedPlan
          ? this.storeAllowance(integration, activatedPlan, null).includedLimit
          : undefined,
        trialAnchor ? getBillingPeriodStart(trialAnchor, now) : undefined,
      );
      if (trialAnchor) {
        this.logger.log(
          buildBackendLog(BillingService.name, {
            action: 'billing-subscribe-during-paid-through',
            outcome: 'success',
            orgId: integration.orgId,
            shopDomain: callbackParams.shop,
            integrationId: integration.id,
            billingPlanId: activatedPlanId,
            usageKept: false,
            billingActivatedAt: trialAnchor,
          }),
        );
      }
    }
    // A new plan is a fresh allowance: orders blocked on the old one can go.
    await this.capacityRecovery?.request(integration.orgId, 'plan_activated');

    const missingPrerequisites =
      this.getMissingBillingPrerequisites(integration);
    if (missingPrerequisites.length > 0) {
      this.logger.warn(
        buildBackendLog(BillingService.name, {
          action: 'billing-callback-onboarding-complete',
          outcome: 'skipped',
          orgId: integration.orgId,
          shopDomain: callbackParams.shop,
          integrationId: integration.id,
          missingPrerequisites,
        }),
      );
      return this.createPostBillingRedirectUrl({
        shop: callbackParams.shop,
        host: callbackParams.host,
      });
    }

    return await this.completeOnboardingAndBuildRedirect({
      integrationId: integration.id,
      shop: callbackParams.shop,
      host: callbackParams.host,
    });
  }

  async completeOnboardingAndBuildRedirect(params: {
    integrationId: string;
    shop: string;
    host?: string;
  }): Promise<string> {
    await this.markOnboardingCompleted(params.integrationId);
    return this.createPostBillingRedirectUrl({
      shop: params.shop,
      host: params.host,
    });
  }

  private async markOnboardingCompleted(integrationId: string): Promise<void> {
    await this.integrationsRepo.updateById(integrationId, {
      onboardingStatus: 'completed',
    });
    await this.adminLifecycles?.markMilestone(
      integrationId,
      'onboardingCompletedAt',
      undefined,
      { onboarding_completed: 'captured_exact' },
    );
  }

  private async resolveIntegrationByShop(
    shop: string,
  ): Promise<IntegrationRecord> {
    const integration = await this.integrationsRepo.findByPlatformDomain(
      shop,
      'shopify',
    );

    if (!integration) {
      throw new NotFoundException('Shopify integration not found');
    }

    return integration;
  }

  private async resolveBillingStatusFromCharge(params: {
    integration: IntegrationRecord;
    shop: string;
    chargeId: string;
  }): Promise<BillingChargeResolution> {
    try {
      const subscription =
        await this.subscriptionBilling.getAppSubscriptionStatus(
          params.integration,
          params.chargeId,
        );
      return {
        status: subscription.status.toLowerCase(),
        subscriptionId: subscription.id,
        trialDays: subscription.trialDays,
      };
    } catch (error) {
      this.logger.error(
        buildBackendLog(BillingService.name, {
          action: 'billing-callback-resolve-status',
          outcome: 'failure',
          orgId: params.integration.orgId,
          shopDomain: params.shop,
          integrationId: params.integration.id,
          chargeId: params.chargeId,
          ...normalizeError(error),
        }),
      );
      throw new BadGatewayException('Failed to verify Shopify billing status');
    }
  }

  private createPostBillingRedirectUrl(params: {
    shop: string;
    host?: string;
  }): string {
    return buildPostBillingRedirectUrl(this.billingConfig.getAppUrl(), params);
  }

  private buildRecurringChargePayload(params: {
    integration: IntegrationRecord;
    plan: BillingPlanConfig;
    host?: string;
    replaceImmediately: boolean;
  }): CreateSubscriptionInput {
    return {
      name: params.plan.name,
      amount: params.plan.amount,
      currencyCode: params.plan.currencyCode,
      returnUrl: buildBillingReturnUrl(
        this.billingConfig.getAppUrl(),
        params.integration.platformStoreUrl,
        params.host,
      ),
      test: params.plan.testMode,
      replaceImmediately: params.replaceImmediately,
      // During a paid-through period the merchant has paid for the days
      // left: Shopify's first charge must come after them.
      ...(this.isInPaidThrough(params.integration)
        ? {
            trialDays: paidThroughTrialDays(params.integration.paidThroughAt),
          }
        : {}),
    };
  }

  private async createPaidPlanCheckout(
    integration: IntegrationRecord,
    plan: BillingPlanConfig,
    host: string | undefined,
    replaceImmediately: boolean,
  ): Promise<CreatedSubscription> {
    const payload = this.buildRecurringChargePayload({
      integration,
      plan,
      host,
      replaceImmediately,
    });

    try {
      return await this.subscriptionBilling.createRecurringApplicationCharge(
        integration,
        payload,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        this.billingConfig.shouldSkipCustomAppBillingError() &&
        this.isCustomAppBillingNotSupportedError(message)
      ) {
        await this.persistBillingState({
          integrationId: integration.id,
          planId: plan.id,
          status: 'not_required',
          markActivatedAt: true,
          clearCanceledAt: true,
          shopifySubscriptionId: null,
        });

        this.logger.warn(
          buildBackendLog(BillingService.name, {
            action: 'billing-initiate-paid-plan',
            outcome: 'skipped',
            orgId: integration.orgId,
            shopDomain: integration.platformStoreUrl,
            integrationId: integration.id,
            billingPlanId: plan.id,
            reason: 'custom_app_billing_not_supported',
            errorMessage: message,
          }),
        );

        const confirmationUrl = await this.completeOnboardingAndBuildRedirect({
          integrationId: integration.id,
          shop: integration.platformStoreUrl,
          host,
        });
        return { confirmationUrl, subscriptionId: null };
      }

      this.logger.error(
        buildBackendLog(BillingService.name, {
          action: 'billing-initiate-paid-plan',
          outcome: 'failure',
          orgId: integration.orgId,
          shopDomain: integration.platformStoreUrl,
          integrationId: integration.id,
          billingPlanId: plan.id,
          errorMessage: message,
          ...normalizeError(error),
        }),
      );

      await this.persistBillingState({
        integrationId: integration.id,
        planId: plan.id,
        status: 'error',
      });

      throw new BadGatewayException('Failed to initiate Shopify billing');
    }
  }

  private isCustomAppBillingNotSupportedError(message: string): boolean {
    return message
      .toLowerCase()
      .includes('custom apps cannot use the billing api');
  }

  private async cancelExistingSubscriptionIfAny(
    integration: IntegrationRecord,
  ): Promise<void> {
    const existingSubscriptionId = integration.shopifySubscriptionId;
    if (
      integration.shopifyHostedBilling ||
      !existingSubscriptionId ||
      this.isCanceledBillingStatus(integration.billingStatus ?? '')
    ) {
      return;
    }

    try {
      await this.subscriptionBilling.cancelAppSubscription(
        integration,
        existingSubscriptionId,
      );
      this.logger.log(
        buildBackendLog(BillingService.name, {
          action: 'billing-cancel-existing-subscription',
          outcome: 'success',
          orgId: integration.orgId,
          shopDomain: integration.platformStoreUrl,
          integrationId: integration.id,
          subscriptionId: existingSubscriptionId,
        }),
      );
    } catch (error) {
      this.logger.warn(
        buildBackendLog(BillingService.name, {
          action: 'billing-cancel-existing-subscription',
          outcome: 'retry',
          orgId: integration.orgId,
          shopDomain: integration.platformStoreUrl,
          integrationId: integration.id,
          subscriptionId: existingSubscriptionId,
          ...normalizeError(error),
        }),
      );
    }
  }

  private isCanceledBillingStatus(status: string): boolean {
    return ['cancelled', 'canceled', 'declined', 'expired', 'frozen'].includes(
      status,
    );
  }

  /**
   * Resets monthly usage counters for the integration's new billing period.
   * Called when a plan change is activated so the merchant starts fresh.
   */
  private async resetUsageForPlanChange(
    integrationId: string,
    includedLimit?: number,
    periodStart?: string,
  ): Promise<void> {
    const newPeriodStart = periodStart ?? new Date().toISOString().slice(0, 10);
    try {
      await this.monthlyUsageRepo.resetCountersForPeriod({
        integrationId,
        periodStart: newPeriodStart,
        includedLimit,
      });
    } catch (error) {
      this.logger.warn(
        buildBackendLog(BillingService.name, {
          action: 'billing-usage-reset-for-plan-change',
          outcome: 'retry',
          integrationId,
          periodStart: newPeriodStart,
          includedLimit,
          ...normalizeError(error),
        }),
      );
    }
  }

  private async safeRollbackFreePlanClaim(params: {
    platformType: string;
    shopDomain: string;
  }): Promise<void> {
    try {
      await this.freePlanClaimsRepo.deleteByPlatformAndShop(params);
    } catch (error) {
      this.logger.warn(
        buildBackendLog(BillingService.name, {
          action: 'billing-free-plan-claim-rollback',
          outcome: 'retry',
          platformType: params.platformType,
          shopDomain: params.shopDomain,
          ...normalizeError(error),
        }),
      );
    }
  }

  getMissingBillingPrerequisites(integration: IntegrationRecord): string[] {
    const missingFields: string[] = [];

    if (!integration.storeName?.trim()) {
      missingFields.push('storeName');
    }

    if (!ONBOARDING_LANGUAGES.includes(integration.defaultLanguage)) {
      missingFields.push('defaultLanguage');
    }

    if (typeof integration.isAutoVerifyEnabled !== 'boolean') {
      missingFields.push('isAutoVerifyEnabled');
    }

    return missingFields;
  }

  private protectLegacyCheckout(integration: IntegrationRecord) {
    return this.hostedBilling && this.hostedBilling.mode !== 'legacy'
      ? integration
      : undefined;
  }

  async persistBillingState(params: {
    integrationId: string;
    legacyCheckout?: IntegrationRecord;
    planId?: OnboardingBillingPlanId;
    pendingBillingPlanId?: OnboardingBillingPlanId | null;
    status?: string;
    shopifySubscriptionId?: string | null;
    markInitiatedAt?: boolean;
    markActivatedAt?: boolean;
    markCanceledAt?: boolean;
    clearCanceledAt?: boolean;
    /** An explicit activation time; wins over `markActivatedAt`. */
    activatedAt?: string;
    clearPaidThroughAt?: boolean;
    /** Set only while the store has none; see `allowanceCountryStamp`. */
    allowanceCountryCode?: string;
  }): Promise<boolean> {
    const now = new Date().toISOString();
    const updates: Partial<typeof integrations.$inferInsert> = {};

    if (params.planId !== undefined) {
      updates.billingPlanId = params.planId;
    }

    if (params.pendingBillingPlanId !== undefined) {
      updates.pendingBillingPlanId = params.pendingBillingPlanId;
    }

    if (params.status !== undefined) {
      updates.billingStatus = params.status;
      updates.billingStatusUpdatedAt = now;
    }

    if (params.shopifySubscriptionId !== undefined) {
      updates.shopifySubscriptionId = params.shopifySubscriptionId;
    }

    if (params.markInitiatedAt) {
      updates.billingInitiatedAt = now;
    }

    if (params.markActivatedAt) {
      updates.billingActivatedAt = now;
    }

    if (params.activatedAt !== undefined) {
      updates.billingActivatedAt = params.activatedAt;
    }

    if (params.clearPaidThroughAt) {
      updates.paidThroughAt = null;
    }

    if (params.allowanceCountryCode !== undefined) {
      updates.allowanceCountryCode = params.allowanceCountryCode;
    }

    if (params.markCanceledAt) {
      updates.billingCanceledAt = now;
    }

    if (params.clearCanceledAt) {
      updates.billingCanceledAt = null;
    }

    if (Object.keys(updates).length === 0) {
      return true;
    }

    if (params.legacyCheckout) {
      return Boolean(
        await this.integrationsRepo.updateLegacyShopifyBilling(
          params.legacyCheckout,
          updates,
        ),
      );
    }
    await this.integrationsRepo.updateById(params.integrationId, updates);
    return true;
  }
}
