import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, lte } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import * as schema from '../schema';
import { isSyntheticOrder } from '../../../shared/commerce/synthetic-order';

const {
  integrations,
  orders,
  verificationCustomerCancellations: cancellations,
} = schema;
type Db = DrizzleDB;
type Writer = Pick<Db, 'select' | 'insert'>;
export type CustomerCancellationRow = typeof cancellations.$inferSelect;

/** Called while accepting the customer reply, under its verification lock. */
export async function queueCustomerCancellationInTx(
  tx: Writer,
  verification: { id: string; orgId: string; orderId: string },
): Promise<void> {
  const [source] = await tx
    .select({
      order: {
        id: orders.id,
        isTest: orders.isTest,
        externalOrderId: orders.externalOrderId,
      },
      integration: {
        id: integrations.id,
        customerCancellationRevision: integrations.customerCancellationRevision,
      },
    })
    .from(orders)
    .innerJoin(
      integrations,
      and(
        eq(integrations.id, orders.integrationId),
        eq(integrations.orgId, orders.orgId),
      ),
    )
    .where(
      and(
        eq(orders.id, verification.orderId),
        eq(orders.orgId, verification.orgId),
        eq(integrations.platformType, 'shopify'),
        eq(integrations.isActive, true),
        eq(integrations.customerCancellationMode, 'cancel_in_shopify'),
      ),
    )
    .for('update', { of: integrations });
  if (!source || isSyntheticOrder(source.order)) return;
  await tx
    .insert(cancellations)
    .values({
      orgId: verification.orgId,
      verificationId: verification.id,
      orderId: source.order.id,
      integrationId: source.integration.id,
      revision: source.integration.customerCancellationRevision,
    })
    .onConflictDoNothing({ target: cancellations.orderId });
}

@Injectable()
export class CustomerCancellationsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  async findById(id: string) {
    const [row] = await this.db
      .select({
        row: cancellations,
        externalOrderId: orders.externalOrderId,
        mode: integrations.customerCancellationMode,
        revision: integrations.customerCancellationRevision,
      })
      .from(cancellations)
      .innerJoin(
        orders,
        and(
          eq(orders.id, cancellations.orderId),
          eq(orders.orgId, cancellations.orgId),
          eq(orders.integrationId, cancellations.integrationId),
        ),
      )
      .innerJoin(
        integrations,
        and(
          eq(integrations.id, cancellations.integrationId),
          eq(integrations.orgId, cancellations.orgId),
          eq(integrations.platformType, 'shopify'),
        ),
      )
      .where(eq(cancellations.id, id));
    return (
      row && {
        ...row.row,
        externalOrderId: row.externalOrderId,
        optedIn:
          row.mode === 'cancel_in_shopify' && row.revision === row.row.revision,
      }
    );
  }

  async findByVerificationIds(
    orgId: string,
    ids: string[],
  ): Promise<CustomerCancellationRow[]> {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(cancellations)
      .where(
        and(
          eq(cancellations.orgId, orgId),
          inArray(cancellations.verificationId, ids),
        ),
      );
  }

  async listDue(now: string) {
    return this.db
      .select()
      .from(cancellations)
      .where(
        and(
          inArray(cancellations.status, ['queued', 'submitted']),
          lte(cancellations.nextCheckAt, now),
        ),
      )
      .orderBy(cancellations.nextCheckAt)
      .limit(200);
  }

  async startSubmission(
    row: CustomerCancellationRow,
    now: string,
    nextCheckAt: string,
  ) {
    return this.db.transaction(async (tx) => {
      const [source] = await tx
        .select({
          mode: integrations.customerCancellationMode,
          revision: integrations.customerCancellationRevision,
          active: integrations.isActive,
        })
        .from(integrations)
        .where(
          and(
            eq(integrations.id, row.integrationId),
            eq(integrations.orgId, row.orgId),
            eq(integrations.platformType, 'shopify'),
          ),
        )
        .for('update');
      if (!source?.active) {
        await tx
          .update(cancellations)
          .set({ status: 'failed', reason: 'connection_incomplete' })
          .where(this.current(row));
        return false;
      }
      if (
        source.mode !== 'cancel_in_shopify' ||
        source.revision !== row.revision
      ) {
        await tx
          .update(cancellations)
          .set({ status: 'stopped', reason: 'setting_changed' })
          .where(this.current(row));
        return false;
      }
      const changed = await tx
        .update(cancellations)
        .set({ status: 'submitted', submittedAt: now, nextCheckAt })
        .where(this.current(row))
        .returning({ id: cancellations.id });
      return changed.length > 0;
    });
  }

  async advance(
    row: CustomerCancellationRow,
    changes: Partial<
      Pick<CustomerCancellationRow, 'status' | 'reason' | 'nextCheckAt'>
    >,
  ) {
    const [saved] = await this.db
      .update(cancellations)
      .set(changes)
      .where(this.current(row))
      .returning();
    return saved;
  }

  private current(row: CustomerCancellationRow) {
    return and(
      eq(cancellations.id, row.id),
      eq(cancellations.orgId, row.orgId),
      eq(cancellations.status, row.status),
      eq(cancellations.nextCheckAt, row.nextCheckAt),
    );
  }
}
