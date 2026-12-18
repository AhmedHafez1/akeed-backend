import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { WhatsappTemplatesRepository } from '../../infrastructure/database/repositories/whatsapp-templates.repository';
import {
  TEMPLATE_CATALOG_PORT,
  type TemplateCatalogPort,
} from '../../shared/ports/template-catalog.port';
import { compareTemplateDrift } from '../../shared/messaging/template-drift';
import {
  TEMPLATE_REGISTRY_PORT,
  type TemplateRegistryPort,
} from '../../shared/ports/template-registry.port';
import {
  SENDER_RESOLVER_PORT,
  type SenderResolverPort,
  type ResolvedSender,
} from '../../shared/ports/sender-resolver.port';
import { WhatsappConnectionTemplatesRepository } from '../../infrastructure/database/repositories/whatsapp-connection-templates.repository';
import type { SelectedCodTemplate } from '../../shared/messaging/cod-template-selector';
import type {
  ImageTwinTemplate,
  RegistryTemplate,
} from '../../shared/messaging/template-registry.types';
import {
  selectTemplateForSend,
  toSelectedTemplate,
} from '../../shared/messaging/template-selector';
import { storeTemplateKeys } from '../../shared/messaging/store-template-selection';
import { changeTemplateUsable } from '../../shared/messaging/change-request-messaging';
import {
  applyLogoHeader,
  isHttpsUrl,
} from '../../shared/messaging/logo-header.policy';
import type { integrations } from '../../infrastructure/database/schema';
import type { TemplateSelectionSwitches } from '../../shared/messaging/template-selector';

type Integration = typeof integrations.$inferSelect;
/**
 * Fresh reads scoped to one base template: the template itself, its
 * change-request versions and their image twins. Without a key (a selection
 * with no registry key) the whole catalog is read, as before.
 */
interface TemplateReads {
  templates(baseKey?: string): Promise<readonly RegistryTemplate[]>;
  twins(baseKey?: string): Promise<readonly ImageTwinTemplate[]>;
}
const WHOLE_CATALOG = Symbol('whole-catalog');
const READINESS_CONCURRENCY = 4;
export interface ChangeRequestReadiness {
  ready: boolean;
  variants: {
    language: string;
    style: string;
    sender: string;
    ready: boolean;
    reason: string | null;
    template_key?: string | null;
    branding_supported?: boolean;
    header_format?: 'none' | 'image';
  }[];
}

@Injectable()
export class ChangeRequestTemplatesService {
  constructor(
    @Inject(TEMPLATE_REGISTRY_PORT)
    private readonly registry: TemplateRegistryPort,
    @Inject(SENDER_RESOLVER_PORT) private readonly senders: SenderResolverPort,
    private readonly connectionTemplates: WhatsappConnectionTemplatesRepository,
    @Optional() private readonly templates?: WhatsappTemplatesRepository,
    @Optional()
    @Inject(TEMPLATE_CATALOG_PORT)
    private readonly catalog?: TemplateCatalogPort,
  ) {}

  async counterpart(
    base: SelectedCodTemplate,
    orgId: string,
    sender: ResolvedSender,
  ): Promise<SelectedCodTemplate | null> {
    return this.counterpartWithReads(base, orgId, sender, this.freshReads());
  }

  /**
   * Persisted approvals are shared only within one evaluation, never across
   * requests or sends. Each base template is read once per evaluation, with
   * only the rows its decision looks at.
   */
  private freshReads(): TemplateReads {
    const templates = new Map<
      string | symbol,
      Promise<readonly RegistryTemplate[]>
    >();
    const twins = new Map<
      string | symbol,
      Promise<readonly ImageTwinTemplate[]>
    >();
    const once = <T>(
      cache: Map<string | symbol, Promise<T>>,
      key: string | symbol,
      read: () => Promise<T>,
    ): Promise<T> => {
      let pending = cache.get(key);
      if (!pending) {
        pending = read();
        cache.set(key, pending);
      }
      return pending;
    };
    return {
      templates: (baseKey) =>
        once(templates, baseKey ?? WHOLE_CATALOG, () =>
          !this.templates
            ? this.registry.listTemplates()
            : baseKey
              ? this.templates.findChangeRequestScope(baseKey)
              : this.templates.findAll(),
        ),
      twins: (baseKey) =>
        once(twins, baseKey ?? WHOLE_CATALOG, () =>
          !this.templates
            ? (this.registry.listImageTwins?.() ?? Promise.resolve([]))
            : baseKey
              ? this.templates.findImageTwinsInChangeRequestScope(baseKey)
              : this.templates.findImageTwins(),
        ),
    };
  }

  private async counterpartWithReads(
    base: SelectedCodTemplate,
    orgId: string,
    sender: ResolvedSender,
    reads: TemplateReads,
  ): Promise<SelectedCodTemplate | null> {
    // Read current persisted approvals rather than the ordinary selector's stale-on-error cache.
    const sibling = (await reads.templates(base.registryKey)).find(
      (row) =>
        row.changeRequestOfKey === base.registryKey &&
        row.language === base.language &&
        row.languageCode === base.languageCode &&
        row.purpose ===
          (base.registryKey?.startsWith('cod_reminder.')
            ? 'cod_reminder'
            : 'cod_confirmation') &&
        changeTemplateUsable(row, sender.kind === 'akeed_system'),
    );
    if (!sibling) return null;
    if (this.catalog) {
      const drift = compareTemplateDrift({
        template: sibling,
        reviewStatus: sibling.reviewStatus,
        model: this.catalog.describeComponents(sibling.components ?? null),
        previewSource: 'provider',
      });
      if (
        drift.state === 'unreadable' ||
        drift.differences.some((difference) => difference.severity === 'send')
      )
        return null;
    }
    const selected = {
      ...toSelectedTemplate(sibling),
      variantKey: base.variantKey,
    };
    if (sender.kind === 'merchant_own') {
      if (!sender.connectionId) return null;
      const row = await this.connectionTemplates.findForSend(
        orgId,
        sender.connectionId,
        selected,
      );
      if (
        !row ||
        row.status !== 'approved' ||
        row.category !== 'utility' ||
        row.driftReason ||
        !row.lastSyncedAt
      )
        return null;
    }
    return selected;
  }

  async readiness(
    integration: Integration,
    switches: TemplateSelectionSwitches = {},
  ): Promise<ChangeRequestReadiness> {
    const reads = this.freshReads();
    const templates = await this.registry.listTemplates();
    // Representatives cover every branch of the existing automatic language/dialect selectors.
    // The store-language setting falls back to the automatic rule, so it
    // needs the same numbers.
    const phones =
      integration.defaultLanguage === 'auto' ||
      integration.defaultLanguage === 'storefront'
        ? [
            '+201000000001',
            '+966500000001',
            '+212600000001',
            '+12025550100',
            '+923001234567',
            '+34600000000',
            '+33600000000',
            '+905000000000',
          ]
        : integration.defaultLanguage === 'ar' && integration.codTemplateArAuto
          ? ['+201000000001', '+966500000001', '+212600000001']
          : ['+12025550100'];
    const variants: ChangeRequestReadiness['variants'] = [];
    const checks: (() => Promise<
      ChangeRequestReadiness['variants'][number]
    >)[] = [];
    const seen = new Set<string>();
    for (const phone of phones)
      for (const kind of integration.followUpEnabled
        ? (['initial', 'follow_up'] as const)
        : (['initial'] as const)) {
        const selection = selectTemplateForSend(templates, {
          preferredLanguage: integration.defaultLanguage,
          phoneNumber: phone,
          ...storeTemplateKeys(integration),
          kind,
          arAuto: integration.codTemplateArAuto,
          switches,
          guardrail: {
            enabled: this.registry.sendGuardrailEnabled?.() === true,
          },
        });
        const base = selection.template;
        const key =
          base?.registryKey ??
          `${'language' in selection ? selection.language : ''}:${kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!base) {
          checks.push(() =>
            Promise.resolve({
              language: 'language' in selection ? selection.language : '',
              style: '',
              sender: 'unknown',
              ready: false,
              reason: 'confirmation_template_unavailable',
            }),
          );
          continue;
        }
        checks.push(async () => {
          const sender = await this.senders.resolve({
            orgId: integration.orgId,
            template: base,
          });
          const variant = await this.selectVariantWithReads(
            base,
            integration,
            sender,
            reads,
          );
          const ready =
            variant.ready &&
            (!selection.fallbackReason ||
              selection.fallbackReason === 'key_missing');
          return {
            language: base.language,
            style: base.variantKey,
            sender: sender.kind,
            ready,
            template_key: variant.template.registryKey ?? null,
            branding_supported: sender.kind === 'akeed_system',
            header_format: variant.template.imageHeader ? 'image' : 'none',
            reason: ready
              ? null
              : (variant.reason ?? 'confirmation_template_unavailable'),
          };
        });
      }
    // Bound per-store lookups and preserve the selector's language/style ordering.
    for (let index = 0; index < checks.length; index += READINESS_CONCURRENCY) {
      const batch = await Promise.all(
        checks
          .slice(index, index + READINESS_CONCURRENCY)
          .map((check) => check()),
      );
      variants.push(...batch);
    }
    return {
      ready: variants.length > 0 && variants.every((variant) => variant.ready),
      variants,
    };
  }

  /**
   * The keys of the styles a send to this store would replace with their
   * change-request version, by the same decision as each new send.
   */
  async stylesWithChangeRequest(
    integration: Integration,
    styles: readonly RegistryTemplate[],
  ): Promise<Set<string>> {
    const keys = new Set<string>();
    const reads = this.freshReads();
    for (const style of styles) {
      const base = toSelectedTemplate(style);
      const sender = await this.senders.resolve({
        orgId: integration.orgId,
        template: base,
      });
      if (
        (await this.selectVariantWithReads(base, integration, sender, reads))
          .ready
      )
        keys.add(style.key);
    }
    return keys;
  }

  /** Uses the same sender-specific decision for settings and each new send. */
  async selectVariant(
    base: SelectedCodTemplate,
    integration: Integration,
    sender: ResolvedSender,
  ) {
    return this.selectVariantWithReads(
      base,
      integration,
      sender,
      this.freshReads(),
    );
  }

  private async selectVariantWithReads(
    base: SelectedCodTemplate,
    integration: Integration,
    sender: ResolvedSender,
    reads: TemplateReads,
  ) {
    const twins =
      sender.kind === 'akeed_system' &&
      integration.logoHeaderEnabled &&
      isHttpsUrl(integration.logoBannerUrl)
        ? await reads.twins(base.registryKey)
        : [];
    const branded =
      sender.kind === 'akeed_system' &&
      integration.logoHeaderEnabled &&
      Boolean(integration.logoUrl || integration.logoBannerUrl);
    const withLogo = (template: SelectedCodTemplate) =>
      applyLogoHeader(template, {
        enabled:
          sender.kind === 'akeed_system' && integration.logoHeaderEnabled,
        bannerUrl: integration.logoBannerUrl,
        twins,
        guardrail: { enabled: true },
      });
    const fallback = withLogo(base);
    const unavailable = async (reason: string) => {
      let sendable = false;
      if (sender.kind === 'merchant_own' && sender.connectionId) {
        const own = await this.connectionTemplates.findForSend(
          integration.orgId,
          sender.connectionId,
          base,
        );
        sendable = Boolean(
          own &&
          own.status === 'approved' &&
          own.category === 'utility' &&
          own.lastSyncedAt &&
          !own.driftReason,
        );
      } else if (sender.kind === 'akeed_system') {
        const original = (await reads.templates(base.registryKey)).find(
          (row) => row.key === base.registryKey,
        );
        sendable = Boolean(
          original?.isActive &&
          original.reviewStatus === 'approved' &&
          original.category === 'utility' &&
          original.lastSyncedAt,
        );
        if (sendable && original && this.catalog) {
          const drift = compareTemplateDrift({
            template: original,
            reviewStatus: original.reviewStatus,
            model: this.catalog.describeComponents(original.components ?? null),
            previewSource: 'provider',
          });
          sendable =
            drift.state !== 'unreadable' &&
            !drift.differences.some((d) => d.severity === 'send');
        }
      }
      return {
        template: fallback,
        ready: false,
        sendable,
        reason: sendable ? reason : 'ordinary_fallback_unavailable',
      };
    };
    const counterpart = await this.counterpartWithReads(
      base,
      integration.orgId,
      sender,
      reads,
    );
    if (!counterpart) return unavailable('change_text_unavailable');
    if (!branded)
      return {
        template: counterpart,
        ready: true,
        sendable: true,
        reason: null,
      };
    if (!isHttpsUrl(integration.logoBannerUrl))
      return unavailable('logo_banner_unavailable');
    const template = withLogo(counterpart);
    return template.imageHeader
      ? { template, ready: true, sendable: true, reason: null }
      : unavailable('change_image_twin_unavailable');
  }

  async assertReady(
    integration: Integration,
    switches: TemplateSelectionSwitches,
  ): Promise<void> {
    const readiness = await this.readiness(integration, switches);
    if (!readiness.ready)
      throw new BadRequestException({
        code: 'CHANGE_REQUEST_TEMPLATES_UNAVAILABLE',
        message:
          'Change requests require approved, usable three-button templates for the selected sender, language and style.',
        readiness,
      });
  }
}
