import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { merchantAppOpenDays } from '../schema';

/** Hours between two writes of the same store's open on one day. */
const REWRITE_AFTER = sql`interval '1 hour'`;

@Injectable()
export class MerchantAppOpensRepository {
  constructor(
    @Inject(DRIZZLE)
    private readonly db: DrizzleDB,
  ) {}

  /**
   * Records that the merchant opened Akeed: one row per store and UTC day,
   * whose time moves forward at most once an hour.
   */
  async recordOpen(params: {
    orgId: string;
    integrationId: string;
    openedAt: string;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO ${merchantAppOpenDays} ("integration_id", "org_id", "day", "last_opened_at")
      VALUES (
        ${params.integrationId},
        ${params.orgId},
        (${params.openedAt}::timestamptz AT TIME ZONE 'UTC')::date,
        ${params.openedAt}::timestamptz
      )
      ON CONFLICT ("integration_id", "day") DO UPDATE
        SET "last_opened_at" = EXCLUDED."last_opened_at"
        WHERE ${merchantAppOpenDays.lastOpenedAt} < EXCLUDED."last_opened_at" - ${REWRITE_AFTER}
    `);
  }
}
