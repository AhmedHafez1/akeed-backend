import { Inject, Injectable } from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { and, eq } from 'drizzle-orm';
import * as schema from '../index';
import { DRIZZLE } from '../database.provider';
import {
  integrationMonthlyUsage,
  shopifyOverageAuthorizations,
} from '../schema';

export type ShopifyOverageAuthorization =
  typeof shopifyOverageAuthorizations.$inferSelect;

interface StoreScope {
  integrationId: string;
  orgId: string;
}

/**
 * A merchant's extra-message switch, cap and consent, one row per store.
 * Every read and write names both the store and its organization; the row's
 * foreign key ties the pair to the store, so a row can never belong to
 * another organization's store.
 */
@Injectable()
export class ShopifyOverageAuthorizationsRepository {
  constructor(@Inject(DRIZZLE) private db: PostgresJsDatabase<typeof schema>) {}

  async find(scope: StoreScope): Promise<ShopifyOverageAuthorization | null> {
    const [row] = await this.db
      .select()
      .from(shopifyOverageAuthorizations)
      .where(this.scoped(scope));
    return row ?? null;
  }

  /** Extra messages counted in one Akeed period, reserved or settled. */
  async periodUsage(
    scope: StoreScope,
    periodStart: string,
  ): Promise<{ consumed: number; micros: number }> {
    const [row] = await this.db
      .select({
        consumed: integrationMonthlyUsage.overageConsumed,
        micros: integrationMonthlyUsage.overageMicros,
      })
      .from(integrationMonthlyUsage)
      .where(
        and(
          eq(integrationMonthlyUsage.integrationId, scope.integrationId),
          eq(integrationMonthlyUsage.orgId, scope.orgId),
          eq(integrationMonthlyUsage.periodStart, periodStart),
        ),
      );
    return row ?? { consumed: 0, micros: 0 };
  }

  /**
   * Switches extra messages on, or saves a new cap, recording the rate and
   * cap the member agreed to and when.
   */
  async enable(
    scope: StoreScope,
    consent: {
      capMicros: number;
      rateMicros: number;
      userId: string;
      at: string;
    },
  ): Promise<void> {
    const values = {
      status: 'on' as const,
      capMicros: consent.capMicros,
      consentedRateMicros: consent.rateMicros,
      consentedAt: consent.at,
      consentedByUserId: consent.userId,
      disabledAt: null,
      disabledByUserId: null,
      updatedAt: consent.at,
    };
    await this.db
      .insert(shopifyOverageAuthorizations)
      .values({ ...scope, ...values, createdAt: consent.at })
      .onConflictDoUpdate({
        target: shopifyOverageAuthorizations.integrationId,
        set: values,
        setWhere: eq(shopifyOverageAuthorizations.orgId, scope.orgId),
      });
  }

  /** Switches extra messages off; the cap and last consent are kept. */
  async disable(
    scope: StoreScope,
    actor: { userId: string; at: string },
  ): Promise<void> {
    await this.db
      .update(shopifyOverageAuthorizations)
      .set({
        status: 'off',
        disabledAt: actor.at,
        disabledByUserId: actor.userId,
        updatedAt: actor.at,
      })
      .where(
        and(this.scoped(scope), eq(shopifyOverageAuthorizations.status, 'on')),
      );
  }

  /** Remembers that the merchant set the offer aside ("Maybe later"). */
  async dismissPrompt(scope: StoreScope, at: string): Promise<void> {
    await this.db
      .insert(shopifyOverageAuthorizations)
      .values({ ...scope, promptDismissedAt: at, createdAt: at, updatedAt: at })
      .onConflictDoUpdate({
        target: shopifyOverageAuthorizations.integrationId,
        set: { promptDismissedAt: at, updatedAt: at },
        setWhere: eq(shopifyOverageAuthorizations.orgId, scope.orgId),
      });
  }

  private scoped(scope: StoreScope) {
    return and(
      eq(shopifyOverageAuthorizations.integrationId, scope.integrationId),
      eq(shopifyOverageAuthorizations.orgId, scope.orgId),
    );
  }
}
