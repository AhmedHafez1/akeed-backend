import type { MessagingPort } from '../../../shared/ports/messaging.port';

/** Meta's limits for an interactive call-to-action URL message. */
export const CTA_URL_BODY_MAX_LENGTH = 1024;
export const CTA_URL_LABEL_MAX_LENGTH = 20;

type FreeFormParams = Parameters<
  NonNullable<MessagingPort['sendFreeFormText']>
>[0];

/**
 * The Cloud API body of a free-form message: plain text, or an interactive
 * `cta_url` message when it carries a link button. Null when the button
 * breaks Meta's limits or is not an HTTPS link, so nothing is sent.
 */
export function buildFreeFormPayload(
  params: Pick<FreeFormParams, 'to' | 'body' | 'urlButton'>,
): Record<string, unknown> | null {
  if (!params.urlButton)
    return {
      messaging_product: 'whatsapp',
      to: params.to,
      type: 'text',
      text: { body: params.body },
    };
  const label = params.urlButton.displayText.trim();
  if (
    params.body.length > CTA_URL_BODY_MAX_LENGTH ||
    !label ||
    label.length > CTA_URL_LABEL_MAX_LENGTH ||
    !params.urlButton.url.startsWith('https://')
  )
    return null;
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: params.to,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: params.body },
      action: {
        name: 'cta_url',
        parameters: { display_text: label, url: params.urlButton.url },
      },
    },
  };
}
