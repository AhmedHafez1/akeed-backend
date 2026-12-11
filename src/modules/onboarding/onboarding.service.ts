import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { resolveAllPlanFeatureAccess } from '../../shared/billing/plan-features.policy';
import { DepositSettingsService } from '../deposits/deposit-settings.service';
import { DEPOSIT_SETTINGS_ERROR_CODES } from '../deposits/deposit-settings.policy';
import type { DepositStore } from '../deposits/deposit-settings.service';
import {
  DepositPreviewService,
  type DepositPreview,
} from '../deposits/deposit-preview.service';
import {
  CREDITS_PER_AKEED_MESSAGE,
  CREDITS_PER_OWN_NUMBER_MESSAGE,
} from '../../shared/billing/merchant-credits';
import { MessageTextsService } from '../message-texts/message-texts.service';
import { acknowledgmentStyle } from '../../shared/messaging/message-texts.types';
import { AdminStoreLifecyclesRepository } from '../../infrastructure/database/repositories/admin-store-lifecycles.repository';
import { MerchantAppOpensService } from './merchant-app-opens.service';
import { isBillingStatusActive } from '../../shared/utils/billing.util';
import {
  BillingEntitlementService,
  type EntitlementReads,
} from '../verification-core/billing-entitlement.service';
import { CreditEligibilityService } from '../verification-core/credit-eligibility.service';
import type { CreditAccountStatus } from '../../shared/ports/credit-accounting.port';
import { getBillingManagement } from '../../shared/billing/entitlement';
import { displayedUsage } from '../../shared/billing/merchant-credits';
import { integrations } from '../../infrastructure/database/schema';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import type {
  CompleteOnboardingSetupDto,
  OnboardingClientEventDto,
  OnboardingActivationDto,
  OnboardingUsageDto,
  OnboardingBillingPlanId,
  OnboardingBillingResponseDto,
  OnboardingBillingPlansResponseDto,
  OnboardingStateDto,
  SettingsResponseDto,
  TemplateStyleDto,
  UpdateOnboardingSettingsDto,
  StandaloneSetupBlockedReason,
} from './dto/onboarding.dto';
import { OnboardingStateService } from './onboarding-state.service';
import type { ChangeRequestReadiness } from '../change-requests/change-request-templates.service';
import { templatesForMessageSettings } from './confirmation-style-settings.policy';
import { BillingService, type BillingCallbackParams } from './billing.service';
import {
  findDefaultTemplate,
  resolveTemplate,
  selectableTemplates,
  templatesAwaitingLaunch,
} from '../../shared/messaging/template-selector';
import { resolveTemplateLanguageForPhone } from '../../shared/messaging/template-language';
import { CHANGE_BUTTON_LABELS } from '../../shared/messaging/change-request-messaging';
import {
  shippingPreviewTemplate,
  shippingPreviewTrackingLine,
} from '../../shared/shipping/shipping-preview';
import {
  storeFirstSendKey,
  storeReminderKey,
} from '../../shared/messaging/store-template-selection';
import {
  COD_REMINDER_PURPOSE,
  TEMPLATE_LANGUAGE_DEFINITIONS,
  TEMPLATE_LANGUAGES,
  type RegistryTemplate,
  type TemplateLanguage,
} from '../../shared/messaging/template-registry.types';
import { MessageImprovementSwitches } from '../../shared/config/message-improvement-switches';
import { TemplateMessageService } from '../template-registry/template-message.service';
import { MESSAGE_IMPROVEMENT_SWITCHES_OFF } from '../../shared/config/whatsapp-template.config';
import {
  TEMPLATE_REGISTRY_PORT,
  type TemplateRegistryPort,
} from '../../shared/ports/template-registry.port';
import { ONBOARDING_LANGUAGES } from './dto/onboarding.dto';
import { isAllowedAutomationTimezone } from './automation-timezone';
import { VerificationMessageDispatchesRepository } from '../../infrastructure/database/repositories/verification-message-dispatches.repository';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import {
  assertOrganizationWriteAllowed,
  canWriteOrganization,
} from '../auth/organization-role';
import { SourceSetupService } from './source-setup.service';
import { SendingAvailabilityService } from './sending-availability.service';
import { PlanRequiredNoticesRepository } from '../../infrastructure/database/repositories/plan-required-notices.repository';
import { toMerchantBrandingDto } from '../merchant-branding/merchant-branding.types';
import type {
  SourceHealthDto,
  SourceSetupDto,
} from '../../shared/commerce/source-setup';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { dbCounters } from '../../shared/request-context/request-context';

type IntegrationRecord = typeof integrations.$inferSelect;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
type StateReadStage =
  | 'sourceMs'
  | 'billingMs'
  | 'storeNameMs'
  | 'creditStatusMs'
  | 'activationMs'
  | 'usageMs'
  | 'sourceSetupMs'
  | 'currencyMs'
  | 'sendingAvailabilityMs';
type StateReadTimings = Partial<Record<StateReadStage, number>>;

/** One value per message language, in the list's order. */
function byTemplateLanguage<T>(
  read: (language: TemplateLanguage) => T,
): Record<TemplateLanguage, T> {
  return Object.fromEntries(
    TEMPLATE_LANGUAGES.map((language) => [language, read(language)]),
  ) as Record<TemplateLanguage, T>;
}

/**
 * One selectable style as the settings response has always carried it. The
 * field order is part of the response contract.
 */
function toTemplateStyleDto(
  template: RegistryTemplate,
  messages: TemplateMessageService,
): TemplateStyleDto {
  return {
    language: template.language,
    variant: template.style,
    metaTemplateName: template.templateName,
    metaLanguageCode: template.languageCode,
    bodyVariableMode: template.parameterFormat,
    bodyParameterOrder: template.variables.map(({ key }) => key),
    preview: template.preview,
    message: messages.linesFor(template),
  };
}

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);
  constructor(
    private readonly onboardingState: OnboardingStateService,
    private readonly billingService: BillingService,
    private readonly billingEntitlements: BillingEntitlementService,
    private readonly creditEligibility: CreditEligibilityService,
    @Inject(TEMPLATE_REGISTRY_PORT)
    private readonly templateRegistry: TemplateRegistryPort,
    @Optional()
    private readonly adminLifecycles?: AdminStoreLifecyclesRepository,
    @Optional()
    private readonly messageDispatches?: VerificationMessageDispatchesRepository,
    @Optional()
    private readonly ordersRepo?: OrdersRepository,
    @Optional()
    private readonly sourceSetup?: SourceSetupService,
    @Optional()
    private readonly improvementSwitches?: MessageImprovementSwitches,
    @Optional()
    private readonly templateMessages: TemplateMessageService = new TemplateMessageService(),
    @Optional() private readonly messageTexts?: MessageTextsService,
    @Optional()
    private readonly sendingAvailability?: SendingAvailabilityService,
    @Optional() private readonly planNotices?: PlanRequiredNoticesRepository,
    @Optional() private readonly depositSettings?: DepositSettingsService,
    @Optional() private readonly depositPreview?: DepositPreviewService,
    @Optional() private readonly appOpens?: MerchantAppOpensService,
  ) {}

  async getState(user: AuthenticatedUser): Promise<OnboardingStateDto> {
    const startedAt = Date.now();
    const timings: StateReadTimings = {};
    let succeeded = false;
    try {
      const initialIntegration = await this.timedStateRead(
        timings,
        'sourceMs',
        () =>
          this.onboardingState.resolveCurrentIntegration(user, {
            allowDisconnected: true,
          }),
      );
      // Every app open (embedded gate, standalone guard, dashboard) reads
      // the state, so this is where a merchant's open is recorded.
      this.appOpens?.record(user.orgId, initialIntegration.id);
      const integration =
        (await this.timedStateRead(timings, 'billingMs', async () =>
          this.billingService.refreshHostedBilling?.(initialIntegration),
        )) ?? initialIntegration;
      const hydratedIntegration = await this.timedStateRead(
        timings,
        'storeNameMs',
        () => this.onboardingState.prefillStoreNameIfMissing(integration),
      );
      const state = await this.buildState(user, hydratedIntegration, timings);
      succeeded = true;
      return state;
    } finally {
      this.logger.log(
        buildBackendLog(OnboardingService.name, {
          action: 'onboarding-state-read',
          outcome: succeeded ? 'success' : 'failure',
          durationMs: Date.now() - startedAt,
          ...timings,
          ...dbCounters(),
        }),
      );
    }
  }

  /**
   * Change-request readiness reads template approvals fresh, so it is served
   * on its own for the Settings message tab instead of with every state read.
   */
  async getChangeRequestReadiness(
    user: AuthenticatedUser,
  ): Promise<ChangeRequestReadiness> {
    const integration = await this.onboardingState.resolveCurrentIntegration(
      user,
      { allowDisconnected: true },
    );
    return this.onboardingState.changeRequestReadiness(integration);
  }

  private async timedStateRead<T>(
    timings: StateReadTimings | undefined,
    stage: StateReadStage,
    read: () => Promise<T>,
  ): Promise<T> {
    if (!timings) return read();
    const startedAt = Date.now();
    try {
      return await read();
    } finally {
      timings[stage] = Date.now() - startedAt;
    }
  }

  async updateSettings(
    user: AuthenticatedUser,
    payload: UpdateOnboardingSettingsDto,
  ): Promise<OnboardingStateDto> {
    this.assertCanUpdateConfiguration(user);
    // Deposit settings are checked before anything is saved, so a refusal
    // leaves the whole form as it was.
    const deposit =
      payload.deposit === undefined
        ? null
        : await this.prepareDepositSettings(user, payload.deposit);
    await this.onboardingState.updateSettings(user, payload);
    if (deposit)
      await deposit.service.save(deposit.store, deposit.settings, user.userId);
    return this.getState(user);
  }

  /**
   * Quick setup is the whole of onboarding v2: saving it activates Starter
   * without a plan picker when eligible. A planless reinstall saves setup but
   * must choose a plan before real COD confirmations can send.
   */
  async completeSetup(
    user: AuthenticatedUser,
    payload: CompleteOnboardingSetupDto,
  ): Promise<OnboardingStateDto> {
    this.assertCanUpdateConfiguration(user);
    await this.onboardingState.updateSettings(user, {
      storeName: payload.storeName,
      defaultLanguage: payload.defaultLanguage,
      isAutoVerifyEnabled: payload.isAutoVerifyEnabled,
      merchantWhatsappPhone: payload.merchantWhatsappPhone,
    });
    const integration =
      await this.onboardingState.resolveCurrentIntegration(user);
    if (!integration.merchantWhatsappPhone) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'A WhatsApp number is required to receive the test message.',
        code: 'ONBOARDING_INVALID_PHONE',
      });
    }

    const starter =
      await this.billingService.activateStarterSilently(integration);
    if (integration.platformType === 'shopify' && this.planNotices) {
      const first = await this.planNotices.completeSetup(
        user.orgId,
        integration.id,
      );
      if (first)
        await this.adminLifecycles?.recordEvent(
          integration.id,
          'setup_completed',
          { starter, autoConfirm: payload.isAutoVerifyEnabled },
        );
    } else {
      await this.onboardingState.markOnboardingCompleted(integration.id);
      await this.adminLifecycles?.reachMilestone(
        integration.id,
        'setupCompletedAt',
        'setup_completed',
        {
          provenance: { setup_completed: 'captured_exact' },
          props: { starter, autoConfirm: payload.isAutoVerifyEnabled },
        },
      );
    }

    return this.getState(user);
  }

  async recordClientEvent(
    user: AuthenticatedUser,
    payload: OnboardingClientEventDto,
  ): Promise<void> {
    const integration =
      await this.onboardingState.resolveCurrentIntegration(user);
    await this.adminLifecycles?.recordEvent(
      integration.id,
      payload.name,
      payload.step ? { step: payload.step } : undefined,
    );
  }

  /**
   * The source's health as separate signals. Any member may read
   * it, and it stays readable after a disconnect: it holds no credential.
   */
  async getSourceHealth(user: AuthenticatedUser): Promise<SourceHealthDto> {
    if (!this.sourceSetup) throw new NotFoundException();
    const initialIntegration =
      await this.onboardingState.resolveCurrentIntegration(user, {
        allowDisconnected: true,
      });
    const integration =
      (await this.billingService.refreshHostedBilling?.(initialIntegration)) ??
      initialIntegration;
    return this.sourceSetup.health(integration);
  }

  async getSettings(user: AuthenticatedUser): Promise<SettingsResponseDto> {
    const integration = await this.onboardingState.resolveCurrentIntegration(
      user,
      { allowDisconnected: true },
    );
    const hydratedIntegration =
      await this.onboardingState.prefillStoreNameIfMissing(integration);

    const [billingPlans, usage, messagesSentLast30Days] = await Promise.all([
      this.billingService.getBillingPlans(hydratedIntegration),
      this.getCurrentUsage(hydratedIntegration),
      this.countMessagesSentLast30Days(hydratedIntegration),
    ]);

    const state = await this.buildState(user, hydratedIntegration);
    const template = await this.getTemplateSettings(hydratedIntegration);
    return {
      state: {
        ...state,
        // The state alone cannot see the registry; here the language is the
        // one a test send would resolve to.
        testSendLanguage: resolveTemplateLanguageForPhone(
          hydratedIntegration.defaultLanguage,
          hydratedIntegration.merchantWhatsappPhone ?? '',
          (language) => template.liveLanguages.includes(language),
        ),
      },
      billing: {
        plans: billingPlans.plans,
        isFreePlanClaimed: billingPlans.isFreePlanClaimed,
        currentPlanId: billingPlans.currentPlanId,
        paidThroughAt: billingPlans.paidThroughAt,
        usage,
        messagesSentLast30Days: messagesSentLast30Days.total,
        messagesSentLast30DaysByPool: {
          akeed: messagesSentLast30Days.akeed,
          ownNumber: messagesSentLast30Days.ownNumber,
        },
      },
      template,
      branding: toMerchantBrandingDto(hydratedIntegration),
      planFeatures: resolveAllPlanFeatureAccess(hydratedIntegration),
      acknowledgment: await this.acknowledgmentSettings(template),
      // Only while the state carries the shipping fields (switch on, source).
      ...(state.shippingNotificationsEnabled === undefined
        ? {}
        : { shipping: await this.shippingPreview() }),
      ...(await this.depositSettingsView(hydratedIntegration)),
    };
  }

  /** Only while the store is offered deposits. */
  private async depositSettingsView(
    integration: DepositStore,
  ): Promise<Pick<SettingsResponseDto, 'deposit'>> {
    const view = await this.depositSettings?.view(integration);
    return view ? { deposit: view } : {};
  }

  /**
   * The deposit request for the merchant's unsaved settings and a sample
   * order. Read only: nothing is saved, queued or charged.
   */
  async previewDeposit(
    user: AuthenticatedUser,
    payload: { deposit?: unknown; language?: unknown },
  ): Promise<DepositPreview> {
    const integration = await this.onboardingState.resolveCurrentIntegration(
      user,
      { allowDisconnected: true },
    );
    if (!this.depositPreview)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Deposit requests are not available for this store',
        code: DEPOSIT_SETTINGS_ERROR_CODES.unavailable,
      });
    return this.depositPreview.preview(
      integration,
      payload.deposit,
      payload.language,
    );
  }

  private async prepareDepositSettings(
    user: AuthenticatedUser,
    input: unknown,
  ) {
    const integration = await this.onboardingState.resolveCurrentIntegration(
      user,
      { allowDisconnected: true },
    );
    if (!this.depositSettings)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Deposit requests are not available for this store',
        code: DEPOSIT_SETTINGS_ERROR_CODES.unavailable,
      });
    const settings = await this.depositSettings.prepare(
      integration,
      input,
      integration,
    );
    return { service: this.depositSettings, store: integration, settings };
  }

  /** The Shipped message as Settings previews it, in every language. */
  private async shippingPreview(): Promise<
    NonNullable<SettingsResponseDto['shipping']>
  > {
    const templates = await this.templateRegistry.listTemplates();
    return {
      messages: byTemplateLanguage((language) => {
        const template = shippingPreviewTemplate(templates, language);
        return template ? this.templateMessages.linesFor(template) : null;
      }),
      trackingSamples: byTemplateLanguage(shippingPreviewTrackingLine),
    };
  }

  private async acknowledgmentSettings(
    template: SettingsResponseDto['template'],
  ): Promise<NonNullable<SettingsResponseDto['acknowledgment']>> {
    const previews = {} as NonNullable<
      SettingsResponseDto['acknowledgment']
    >['previews'];
    for (const language of TEMPLATE_LANGUAGES) {
      const styles = new Set([
        'default',
        ...template.variants[language].map((row) => row.variant),
        ...(template.reminder?.variants[language] ?? []).map(
          (row) => row.variant,
        ),
      ]);
      previews[language] = {};
      for (const style of styles) {
        const dialect = acknowledgmentStyle(language + '.' + style);
        const [confirmed, canceled] = await Promise.all([
          this.messageTexts?.resolve('ack_confirmed', language, dialect),
          this.messageTexts?.resolve('ack_canceled', language, dialect),
        ]);
        previews[language][style] = {
          confirmed: confirmed?.body ?? null,
          canceled: canceled?.body ?? null,
        };
      }
    }
    return {
      available: this.improvementSwitches?.current().acknowledgment === true,
      creditsPerMessage: CREDITS_PER_AKEED_MESSAGE,
      ownNumberCreditsPerMessage: CREDITS_PER_OWN_NUMBER_MESSAGE,
      ...this.creditEligibility.messagePrices(),
      previews,
    };
  }

  async updateSettingsResponse(
    user: AuthenticatedUser,
    payload: UpdateOnboardingSettingsDto,
  ): Promise<SettingsResponseDto> {
    await this.updateSettings(user, payload);
    return this.getSettings(user);
  }

  async completeStandaloneOnboarding(
    user: AuthenticatedUser,
  ): Promise<{ state: OnboardingStateDto }> {
    if (user.source !== 'supabase') {
      throw new ForbiddenException(
        'Standalone onboarding completion requires Supabase authentication',
      );
    }

    this.assertCanUpdateConfiguration(user);
    const integration =
      await this.onboardingState.resolveCurrentIntegration(user);
    const currentState = await this.buildState(user, integration);

    if (currentState.isOnboardingComplete) {
      return { state: currentState };
    }

    const blockedReasons: string[] = currentState.standaloneSetup
      ?.blockedReasons ??
      currentState.sourceSetup?.blockedReasons ?? ['source_invalid'];
    if (blockedReasons.length > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'Onboarding prerequisites are incomplete',
        code: 'ONBOARDING_BLOCKED',
        blockedReasons,
      });
    }

    await this.onboardingState.markOnboardingCompleted(integration.id);
    return { state: await this.getState(user) };
  }

  async getBillingPlans(
    user: AuthenticatedUser,
  ): Promise<OnboardingBillingPlansResponseDto> {
    const integration =
      await this.onboardingState.resolveCurrentIntegration(user);
    return this.billingService.getBillingPlans(
      (await this.billingService.refreshHostedBilling?.(integration, {
        live: true,
      })) ?? integration,
    );
  }

  async initiateBilling(
    user: AuthenticatedUser,
    planId: OnboardingBillingPlanId,
    host?: string,
    options: { renew?: boolean } = {},
  ): Promise<OnboardingBillingResponseDto> {
    this.assertCanUpdateConfiguration(user);
    const integration =
      await this.onboardingState.resolveCurrentIntegration(user);
    if (!getBillingManagement(integration).canManageBilling) {
      throw new ForbiddenException(
        'Subscription billing is unavailable for this source',
      );
    }
    const hydratedIntegration =
      await this.onboardingState.prefillStoreNameIfMissing(integration);
    this.onboardingState.ensureBillingPrerequisitesMet(hydratedIntegration);
    return this.billingService.initiateBilling(
      hydratedIntegration,
      planId,
      host,
      options,
    );
  }

  async handleBillingCallback(params: BillingCallbackParams): Promise<string> {
    return this.billingService.handleBillingCallback(params);
  }

  private async getCurrentUsage(
    integration: IntegrationRecord,
  ): Promise<SettingsResponseDto['billing']['usage']> {
    if (
      integration.platformType === 'shopify' &&
      !isBillingStatusActive(
        integration.billingStatus,
        integration.paidThroughAt,
      )
    ) {
      return {
        used: 0,
        limit: 0,
        periodStart: null,
        periodEnd: null,
        pools: null,
      };
    }
    const entitlement =
      await this.billingEntitlements.readEntitlement(integration);
    const { used, limit } = displayedUsage(entitlement);
    return {
      used,
      limit,
      periodStart: entitlement.periodStart,
      periodEnd: entitlement.periodEnd,
      pools: entitlement.pools,
    };
  }

  /** Sizes the plan recommendation on the Plan tab; 0 when unavailable. */
  private async countMessagesSentLast30Days(
    integration: IntegrationRecord,
  ): Promise<{ total: number; akeed: number; ownNumber: number }> {
    if (!this.messageDispatches) return { total: 0, akeed: 0, ownNumber: 0 };
    return this.messageDispatches.countAcceptedSince({
      orgId: integration.orgId,
      integrationId: integration.id,
      since: new Date(Date.now() - THIRTY_DAYS_MS).toISOString(),
    });
  }

  /**
   * The styles a merchant may choose, from the registry. A stored choice that
   * is no longer selectable reads as the language default, which is also what
   * a send would use.
   */
  private async getTemplateSettings(
    integration: IntegrationRecord,
  ): Promise<SettingsResponseDto['template']> {
    const templates = templatesForMessageSettings(
      await this.templateRegistry.listTemplates(),
      integration,
    );
    const selected = byTemplateLanguage((language) =>
      this.templateOrNone(
        resolveTemplate(templates, {
          language,
          storedKey: storeFirstSendKey(integration, language),
        }).template,
        language,
      ),
    );
    const defaults = byTemplateLanguage((language) =>
      this.templateOrNone(findDefaultTemplate(templates, language), language),
    );
    const isLive = (language: TemplateLanguage) => defaults[language] !== null;
    // Asked only while some language is still waiting for its first template.
    const retiredKeys = TEMPLATE_LANGUAGES.every(isLive)
      ? []
      : ((await this.templateRegistry.retiredTemplateKeys?.()) ?? []);
    const changeRequestStyles =
      (await this.onboardingState.changeRequestStyles?.(
        integration,
        TEMPLATE_LANGUAGES.filter(isLive).flatMap((language) =>
          selectableTemplates(templates, language),
        ),
      )) ?? new Set<string>();

    return {
      languages: [...TEMPLATE_LANGUAGES],
      liveLanguages: TEMPLATE_LANGUAGES.filter(isLive),
      defaultPreviewLanguage: 'en',
      defaults: byTemplateLanguage(
        (language) => defaults[language]?.style ?? null,
      ),
      selected: byTemplateLanguage(
        (language) => selected[language]?.style ?? null,
      ),
      variants: byTemplateLanguage((language) =>
        isLive(language)
          ? selectableTemplates(templates, language).map((template) => ({
              ...toTemplateStyleDto(template, this.templateMessages),
              changeRequest: changeRequestStyles.has(template.key),
            }))
          : templatesAwaitingLaunch(templates, language, retiredKeys).map(
              ({ template, reason }) => ({
                ...toTemplateStyleDto(template, this.templateMessages),
                availability: reason,
              }),
            ),
      ),
      previews: byTemplateLanguage(
        (language) => selected[language]?.preview ?? null,
      ),
      messages: byTemplateLanguage((language) => {
        const template = selected[language];
        return template ? this.templateMessages.linesFor(template) : null;
      }),
      changeButtons: byTemplateLanguage(
        (language) => CHANGE_BUTTON_LABELS[language],
      ),
      ...this.messageImprovementSettings(templates, integration),
    };
  }

  /**
   * The reminder and `auto` choices, each present only while its switch is on, so the
   * response is unchanged with both off.
   */
  private messageImprovementSettings(
    templates: readonly RegistryTemplate[],
    integration: IntegrationRecord,
  ): Pick<SettingsResponseDto['template'], 'reminder' | 'arabicAuto'> {
    const switches =
      this.improvementSwitches?.current() ?? MESSAGE_IMPROVEMENT_SWITCHES_OFF;
    const reminders = (language: TemplateLanguage) =>
      selectableTemplates(templates, language, COD_REMINDER_PURPOSE);
    // A stored reminder that is no longer selectable reads as "same as the
    // first message"; the send then uses the reminder default or the first
    // message, and records why.
    const selectedReminder = (language: TemplateLanguage) => {
      const key = storeReminderKey(integration, language);
      return reminders(language).find((row) => row.key === key)?.style ?? null;
    };
    return {
      ...(switches.reminderTemplate
        ? {
            reminder: {
              selected: byTemplateLanguage(selectedReminder),
              variants: byTemplateLanguage((language) =>
                reminders(language).map((template) =>
                  toTemplateStyleDto(template, this.templateMessages),
                ),
              ),
            },
          }
        : {}),
      ...(switches.arabicStyleAuto
        ? { arabicAuto: { selected: integration.codTemplateArAuto === true } }
        : {}),
    };
  }

  /**
   * The template, or null for a language that is not live yet. Arabic and
   * English must always have one: without it Settings cannot be shown.
   */
  private templateOrNone(
    template: RegistryTemplate | null | undefined,
    language: TemplateLanguage,
  ): RegistryTemplate | null {
    if (!template && !TEMPLATE_LANGUAGE_DEFINITIONS[language].required) {
      return null;
    }
    if (!template) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        message: `No default message template is available for ${language}`,
        code: 'SETTINGS_TEMPLATE_DEFAULT_UNAVAILABLE',
      });
    }
    return template;
  }

  private async buildState(
    user: AuthenticatedUser,
    integration: IntegrationRecord,
    timings?: StateReadTimings,
  ): Promise<OnboardingStateDto> {
    const state = this.onboardingState.toState(integration);
    const canUpdateConfiguration = this.canUpdateConfiguration(user);
    const standalone = integration.platformType === 'standalone';
    const accountStatus = await this.timedStateRead(
      timings,
      'creditStatusMs',
      () => this.creditEligibility.readStatus(integration),
    );
    const blockedReasons = standalone
      ? this.getStandaloneBlockedReasons(integration, accountStatus)
      : [];
    // The usage card and sending availability evaluate the same entitlement;
    // within this one request they share its reads, seeded from the row above.
    const entitlementReads = this.billingEntitlements.beginReads(
      integration,
      integration,
    );

    const [
      activation,
      usage,
      sourceSetup,
      latestOrderCurrency,
      sendingAvailability,
    ] = await Promise.all([
      this.timedStateRead(timings, 'activationMs', () =>
        this.readActivation(integration, state.isOnboardingComplete),
      ),
      this.timedStateRead(timings, 'usageMs', () =>
        this.readUsage(integration, entitlementReads),
      ),
      this.timedStateRead(timings, 'sourceSetupMs', () =>
        this.readSourceSetup(integration, accountStatus),
      ),
      this.timedStateRead(
        timings,
        'currencyMs',
        () =>
          this.ordersRepo?.findLatestOrderCurrency(
            integration.orgId,
            integration.id,
          ) ?? Promise.resolve(null),
      ),
      this.timedStateRead(timings, 'sendingAvailabilityMs', () =>
        integration.platformType === 'shopify' && this.sendingAvailability
          ? this.sendingAvailability.read(integration, entitlementReads)
          : Promise.resolve(undefined),
      ),
    ]);

    return {
      ...state,
      ...(integration.platformType === 'shopify'
        ? {
            billingCheckoutMode:
              this.billingService.checkoutMode?.(integration),
          }
        : {}),
      ...(integration.platformType === 'shopify' && this.sendingAvailability
        ? {
            sendingAvailability,
          }
        : {}),
      messageCurrency: latestOrderCurrency ?? state.shippingCurrency,
      activation,
      usage,
      permissions: {
        canUpdateConfiguration,
        canCompleteOnboarding:
          user.source === 'supabase' && canUpdateConfiguration,
      },
      standaloneSetup: standalone
        ? {
            canComplete: blockedReasons.length === 0,
            blockedReasons,
            accountStatus,
          }
        : null,
      // Present only for a source whose spoke describes its connection, so
      // every other source's response is exactly what it was.
      ...(sourceSetup ? { sourceSetup } : {}),
    };
  }

  private async readSourceSetup(
    integration: IntegrationRecord,
    accountStatus: CreditAccountStatus | null,
  ): Promise<SourceSetupDto | null> {
    const contribution = await this.sourceSetup?.describe(integration);
    if (!this.sourceSetup || !contribution) return null;
    // A disconnected source has one thing to fix; the common checks would
    // only add noise that reconnecting clears by itself.
    const blockedReasons =
      contribution.connectionState === 'disconnected'
        ? contribution.blockedReasons
        : [
            ...this.getCommonBlockedReasons(integration, accountStatus),
            ...contribution.blockedReasons,
          ];
    return {
      connectionState: contribution.connectionState,
      disconnectedAt: contribution.disconnectedAt,
      store: contribution.store,
      orderDefaults: contribution.orderDefaults,
      sender: this.sourceSetup.senderStatus(),
      canComplete: blockedReasons.length === 0,
      blockedReasons,
    };
  }

  private async readActivation(
    integration: IntegrationRecord,
    isOnboardingComplete: boolean,
  ): Promise<OnboardingActivationDto> {
    const [lifecycle, hasRealOrders] = await Promise.all([
      this.adminLifecycles?.findCurrent(integration.id),
      // Without the repository (unit wiring) assume orders exist, so no
      // merchant is ever held in the first-run dashboard by mistake.
      this.ordersRepo?.hasRealOrders(integration.orgId) ?? true,
    ]);
    const hasActivePlan =
      this.billingEntitlements.evaluateAccess(integration).allowed;
    const managesBilling = getBillingManagement(integration).canManageBilling;
    const firstRealConfirmedAt =
      lifecycle?.firstRealConfirmedAt ??
      (lifecycle?.setupCompletedAt
        ? await this.ordersRepo?.findFirstCustomerConfirmationAt(
            integration.orgId,
            integration.id,
          )
        : null) ??
      null;
    return {
      setupCompletedAt: lifecycle?.setupCompletedAt ?? null,
      testSentAt: lifecycle?.testSentAt ?? null,
      testConfirmedAt: lifecycle?.testConfirmedAt ?? null,
      testSkippedAt: lifecycle?.testSkippedAt ?? null,
      firstRealConfirmedAt,
      hasRealOrders,
      isLive:
        isOnboardingComplete &&
        integration.isActive === true &&
        integration.isAutoVerifyEnabled &&
        hasActivePlan,
      needsPlan:
        isOnboardingComplete &&
        managesBilling &&
        !(
          integration.billingPlanId &&
          isBillingStatusActive(
            integration.billingStatus,
            integration.paidThroughAt,
          )
        ),
    };
  }

  private async readUsage(
    integration: IntegrationRecord,
    reads?: EntitlementReads,
  ): Promise<OnboardingUsageDto | null> {
    if (
      !integration.billingPlanId ||
      (integration.platformType === 'shopify' &&
        !isBillingStatusActive(
          integration.billingStatus,
          integration.paidThroughAt,
        ))
    )
      return null;
    const entitlement = await this.billingEntitlements.readEntitlement(
      integration,
      reads,
    );
    return { ...displayedUsage(entitlement), pools: entitlement.pools };
  }

  private getStandaloneBlockedReasons(
    integration: IntegrationRecord,
    accountStatus: CreditAccountStatus | null,
  ): StandaloneSetupBlockedReason[] {
    const reasons: StandaloneSetupBlockedReason[] = [];
    if (integration.platformType !== 'standalone' || !integration.isActive) {
      reasons.push('source_invalid');
    }
    reasons.push(...this.getCommonBlockedReasons(integration, accountStatus));
    return reasons;
  }

  /** The setup checks every source shares, whatever platform it is. */
  private getCommonBlockedReasons(
    integration: IntegrationRecord,
    accountStatus: CreditAccountStatus | null,
  ): StandaloneSetupBlockedReason[] {
    const reasons: StandaloneSetupBlockedReason[] = [];

    // A suspended account cannot send regardless of entitlement, so reporting
    // both reasons would just be noise.
    if (accountStatus === 'suspended') {
      reasons.push('account_suspended');
    } else if (!this.billingEntitlements.evaluateAccess(integration).allowed) {
      reasons.push('pilot_entitlement_missing');
    }

    if (!integration.storeName?.trim()) {
      reasons.push('merchant_name_missing');
    }
    if (!ONBOARDING_LANGUAGES.includes(integration.defaultLanguage)) {
      reasons.push('language_invalid');
    }
    if (typeof integration.assumeCodWhenPaymentMissing !== 'boolean') {
      reasons.push('cod_default_invalid');
    }
    if (
      !isAllowedAutomationTimezone(
        integration.timezone,
        integration.shopTimezone,
      )
    ) {
      reasons.push('timezone_invalid');
    }

    const automationValid =
      typeof integration.isAutoVerifyEnabled === 'boolean' &&
      Number.isInteger(integration.sendDelayMinutes) &&
      integration.sendDelayMinutes >= 0 &&
      integration.sendDelayMinutes <= 1440 &&
      Number.isInteger(integration.followUpDelayMinutes) &&
      integration.followUpDelayMinutes >= 0 &&
      integration.followUpDelayMinutes <= 10080 &&
      Number.isInteger(integration.escalationDelayMinutes) &&
      integration.escalationDelayMinutes >= 0 &&
      integration.escalationDelayMinutes <= 10080 &&
      (!integration.followUpEnabled ||
        !integration.escalationEnabled ||
        integration.followUpDelayMinutes <
          integration.escalationDelayMinutes) &&
      (!integration.quietHoursEnabled ||
        (Boolean(integration.quietHoursStart) &&
          Boolean(integration.quietHoursEnd)));
    if (!automationValid) reasons.push('automation_invalid');

    return reasons;
  }

  private canUpdateConfiguration(user: AuthenticatedUser): boolean {
    return canWriteOrganization(user.role);
  }

  private assertCanUpdateConfiguration(user: AuthenticatedUser): void {
    assertOrganizationWriteAllowed(user.role, {
      message: 'Owner or admin role is required to update configuration',
      code: 'ONBOARDING_CONFIGURATION_READ_ONLY',
    });
  }
}
