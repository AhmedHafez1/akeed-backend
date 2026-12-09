import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { assertOrganizationWriteAllowed } from '../auth/organization-role';
import { OnboardingStateService } from './onboarding-state.service';
import { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import { CapacityRecoveryProducer } from '../capacity-recovery/capacity-recovery.producer';
import { ShopifyOverageAuthorizationsRepository } from '../../infrastructure/database/repositories/shopify-overage-authorizations.repository';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import type { integrations } from '../../infrastructure/database/schema';
import {
  OVERAGE_CAP_MIN_MICROS,
  effectiveOverageCapMicros,
  overageCapLimits,
  validateOverageCap,
} from '../../shared/billing/overage.policy';
import {
  resolveAllowanceCountry,
  resolveOverageRateMicros,
} from '../../shared/billing/basic-allowance-countries';
import {
  getShopifyOverageConfig,
  isShopifyOverageOpenFor,
} from '../../shared/config/shopify-overage.config';
import { buildBackendLog } from '../../shared/logging/backend-log.util';

type IntegrationRecord = typeof integrations.$inferSelect;

export interface ExtraMessagesView {
  /** The rollout includes this store and its plan has a per-message rate. */
  offered: boolean;
  planId: string | null;
  rateMicros: number | null;
  capLimits: {
    minMicros: number;
    defaultMicros: number;
    maxMicros: number;
  } | null;
  enabled: boolean;
  /** The cap in force: a cap above a lower plan's maximum reads as that maximum. */
  capMicros: number | null;
  consentedRateMicros: number | null;
  /** On, but the plan's rate rose above the agreed one: paused until agreed. */
  needsConsent: boolean;
  /** Shopify shows the extra-message meter on the subscription. */
  metered: boolean;
  /** Shopify bills nothing extra during a free trial. */
  inTrial: boolean;
  trialEndsAt: string | null;
  /** Orders held for want of capacity, which send once extra messages can. */
  heldOrders: number;
  period: {
    start: string;
    end: string | null;
    /** Extra messages counted this period, and their amount. */
    count: number;
    micros: number;
    /** The plan's own messages used this period, of its allowance. */
    allowanceUsed: number;
    allowanceLimit: number;
  } | null;
  promptDismissedAt: string | null;
}

export const EXTRA_MESSAGES_ERROR_CODES = {
  readOnly: 'SHOPIFY_EXTRA_MESSAGES_READ_ONLY',
  unavailable: 'SHOPIFY_EXTRA_MESSAGES_UNAVAILABLE',
  capInvalid: 'SHOPIFY_EXTRA_MESSAGES_CAP_INVALID',
} as const;

/**
 * The merchant's extra-message settings on a Shopify App Pricing store:
 * switch on with a cap (recording the rate and cap agreed to), change the cap,
 * switch off, or set the offer aside. The store always comes from the
 * session, never from the request.
 */
@Injectable()
export class ExtraMessagesService {
  private readonly logger = new Logger(ExtraMessagesService.name);

  constructor(
    private readonly onboardingState: OnboardingStateService,
    private readonly authorizations: ShopifyOverageAuthorizationsRepository,
    private readonly entitlements: BillingEntitlementService,
    private readonly config: ConfigService,
    private readonly verifications: VerificationsRepository,
    @Optional()
    private readonly capacityRecovery?: CapacityRecoveryProducer,
  ) {}

  async read(user: AuthenticatedUser): Promise<ExtraMessagesView> {
    const store = await this.onboardingState.resolveCurrentIntegration(user);
    return this.view(store);
  }

  async update(
    user: AuthenticatedUser,
    request: { enabled: boolean; capMicros?: number },
  ): Promise<ExtraMessagesView> {
    this.assertCanWrite(user);
    const store = await this.onboardingState.resolveCurrentIntegration(user);
    const rateMicros = this.offeredRate(store);
    if (rateMicros === null)
      throw new ForbiddenException({
        code: EXTRA_MESSAGES_ERROR_CODES.unavailable,
        message: 'Extra messages are not available for this store.',
      });
    const scope = { integrationId: store.id, orgId: store.orgId };
    const at = new Date().toISOString();

    if (!request.enabled) {
      await this.authorizations.disable(scope, { userId: user.userId, at });
      return this.view(store);
    }

    const capMicros = request.capMicros;
    const rejection =
      capMicros === undefined
        ? 'missing'
        : validateOverageCap(
            store.billingPlanId,
            resolveAllowanceCountry(store),
            capMicros,
          );
    if (rejection || capMicros === undefined)
      throw new BadRequestException({
        code: EXTRA_MESSAGES_ERROR_CODES.capInvalid,
        message: 'Choose a spending limit within the allowed range.',
        reason: rejection,
      });
    await this.authorizations.enable(scope, {
      capMicros,
      rateMicros,
      userId: user.userId,
      at,
    });
    // Orders held at the limit can now send as extra messages.
    await this.capacityRecovery
      ?.request(store.orgId, 'overage_enabled')
      .catch(() =>
        this.logger.warn(
          buildBackendLog(ExtraMessagesService.name, {
            action: 'extra-messages-recovery',
            outcome: 'failure',
            orgId: store.orgId,
            integrationId: store.id,
            reason: 'capacity_recovery_failed',
          }),
        ),
      );
    return this.view(store);
  }

  async dismissPrompt(user: AuthenticatedUser): Promise<ExtraMessagesView> {
    this.assertCanWrite(user);
    const store = await this.onboardingState.resolveCurrentIntegration(user);
    if (this.offeredRate(store) !== null)
      await this.authorizations.dismissPrompt(
        { integrationId: store.id, orgId: store.orgId },
        new Date().toISOString(),
      );
    return this.view(store);
  }

  /**
   * The plan's per-message rate when the store is offered extra messages.
   * Only subscriptions that Shopify shows with the extra-message meter are
   * offered: one started before the meter keeps today's plan until the
   * merchant picks a plan again.
   */
  private offeredRate(store: IntegrationRecord): number | null {
    if (
      store.platformType !== 'shopify' ||
      store.isActive === false ||
      !store.shopifyHostedBilling ||
      !store.shopifyHostedUsageMetered ||
      !isShopifyOverageOpenFor(
        getShopifyOverageConfig(this.config),
        store.platformStoreUrl,
      )
    )
      return null;
    return resolveOverageRateMicros(
      store.billingPlanId,
      resolveAllowanceCountry(store),
    );
  }

  private async view(store: IntegrationRecord): Promise<ExtraMessagesView> {
    const rateMicros = this.offeredRate(store);
    const limits = overageCapLimits(store.billingPlanId);
    if (rateMicros === null || !limits)
      return {
        offered: false,
        planId: null,
        rateMicros: null,
        capLimits: null,
        enabled: false,
        capMicros: null,
        consentedRateMicros: null,
        needsConsent: false,
        metered: false,
        inTrial: false,
        trialEndsAt: null,
        heldOrders: 0,
        period: null,
        promptDismissedAt: null,
      };
    const scope = { integrationId: store.id, orgId: store.orgId };
    const [authorization, entitlement, heldOrders] = await Promise.all([
      this.authorizations.find(scope),
      this.entitlements.readEntitlement(store),
      this.verifications.countBlocked(store.orgId),
    ]);
    const usage = await this.authorizations.periodUsage(
      scope,
      entitlement.periodStart,
    );
    const enabled = authorization?.status === 'on';
    const trialEndsAt = store.shopifyHostedTrialEndsAt ?? null;
    const consented = authorization?.consentedRateMicros ?? null;
    return {
      offered: true,
      planId: store.billingPlanId,
      rateMicros,
      capLimits: {
        minMicros: Math.max(OVERAGE_CAP_MIN_MICROS, rateMicros),
        defaultMicros: limits.defaultMicros,
        maxMicros: limits.maxMicros,
      },
      enabled,
      capMicros:
        authorization?.capMicros == null
          ? null
          : effectiveOverageCapMicros(
              store.billingPlanId,
              authorization.capMicros,
            ),
      consentedRateMicros: consented,
      needsConsent: enabled && (consented === null || rateMicros > consented),
      metered: store.shopifyHostedUsageMetered,
      inTrial: !!trialEndsAt && new Date(trialEndsAt).getTime() > Date.now(),
      trialEndsAt,
      heldOrders,
      period: {
        start: entitlement.periodStart,
        end: entitlement.periodEnd,
        count: usage.consumed,
        micros: usage.micros,
        allowanceUsed: entitlement.consumedCount,
        allowanceLimit: entitlement.includedLimit,
      },
      promptDismissedAt: authorization?.promptDismissedAt ?? null,
    };
  }

  private assertCanWrite(user: AuthenticatedUser) {
    assertOrganizationWriteAllowed(user.role, {
      code: EXTRA_MESSAGES_ERROR_CODES.readOnly,
      message: 'Owner or admin role is required to change extra messages.',
    });
  }
}
