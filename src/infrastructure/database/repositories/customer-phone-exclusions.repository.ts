import { Inject, Injectable } from '@nestjs/common';
import { and, asc, gt, isNotNull, or, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { customerPhoneExclusions, integrations } from '../schema';

export type CustomerPhoneExclusionSource =
  | 'merchant_whatsapp_phone'
  | 'shop_phone';

export interface IntegrationPhones {
  id: string;
  merchantWhatsappPhone: string | null;
  shopPhone: string | null;
}

export interface CustomerPhoneExclusion {
  phoneHash: string;
  source: CustomerPhoneExclusionSource;
}

/**
 * Merchants' own numbers, kept only as hashes. Rows are added or refreshed,
 * never removed, so a number a merchant used once stays excluded.
 */
@Injectable()
export class CustomerPhoneExclusionsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** The next page of integrations with a phone, in id order after `afterId`. */
  listIntegrationPhones(
    afterId: string | null,
    limit: number,
  ): Promise<IntegrationPhones[]> {
    const hasPhone = or(
      isNotNull(integrations.merchantWhatsappPhone),
      isNotNull(integrations.shopPhone),
    );
    return this.db
      .select({
        id: integrations.id,
        merchantWhatsappPhone: integrations.merchantWhatsappPhone,
        shopPhone: integrations.shopPhone,
      })
      .from(integrations)
      .where(afterId ? and(gt(integrations.id, afterId), hasPhone) : hasPhone)
      .orderBy(asc(integrations.id))
      .limit(limit);
  }

  /**
   * Adds new hashes and marks known ones as seen again; a known hash keeps
   * its first source and first-seen time. Hashes must be distinct.
   */
  async upsert(rows: CustomerPhoneExclusion[]): Promise<number> {
    if (rows.length === 0) return 0;
    const written = await this.db
      .insert(customerPhoneExclusions)
      .values(rows)
      .onConflictDoUpdate({
        target: customerPhoneExclusions.phoneHash,
        set: { refreshedAt: sql`now()` },
      })
      .returning({ phoneHash: customerPhoneExclusions.phoneHash });
    return written.length;
  }
}
