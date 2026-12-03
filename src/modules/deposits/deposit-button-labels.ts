import type { TemplateLanguage } from '../../shared/messaging/template-registry.types';

/** The deposit request's payment button, per language. At most 20 characters. */
const PAY_BUTTON_LABELS: Record<TemplateLanguage, string> = {
  ar: 'ادفع بإنستاباي',
  en: 'Pay with InstaPay',
  ur: 'انسٹا پے سے ادائیگی',
  es: 'Pagar con InstaPay',
  fr: 'Payer avec InstaPay',
  tr: 'InstaPay ile öde',
};

export function depositPayButtonLabel(language: TemplateLanguage): string {
  return PAY_BUTTON_LABELS[language] ?? PAY_BUTTON_LABELS.en;
}
