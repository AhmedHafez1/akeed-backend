import { sql, type SQLWrapper } from 'drizzle-orm';
import { NO_WHATSAPP_ERROR_CODE } from '../../../shared/verification/delivery-failure.policy';
import { verifications } from '../schema';

type VerificationColumns = Record<
  | 'lastSentAt'
  | 'deliveredAt'
  | 'readAt'
  | 'status'
  | 'noWhatsappAt'
  | 'cancellationSource'
  | 'deliveryErrorCode'
  | 'metadata',
  SQLWrapper
>;

export function verificationUndeliverableSql(row: VerificationColumns) {
  return sql`(
    ${row.status} = 'no_whatsapp'
    OR ${row.noWhatsappAt} IS NOT NULL
    OR ${row.cancellationSource} IS NOT DISTINCT FROM 'merchant_no_whatsapp'
    OR ${row.deliveryErrorCode} IS NOT DISTINCT FROM ${NO_WHATSAPP_ERROR_CODE}
    OR btrim(${row.metadata}->>'providerErrorCode') IS NOT DISTINCT FROM ${NO_WHATSAPP_ERROR_CODE}
  )`;
}

export function confirmationRateEligibleSql(
  row: VerificationColumns = verifications,
) {
  return sql`(${row.lastSentAt} IS NOT NULL AND (
    ${row.deliveredAt} IS NOT NULL OR ${row.readAt} IS NOT NULL
    OR NOT ${verificationUndeliverableSql(row)}
  ))`;
}
