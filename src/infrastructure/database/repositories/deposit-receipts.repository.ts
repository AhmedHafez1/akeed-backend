import { Inject, Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  DEPOSIT_RECEIPT_RETENTION_MS,
  type DepositReceiptInput,
  type DepositReceiptReceiver,
  type DepositReceiptState,
} from '../../../shared/deposits/deposit-handoff';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import type { Transaction } from './verification-deposits.repository';

export type DepositReceiptWork = {
  id: string;
  org_id: string;
  deposit_id: string;
  media_id: string;
  declared_size: number | null;
  attempts: number;
  sender_phone_number_id: string;
  sender_connection_id: string | null;
  sender_connection_generation: number | null;
};

type Candidate = {
  id: string;
  org_id: string;
  order_id: string;
  dispatch_id: string;
  state: string;
  quoted: boolean;
  late: boolean;
};

@Injectable()
export class DepositReceiptsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async admit(
    receiver: DepositReceiptReceiver,
    input: DepositReceiptInput,
    tx?: DrizzleDB,
  ) {
    const work = (db: DrizzleDB | Transaction) =>
      this.admitInTransaction(db, receiver, input);
    return tx ? work(tx) : this.db.transaction(work);
  }

  private async admitInTransaction(
    db: DrizzleDB | Transaction,
    receiver: DepositReceiptReceiver,
    input: DepositReceiptInput,
  ): Promise<'matched' | 'prompt' | 'ignored'> {
    const phone = input.from.replace(/^\+/, '');
    if (!/^\d{7,16}$/.test(phone)) return 'ignored';
    const quote = input.quotedMessageId ?? null;
    const candidates = await db.execute<Candidate>(sql`
      SELECT d.id, d.org_id, d.order_id, d.state, vm.id AS dispatch_id,
        coalesce(vm.provider_message_id = ${quote}, false) AS quoted,
        d.state = 'voided' AS late
      FROM verification_deposits d
      JOIN verification_message_dispatches vm ON vm.id = coalesce(d.request_dispatch_id, (
        SELECT s.dispatch_id FROM verification_service_messages s
        WHERE s.verification_id = d.verification_id AND s.org_id = d.org_id
          AND s.kind = 'deposit_request' AND s.confirmation_cycle = d.confirmation_cycle LIMIT 1
      ))
        AND vm.org_id = d.org_id AND vm.integration_id = d.integration_id
        AND vm.verification_id = d.verification_id AND vm.kind::text = 'deposit_request'
      JOIN orders o ON o.id = d.order_id AND o.org_id = d.org_id
      JOIN integrations i ON i.id = d.integration_id AND i.org_id = d.org_id
      JOIN verifications v ON v.id = d.verification_id AND v.org_id = d.org_id
      WHERE o.customer_phone IN (${phone}, ${'+' + phone})
        AND i.is_active IS TRUE
        AND vm.sender_phone_number_id = ${receiver.phoneNumberId}
        AND vm.sender_connection_id IS NOT DISTINCT FROM ${receiver.connectionId}::uuid
        AND (${receiver.orgId}::uuid IS NULL OR
          (d.org_id = ${receiver.orgId}::uuid
           AND vm.sender_connection_generation = ${receiver.signupGeneration ?? null}))
        AND (
          (v.status = 'awaiting_deposit' AND d.confirmation_cycle = v.confirmation_cycle
           AND (d.state IN ('requested', 'receipt_rejected')
             OR (d.state IN ('pending','request_failed') AND vm.provider_message_id = ${quote})))
          OR (d.state = 'voided' AND d.void_reason = 'order_canceled' AND d.cancel_source = 'automatic'
              AND d.canceled_at > now() - interval '30 days')
        )
      ORDER BY (vm.provider_message_id = ${quote}) DESC NULLS LAST, d.created_at DESC
      LIMIT 3
    `);
    const boundQuote = candidates.find((row) => row.quoted);
    const quoteMatchesAnotherRequest =
      quote &&
      !boundQuote &&
      (
        await db.execute(sql`
      SELECT 1 FROM verification_message_dispatches
      WHERE provider_message_id = ${quote} AND kind::text = 'deposit_request'
      LIMIT 1`)
      ).length > 0;
    const candidate =
      boundQuote ??
      (candidates.length === 1 &&
      !candidates[0].late &&
      !quoteMatchesAnotherRequest
        ? candidates[0]
        : undefined);
    const expires = Date.parse(input.receivedAt) + DEPOSIT_RECEIPT_RETENTION_MS;
    if (!candidate) return candidates.length ? 'prompt' : 'ignored';
    if (!Number.isFinite(expires) || expires <= Date.now()) return 'ignored';

    // GDPR redaction locks this row before scrubbing the phone and receipts.
    const order = await db.execute(sql`
      SELECT 1 FROM orders WHERE id = ${candidate.order_id} AND org_id = ${candidate.org_id}
      AND customer_phone IN (${phone}, ${'+' + phone}) FOR UPDATE
    `);
    if (!order.length) return 'ignored';
    const [locked] = await db.execute<{
      state: string;
      cancel_operation_id: string | null;
      cancel_claimed_at: string | null;
      cancel_source: string | null;
    }>(sql`
      SELECT state, cancel_operation_id, cancel_claimed_at, cancel_source FROM verification_deposits
      WHERE id = ${candidate.id} AND org_id = ${candidate.org_id} FOR UPDATE
    `);
    if (
      !locked ||
      (locked.state !== candidate.state &&
        !(
          candidate.quoted &&
          locked.state === 'voided' &&
          locked.cancel_source === 'automatic'
        ))
    )
      return 'ignored';
    // Until dispatch is fenced, a matched receipt wins over an automatic claim.
    const interrupt =
      locked.cancel_source === 'automatic' &&
      !locked.cancel_operation_id &&
      !!locked.cancel_claimed_at;
    if (locked.cancel_claimed_at && !interrupt && !candidate.quoted)
      return 'prompt';

    const inserted = await db.execute(sql`
      INSERT INTO verification_deposit_receipts
        (org_id, deposit_id, provider_message_id, media_id, declared_mime,
         declared_size, received_at, expires_at)
      VALUES (${candidate.org_id}, ${candidate.id}, ${input.messageId},
        ${input.mediaId}, ${input.mime ?? null}, ${input.size ?? null},
        ${input.receivedAt}, ${new Date(expires).toISOString()})
      ON CONFLICT (provider_message_id) DO NOTHING RETURNING id
    `);
    if (inserted.length) {
      await db.execute(sql`
        UPDATE verification_deposits
        SET cancel_claimed_at = CASE WHEN ${interrupt} THEN NULL ELSE cancel_claimed_at END,
            cancel_source = CASE WHEN ${interrupt} THEN NULL ELSE cancel_source END,
            last_receipt_at = greatest(last_receipt_at, ${input.receivedAt}::timestamptz),
            request_dispatch_id = coalesce(request_dispatch_id, ${candidate.dispatch_id}),
            refund_reviewed_at = CASE WHEN canceled_at IS NOT NULL THEN NULL ELSE refund_reviewed_at END,
            revision = revision + 1, updated_at = now(),
            requested_at = coalesce(requested_at, CASE WHEN state IN ('pending','request_failed') THEN now() END),
            state = CASE WHEN state IN ('pending','request_failed') THEN 'requested' ELSE state END,
            reason_code = NULL
        WHERE id = ${candidate.id} AND org_id = ${candidate.org_id}
      `);
    }
    return 'matched';
  }

  async claimPrompt(
    receiver: DepositReceiptReceiver,
    from: string,
    key: string,
  ) {
    const hash = createHmac('sha256', key)
      .update(receiver.phoneNumberId)
      .update('\0')
      .update(from.replace(/^\+/, ''))
      .digest('hex');
    const claims = await this.db.execute(sql`
      INSERT INTO deposit_receipt_routing_prompts (conversation_hash, prompted_at)
      VALUES (${hash}, now())
      ON CONFLICT (conversation_hash) DO UPDATE SET prompted_at = now()
      WHERE deposit_receipt_routing_prompts.prompted_at < now() - interval '24 hours'
      RETURNING conversation_hash
    `);
    return claims.length > 0;
  }

  async due() {
    return this.db.execute<{ id: string; attempt: number }>(sql`
      SELECT id, attempts + 1 AS attempt
      FROM verification_deposit_receipts WHERE state = 'pending'
        AND expires_at > now() AND next_attempt_at <= now()
      ORDER BY next_attempt_at LIMIT 100
    `);
  }

  async claim(id: string): Promise<DepositReceiptWork | undefined> {
    const [receipt] = await this.db.execute<DepositReceiptWork>(sql`
      UPDATE verification_deposit_receipts r
      SET attempts = attempts + 1, next_attempt_at = now() + interval '3 minutes'
      FROM verification_deposits d, verification_message_dispatches vm, integrations i
      WHERE r.id = ${id} AND r.state = 'pending' AND r.expires_at > now()
        AND r.next_attempt_at <= now() AND d.id = r.deposit_id AND d.org_id = r.org_id
        AND vm.id = d.request_dispatch_id AND vm.org_id = d.org_id
        AND i.id = d.integration_id AND i.org_id = d.org_id AND i.is_active IS TRUE
      RETURNING r.*, vm.sender_phone_number_id, vm.sender_connection_id,
        vm.sender_connection_generation::integer
    `);
    return receipt;
  }

  async saved(
    receipt: DepositReceiptWork,
    contentType: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [current] = await tx.execute<{ id: string }>(sql`
        SELECT id FROM verification_deposits
        WHERE id = ${receipt.deposit_id} AND org_id = ${receipt.org_id} FOR UPDATE
      `);
      if (!current) return false;
      const [saved] = await tx.execute<{ received_at: Date }>(sql`
        UPDATE verification_deposit_receipts
        SET state = 'saved', content_type = ${contentType}, media_id = NULL,
          declared_mime = NULL, declared_size = NULL, ack_pending = true
        WHERE id = ${receipt.id} AND org_id = ${receipt.org_id}
          AND state = 'pending' AND attempts = ${receipt.attempts} AND expires_at > now()
        RETURNING received_at
      `);
      if (!saved) return false;
      await tx.execute(sql`
        UPDATE verification_deposits
        SET state = CASE WHEN state IN ('requested','receipt_rejected') THEN 'receipt_received' ELSE state END,
          first_receipt_at = least(first_receipt_at, ${new Date(saved.received_at).toISOString()}::timestamptz),
          overdue_at = CASE WHEN state IN ('requested','receipt_rejected') THEN NULL ELSE overdue_at END,
          due_at = CASE WHEN state IN ('requested','receipt_rejected') THEN NULL ELSE due_at END,
          desired_store_tag = CASE WHEN state IN ('requested','receipt_rejected','receipt_received') THEN 'receipt_to_review' ELSE desired_store_tag END,
          store_sync_state = 'pending', next_sync_at = now(), sync_attempts = 0,
          revision = revision + 1, updated_at = now()
        WHERE id = ${receipt.deposit_id} AND org_id = ${receipt.org_id}
      `);
      return true;
    });
  }

  async failed(
    receipt: DepositReceiptWork,
    code: string,
    delayMs: number | null,
  ) {
    await this.db.execute(sql`
      UPDATE verification_deposit_receipts
      SET failure_code = ${code},
        state = CASE WHEN ${delayMs}::integer IS NULL THEN 'failed' ELSE 'pending' END,
        media_id = CASE WHEN ${delayMs}::integer IS NULL THEN NULL ELSE media_id END,
        next_attempt_at = now() + coalesce(${delayMs}::integer, 0) * interval '1 millisecond'
      WHERE id = ${receipt.id} AND org_id = ${receipt.org_id}
        AND state = 'pending' AND attempts = ${receipt.attempts}
    `);
  }

  async latest(orgId: string, depositId: string) {
    const [latest] = await this.db.execute<{
      id: string;
      state: DepositReceiptState;
      content_type: string | null;
      expires_at: string | Date;
      failure_code: string | null;
      received_at: string | Date;
    }>(sql`
      SELECT id, state, content_type, expires_at, failure_code, received_at
      FROM verification_deposit_receipts WHERE org_id = ${orgId} AND deposit_id = ${depositId}
      ORDER BY received_at DESC, id DESC LIMIT 1
    `);
    if (
      latest &&
      new Date(latest.expires_at).getTime() <= Date.now() &&
      latest.state !== 'redacted'
    )
      return { ...latest, state: 'expired' as const };
    return latest;
  }

  async expire() {
    await this.db.execute(sql`
      UPDATE verification_deposit_receipts SET state = 'expired', media_id = NULL,
        provider_message_id = NULL, declared_mime = NULL, declared_size = NULL, ack_pending = false
      WHERE id IN (SELECT id FROM verification_deposit_receipts
        WHERE expires_at <= now() AND state IN ('pending','saved','failed')
        ORDER BY expires_at LIMIT 100)
    `);
    await this.db.execute(sql`DELETE FROM deposit_receipt_routing_prompts
      WHERE prompted_at < now() - interval '2 days'`);
  }

  async deletions() {
    return this.db.execute<{ receipt_id: string }>(sql`
      SELECT receipt_id FROM verification_deposit_receipt_deletions WHERE next_attempt_at <= now()
      ORDER BY next_attempt_at LIMIT 100
    `);
  }

  async finishDeletion(id: string, succeeded: boolean) {
    if (succeeded) {
      await this.db.execute(
        sql`DELETE FROM verification_deposit_receipt_deletions WHERE receipt_id = ${id}`,
      );
    } else {
      await this.db.execute(sql`
        UPDATE verification_deposit_receipt_deletions SET next_attempt_at = now() + interval '5 minutes'
        WHERE receipt_id = ${id}
      `);
    }
  }

  async queueDeletion(id: string) {
    await this.db.execute(sql`
      INSERT INTO verification_deposit_receipt_deletions (receipt_id)
      SELECT ${id} WHERE NOT EXISTS (SELECT 1 FROM verification_deposit_receipts active
        WHERE active.id = ${id} AND active.state IN ('pending','saved') AND active.expires_at > now())
      ON CONFLICT (receipt_id) DO UPDATE SET next_attempt_at = now()
    `);
  }
}
