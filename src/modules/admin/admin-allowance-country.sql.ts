import { sql, type SQL } from 'drizzle-orm';
import { BASIC_ALLOWANCE_COUNTRIES } from '../../shared/billing/basic-allowance-countries';
import {
  geographicCallingCode,
  geographicCallingCodes,
} from '../../shared/services/phone.service';

const geographicPhonePattern =
  '^[+](' + geographicCallingCodes().join('|') + ')[0-9]+$';
const allowanceMarkets = [
  ...BASIC_ALLOWANCE_COUNTRIES.low,
  ...BASIC_ALLOWANCE_COUNTRIES.expensive,
].map((country) => ({
  country,
  prefix: '+' + geographicCallingCode(country) + '%',
}));

/**
 * Stored merchant phones are standardized to E.164. Allowance markets have
 * distinct calling codes. Other geographic numbers use the default group.
 */
export function allowanceCountrySql(): SQL {
  const storedCountry = sql`upper(btrim(i.allowance_country_code))`;
  const storedPhone = sql`btrim(i.merchant_whatsapp_phone)`;
  return sql`CASE
    WHEN ${storedCountry} ~ '^[A-Z]{2}$' THEN ${storedCountry}
    WHEN ${storedPhone} ~ ${geographicPhonePattern} THEN CASE
      ${sql.join(
        allowanceMarkets.map(
          ({ country, prefix }) =>
            sql`WHEN ${storedPhone} LIKE ${prefix} THEN ${country}::text`,
        ),
        sql` `,
      )}
      ELSE ''
    END
    ELSE upper(btrim(i.country_code))
  END`;
}
