/** A WhatsApp interactive message body holds at most 1,024 characters. */
export const DEPOSIT_REQUEST_BODY_MAX_LENGTH = 1024;

/** Placeholders every deposit request fills. */
const REQUIRED = ['order', 'store', 'amount', 'holder'] as const;
/** Placeholders whose whole line is dropped when they have no value. */
const OPTIONAL = ['wallet', 'note', 'hours', 'instapay'] as const;

export type DepositRequestValues = Record<(typeof REQUIRED)[number], string> &
  Record<(typeof OPTIONAL)[number], string | null>;

const TOKEN = /{{\s*([a-z_]+)\s*}}/gi;

/**
 * Fills a deposit request text. A line holding an optional placeholder with
 * no value is dropped whole, so a store without a wallet number never shows
 * an empty "wallet:" line. `instapay` fills with an empty string: its line
 * points at the button and only needs to be kept or dropped.
 *
 * Null when a required value is empty, a placeholder is unknown, or the
 * result is too long to send: nothing half-filled ever reaches a customer.
 */
export function fillDepositRequestText(
  body: string,
  values: DepositRequestValues,
): string | null {
  for (const key of REQUIRED) if (!values[key]?.trim()) return null;
  const lines: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const tokens = [...line.matchAll(TOKEN)].map((match) =>
      match[1].toLowerCase(),
    );
    if (
      tokens.some(
        (token) =>
          (OPTIONAL as readonly string[]).includes(token) &&
          values[token as (typeof OPTIONAL)[number]] === null,
      )
    )
      continue;
    let unknown = false;
    const filled = line.replace(TOKEN, (_match, name: string) => {
      const key = name.toLowerCase() as keyof DepositRequestValues;
      const value = values[key];
      if (typeof value !== 'string') {
        unknown = true;
        return '';
      }
      return value;
    });
    if (unknown) return null;
    lines.push(filled);
  }
  const text = lines.join('\n').trim();
  if (!text || /{{|}}/.test(text)) return null;
  return text.length <= DEPOSIT_REQUEST_BODY_MAX_LENGTH ? text : null;
}
