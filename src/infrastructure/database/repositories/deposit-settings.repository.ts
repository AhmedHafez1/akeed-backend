import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { integrationDepositSettings } from '../schema';
import {
  DEFAULT_DEPOSIT_SETTINGS,
  DEPOSIT_OVERDUE_HOURS,
  type DepositOverdueHours,
  type DepositSettings,
} from '../../../shared/deposits/deposit.types';

export type DepositSettingsRow = typeof integrationDepositSettings.$inferSelect;

/** A stored row as settings; absent, the defaults (switched off). */
export function depositSettingsFromRow(
  row: Pick<
    DepositSettingsRow,
    | 'enabled'
    | 'amountType'
    | 'amountValue'
    | 'minimumOrderTotalMinor'
    | 'accountHolderName'
    | 'instapayUrl'
    | 'walletNumber'
    | 'note'
    | 'overdueHours'
    | 'sendReplies'
    | 'autoCancelUnpaid'
    | 'autoCancelRestock'
    | 'autoCancelNotifyCustomer'
    | 'discountOrder'
  > | null,
): DepositSettings {
  if (!row) return { ...DEFAULT_DEPOSIT_SETTINGS };
  return {
    enabled: row.enabled,
    amountType: row.amountType ?? null,
    amountValue: row.amountValue ?? null,
    minimumOrderTotalMinor: row.minimumOrderTotalMinor ?? null,
    accountHolderName: row.accountHolderName ?? null,
    instapayUrl: row.instapayUrl ?? null,
    walletNumber: row.walletNumber ?? null,
    note: row.note ?? null,
    overdueHours: (DEPOSIT_OVERDUE_HOURS as readonly number[]).includes(
      row.overdueHours,
    )
      ? (row.overdueHours as DepositOverdueHours)
      : DEFAULT_DEPOSIT_SETTINGS.overdueHours,
    sendReplies: row.sendReplies,
    autoCancelUnpaid: row.autoCancelUnpaid,
    autoCancelRestock: row.autoCancelRestock,
    autoCancelNotifyCustomer: row.autoCancelNotifyCustomer,
    discountOrder: row.discountOrder,
  };
}

/** A store's deposit settings. Every query is scoped to the organization. */
@Injectable()
export class DepositSettingsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async find(orgId: string, integrationId: string): Promise<DepositSettings> {
    const [row] = await this.db
      .select()
      .from(integrationDepositSettings)
      .where(
        and(
          eq(integrationDepositSettings.orgId, orgId),
          eq(integrationDepositSettings.integrationId, integrationId),
        ),
      )
      .limit(1);
    return depositSettingsFromRow(row ?? null);
  }

  async save(
    orgId: string,
    integrationId: string,
    settings: DepositSettings,
    userId: string | null,
  ): Promise<void> {
    const values = {
      enabled: settings.enabled,
      amountType: settings.amountType,
      amountValue: settings.amountValue,
      minimumOrderTotalMinor: settings.minimumOrderTotalMinor,
      accountHolderName: settings.accountHolderName,
      instapayUrl: settings.instapayUrl,
      walletNumber: settings.walletNumber,
      note: settings.note,
      overdueHours: settings.overdueHours,
      sendReplies: settings.sendReplies,
      autoCancelUnpaid: settings.autoCancelUnpaid,
      autoCancelRestock: settings.autoCancelRestock,
      autoCancelNotifyCustomer: settings.autoCancelNotifyCustomer,
      discountOrder: settings.discountOrder,
      updatedBy: userId,
    };
    await this.db
      .insert(integrationDepositSettings)
      .values({ integrationId, orgId, ...values })
      .onConflictDoUpdate({
        target: integrationDepositSettings.integrationId,
        set: {
          ...values,
          autoCancelRevision: sql`${integrationDepositSettings.autoCancelRevision} + CASE WHEN ${integrationDepositSettings.autoCancelUnpaid} IS DISTINCT FROM ${values.autoCancelUnpaid} THEN 1 ELSE 0 END`,
          updatedAt: sql`now()`,
        },
        // The key is the store; the org check keeps another tenant's id inert.
        setWhere: eq(integrationDepositSettings.orgId, orgId),
      });
  }
}
