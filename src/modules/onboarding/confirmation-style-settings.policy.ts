import {
  COD_CONFIRMATION_PURPOSE,
  type RegistryTemplate,
} from '../../shared/messaging/template-registry.types';

const DETAILED_STYLE = /^detailed(?:_v[0-9]+)?$/;

export function templatesForMessageSettings(
  templates: readonly RegistryTemplate[],
  source: { platformType: string; isActive: boolean | null },
): readonly RegistryTemplate[] {
  const supportsDetailed =
    source.isActive &&
    (source.platformType === 'shopify' ||
      source.platformType === 'easyorders' ||
      source.platformType === 'woocommerce');
  if (supportsDetailed) return templates;

  return templates.filter(
    (template) =>
      template.purpose !== COD_CONFIRMATION_PURPOSE ||
      !DETAILED_STYLE.test(template.style),
  );
}
