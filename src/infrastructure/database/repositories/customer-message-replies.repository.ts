import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import {
  customerMessageReplies,
  verificationMessageDispatches,
} from '../schema';

export type CustomerMessageReplyRecord =
  typeof customerMessageReplies.$inferSelect;

/** A reply with the delivery facts of its dispatch. */
export type CustomerMessageReplyView = CustomerMessageReplyRecord & {
  dispatchState: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
};

/** Merchant replies to customer messages. Every query is scoped by store. */
@Injectable()
export class CustomerMessageRepliesRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findByKey(
    orgId: string,
    idempotencyKey: string,
  ): Promise<CustomerMessageReplyView | null> {
    const [row] = await this.viewQuery().where(
      and(
        eq(customerMessageReplies.orgId, orgId),
        eq(customerMessageReplies.idempotencyKey, idempotencyKey),
      ),
    );
    return row ?? null;
  }

  async findById(
    orgId: string,
    id: string,
  ): Promise<CustomerMessageReplyView | null> {
    const [row] = await this.viewQuery().where(
      and(
        eq(customerMessageReplies.orgId, orgId),
        eq(customerMessageReplies.id, id),
      ),
    );
    return row ?? null;
  }

  /** Replies an order has kept since a moment, for the daily limit. */
  async countSince(
    orgId: string,
    verificationId: string,
    since: string,
  ): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(customerMessageReplies)
      .where(
        and(
          eq(customerMessageReplies.orgId, orgId),
          eq(customerMessageReplies.verificationId, verificationId),
          gt(customerMessageReplies.createdAt, since),
        ),
      );
    return row?.count ?? 0;
  }

  /** Records a reply about to be sent, or nothing when its key is taken. */
  async create(input: {
    orgId: string;
    verificationId: string;
    authorUserId: string | null;
    idempotencyKey: string;
    connectionId: string | null;
    customerPhone: string;
    body: string;
    expiresAt: string;
  }): Promise<CustomerMessageReplyRecord | null> {
    const [row] = await this.db
      .insert(customerMessageReplies)
      .values({ ...input, state: 'sending' })
      .onConflictDoNothing({
        target: [
          customerMessageReplies.orgId,
          customerMessageReplies.idempotencyKey,
        ],
      })
      .returning();
    return row ?? null;
  }

  async attachDispatch(
    orgId: string,
    id: string,
    dispatchId: string,
  ): Promise<void> {
    await this.db
      .update(customerMessageReplies)
      .set({ dispatchId })
      .where(
        and(
          eq(customerMessageReplies.orgId, orgId),
          eq(customerMessageReplies.id, id),
        ),
      );
  }

  async markSent(orgId: string, id: string, sentAt: string): Promise<void> {
    await this.db
      .update(customerMessageReplies)
      .set({ state: 'sent', sentAt })
      .where(
        and(
          eq(customerMessageReplies.orgId, orgId),
          eq(customerMessageReplies.id, id),
        ),
      );
  }

  /** Forgets a reply that was not sent, so the merchant can send it again. */
  async discard(orgId: string, id: string): Promise<void> {
    await this.db
      .delete(customerMessageReplies)
      .where(
        and(
          eq(customerMessageReplies.orgId, orgId),
          eq(customerMessageReplies.id, id),
          eq(customerMessageReplies.state, 'sending'),
        ),
      );
  }

  private viewQuery() {
    return this.db
      .select({
        id: customerMessageReplies.id,
        orgId: customerMessageReplies.orgId,
        verificationId: customerMessageReplies.verificationId,
        authorUserId: customerMessageReplies.authorUserId,
        idempotencyKey: customerMessageReplies.idempotencyKey,
        connectionId: customerMessageReplies.connectionId,
        customerPhone: customerMessageReplies.customerPhone,
        body: customerMessageReplies.body,
        state: customerMessageReplies.state,
        dispatchId: customerMessageReplies.dispatchId,
        createdAt: customerMessageReplies.createdAt,
        sentAt: customerMessageReplies.sentAt,
        expiresAt: customerMessageReplies.expiresAt,
        redactedAt: customerMessageReplies.redactedAt,
        dispatchState: verificationMessageDispatches.state,
        deliveredAt: verificationMessageDispatches.deliveredAt,
        readAt: verificationMessageDispatches.readAt,
        failedAt: verificationMessageDispatches.failedAt,
      })
      .from(customerMessageReplies)
      .leftJoin(
        verificationMessageDispatches,
        and(
          eq(
            verificationMessageDispatches.id,
            customerMessageReplies.dispatchId,
          ),
          eq(verificationMessageDispatches.orgId, customerMessageReplies.orgId),
        ),
      );
  }
}
