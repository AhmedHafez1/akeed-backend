import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database.provider';
import { customerMessages, orders } from '../schema';
import { resolveReplyText } from '../../../shared/verification/customer-reply-intent';
import {
  customerRecipientHash,
  resolveCustomerActionPayload as resolveButtonPayload,
} from '../../../shared/messaging/change-request-messaging';
import type { WhatsAppMessageDto } from '../../spokes/meta/dto/whatsapp-webhook.dto';
import { withSerializableRetry } from '../../../shared/database/serializable-retry';

export interface ReceivingNumber {
  orgId: string | null;
  connectionId: string | null;
  signupGeneration?: number;
  phoneNumberId: string;
  wabaId: string;
}

interface ReplyTarget extends Record<string, unknown> {
  id: string;
  orgId: string;
  orderId: string;
  customerPhone: string;
}

export interface MessageAdmission {
  allowed: boolean;
  retainText: boolean;
  verificationId: string | null;
  reason?: string;
  inquiryOutcome?: string;
  /** How an admitted inquiry found its order. */
  inquiryVia?: InquiryVia;
  /** The store an admitted inquiry belongs to. */
  inquiryOrgId?: string;
}

export interface InquiryPolicy {
  /** Days an unquoted message may reach back to the latest confirmation or reminder. */
  windowDays: number;
}

export type InquiryVia = 'quoted' | 'explicit' | 'own_message' | 'inferred';

interface InquirySource extends Record<string, unknown> {
  dispatchId: string;
  verificationId: string;
  orderId: string;
  orgId: string;
}

interface InquiryDecision {
  reason: string;
  via?: InquiryVia;
  source?: InquirySource;
}

const DEFAULT_POLICY: InquiryPolicy = { windowDays: 7 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Customer content is admitted before either the event store or reply handling. */
@Injectable()
export class CustomerMessagesRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async receiptReceiverMatches(
    status: Record<string, unknown>,
    phone: string,
    waba: string,
    receiver: ReceivingNumber | null,
  ): Promise<boolean> {
    const wamid = String(status.id);
    const attemptId =
      typeof status.biz_opaque_callback_data === 'string'
        ? status.biz_opaque_callback_data
        : '';
    const rows = await this.db.execute<{
      phone: string | null;
      waba: string | null;
    }>(sql`
      SELECT a.phone_number_id AS phone, a.waba_id AS waba FROM verification_sender_attempts a
        WHERE a.provider_message_id = ${wamid} OR a.id::text = ${attemptId}
      UNION ALL
      SELECT d.sender_phone_number_id, NULL
        FROM verification_message_dispatches d
        WHERE d.provider_message_id = ${wamid} AND d.sender_kind = 'akeed_system'
      UNION ALL
      SELECT d.sender_phone_number_id, c.waba_id
        FROM verification_message_dispatches d
        JOIN whatsapp_connections c ON c.id = d.sender_connection_id AND c.org_id = d.org_id
        WHERE d.provider_message_id = ${wamid} AND d.sender_kind = 'merchant_own' AND d.kind::text IN ('change_acknowledgment', 'merchant_reply')
      UNION ALL
      SELECT s.sender_phone_number_id, NULL FROM verification_service_messages s WHERE s.provider_message_id = ${wamid}
      UNION ALL
      SELECT NULL, NULL FROM verifications v WHERE v.wa_message_id = ${wamid}
        AND NOT EXISTS (SELECT 1 FROM verification_message_dispatches d WHERE d.provider_message_id = ${wamid})
        AND NOT EXISTS (SELECT 1 FROM verification_sender_attempts a WHERE a.provider_message_id = ${wamid})`);
    if (rows.length)
      return rows.some((row) =>
        row.phone === null
          ? Boolean(receiver && !receiver.orgId)
          : row.phone === phone &&
            (row.waba === null ? Boolean(receiver) : row.waba === waba),
      );
    // Legacy messages without a dispatch are accepted only on a known shared receiver.
    return Boolean(receiver);
  }

  async findQuoted(wamid: string): Promise<ReplyTarget | undefined> {
    const rows = await this.db.execute<ReplyTarget>(sql`
      SELECT v.id, v.org_id AS "orgId", v.order_id AS "orderId", o.customer_phone AS "customerPhone"
      FROM verifications v JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
      WHERE v.id IN (
        SELECT id FROM verifications WHERE wa_message_id = ${wamid}
        UNION SELECT verification_id FROM verification_message_dispatches WHERE provider_message_id = ${wamid}
        UNION SELECT d.verification_id FROM verification_sender_attempts a JOIN verification_message_dispatches d ON d.id = a.dispatch_id AND d.org_id = a.org_id WHERE a.provider_message_id = ${wamid}
        UNION SELECT verification_id FROM verification_service_messages WHERE provider_message_id = ${wamid}
      )
      LIMIT 1`);
    return rows[0];
  }

  async findReplyTargetById(id: string): Promise<ReplyTarget | undefined> {
    if (!UUID.test(id)) return undefined;
    const rows = await this.db.execute<ReplyTarget>(sql`
      SELECT v.id, v.org_id AS "orgId", v.order_id AS "orderId", o.customer_phone AS "customerPhone"
      FROM verifications v JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
      WHERE v.id = ${id} LIMIT 1`);
    return rows[0];
  }

  async admit(
    route: ReceivingNumber,
    message: WhatsAppMessageDto,
    policy: InquiryPolicy = DEFAULT_POLICY,
  ): Promise<MessageAdmission> {
    try {
      return await withSerializableRetry(() =>
        this.db.transaction((tx) =>
          new CustomerMessagesRepository(
            tx as unknown as DrizzleDB,
          ).admitLocked(route, message, policy),
        ),
      );
    } catch {
      throw new Error('customer_message_admission_failed');
    }
  }

  private async admitLocked(
    route: ReceivingNumber,
    message: WhatsAppMessageDto,
    policy: InquiryPolicy,
  ): Promise<MessageAdmission> {
    const deny = (reason: string): MessageAdmission => ({
      allowed: false,
      retainText: false,
      verificationId: null,
      reason,
    });
    const existing = message.id
      ? await this.db
          .select()
          .from(customerMessages)
          .where(eq(customerMessages.providerMessageId, message.id))
          .limit(1)
      : [];
    const saved = existing[0];
    if (
      saved &&
      (saved.redactedAt || (route.orgId && saved.orgId !== route.orgId))
    )
      return deny('redacted_or_foreign_message');
    const timestamp = Number(message.timestamp);
    if (
      Number.isFinite(timestamp) &&
      timestamp > 0 &&
      timestamp * 1000 < Date.now() - 90 * 86400_000
    )
      return deny('expired_message');
    const button = resolveButtonPayload(
      message.button?.payload ?? message.interactive?.button_reply?.id ?? '',
    );
    let target = button
      ? await this.findReplyTargetById(button.verificationId)
      : undefined;
    const quoted = message.context?.id
      ? await this.findQuoted(message.context.id)
      : undefined;
    // A foreign quote never becomes an unquoted phone match, even with a valid button.
    if (
      route.orgId &&
      ((target && target.orgId !== route.orgId) ||
        (quoted && quoted.orgId !== route.orgId))
    )
      return deny('foreign_verification');
    if (!target) target = quoted;
    if (saved?.verificationId && !target)
      target = await this.findReplyTargetById(saved.verificationId);
    if (target && !target.customerPhone) return deny('redacted_customer');
    const receivedAt =
      Number.isFinite(timestamp) &&
      timestamp > 0 &&
      timestamp * 1000 <= Date.now()
        ? new Date(timestamp * 1000).toISOString()
        : new Date().toISOString();
    // Attribution runs before any text is kept, so the shared number can find its store.
    let decision: InquiryDecision | undefined;
    if (saved) {
      if (message.text?.body) decision = { reason: 'duplicate_message' };
    } else if (message.id && message.text?.body) {
      decision = await this.attributeInquiry(
        route,
        message,
        quoted,
        receivedAt,
        policy,
      );
      if (
        decision.source &&
        ((target && target.id !== decision.source.verificationId) ||
          (route.orgId && decision.source.orgId !== route.orgId))
      )
        decision = { reason: 'attribution_conflict' };
    }
    const attribution = decision?.source;
    const orgId = route.orgId ?? target?.orgId ?? attribution?.orgId;
    if (saved && orgId !== saved.orgId) return deny('foreign_message_identity');
    const phone = normalizeCustomerPhone(message.from);
    let recentOrder = false;
    let eligibleOrderId = target?.orderId ?? attribution?.orderId;
    if (orgId && phone) {
      const recent = await this.db
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.orgId, orgId),
            inArray(orders.customerPhone, [phone, `+${phone}`]),
            sql`${orders.createdAt} >= now() - interval '30 days'`,
          ),
        )
        .limit(1);
      recentOrder = recent.length > 0;
      eligibleOrderId ??= recent[0]?.id;
    }
    if (
      !saved &&
      !target &&
      !message.context?.id &&
      !button &&
      route.orgId &&
      phone &&
      recentOrder &&
      message.text?.body &&
      resolveReplyText(message.text.body)
    ) {
      const candidates = await this.db.execute<ReplyTarget>(sql`
        SELECT v.id, v.org_id AS "orgId", v.order_id AS "orderId", o.customer_phone AS "customerPhone"
        FROM verifications v JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
        WHERE v.org_id = ${route.orgId} AND o.customer_phone IN (${phone}, ${`+${phone}`})
          AND o.created_at >= now() - interval '30 days' AND v.merchant_canceled_at IS NULL
          AND v.status IN ('pending', 'sent', 'delivered', 'read')
        LIMIT 2`);
      if (candidates.length === 1) target = candidates[0];
    }
    const retainText = Boolean(
      message.text?.body &&
      orgId &&
      (quoted || recentOrder || saved || attribution),
    );
    if (eligibleOrderId && orgId) {
      const live = await this.db
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.id, eligibleOrderId),
            eq(orders.orgId, orgId),
            sql`${orders.customerPhone} <> ''`,
          ),
        )
        .for('share');
      if (!live.length) return deny('redacted_customer');
    }
    if (retainText && message.id && orgId && !saved) {
      // Redaction keeps a content-free tombstone: a redelivery cannot resurrect it.
      await this.db
        .insert(customerMessages)
        .values({
          orgId,
          connectionId: route.connectionId,
          verificationId: target?.id ?? attribution?.verificationId ?? null,
          inquiryDispatchId: attribution?.dispatchId ?? null,
          providerMessageId: message.id,
          customerPhone: phone,
          customerUserId: message.from_user_id ?? null,
          messageType: message.type ?? 'text',
          body: message.text!.body!,
          receivedAt,
          expiresAt: new Date(
            new Date(receivedAt).getTime() + 90 * 86400_000,
          ).toISOString(),
        })
        .onConflictDoNothing({ target: customerMessages.providerMessageId });
    }
    return {
      allowed: true,
      retainText,
      verificationId: target?.id ?? null,
      ...(decision ? { inquiryOutcome: decision.reason } : {}),
      ...(attribution
        ? { inquiryVia: decision!.via, inquiryOrgId: attribution.orgId }
        : {}),
    };
  }

  /**
   * Which order a customer's text is about. Explicit references (a quoted Akeed
   * message, or a quoted earlier message of the customer's) always win and never
   * fall back to another order. Anything else goes to the latest confirmation or
   * reminder this number sent the customer within the window. On the shared
   * number, two stores in that window withhold the message.
   */
  private async attributeInquiry(
    route: ReceivingNumber,
    message: WhatsAppMessageDto,
    quoted: ReplyTarget | undefined,
    receivedAt: string,
    policy: InquiryPolicy,
  ): Promise<InquiryDecision> {
    const refuse = (reason: string): InquiryDecision => ({ reason });
    const admit = (
      via: InquiryVia,
      source: InquirySource,
    ): InquiryDecision => ({
      reason: 'inquiry_admitted',
      via,
      source,
    });
    const context = message.context?.id;
    const seconds = Number(message.timestamp);
    const body = message.text?.body?.trim();
    if (
      message.type !== 'text' ||
      !body ||
      message.button?.payload ||
      message.interactive?.button_reply?.id ||
      resolveReplyText(body)
    )
      return refuse('customer_action');
    const recipient = customerRecipientHash(message.from);
    if (
      !recipient ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      seconds * 1000 > Date.now() + 60000
    )
      return refuse('missing_identity_or_time');

    if (context && quoted) {
      const exact = await this.quotedDispatch(route, context, quoted);
      if (exact.length > 1) return refuse('ambiguous_source');
      if (exact[0]?.eligible) {
        if (!exact[0].matches) return refuse('source_mismatch');
        if (exact[0].recipient !== recipient)
          return refuse('recipient_mismatch');
        const [source] = await this.eligibleDispatches(route, recipient, {
          dispatchId: exact[0].id,
        });
        return source ? admit('quoted', source) : refuse('source_mismatch');
      }
      // Any other Akeed message names its order too, through a verified send to this customer.
      const [source] = await this.eligibleDispatches(route, recipient, {
        verificationId: quoted.id,
      });
      return source ? admit('explicit', source) : refuse('explicit_unverified');
    }

    if (context) {
      const own = await this.ownMessageTarget(route, context);
      if (own && 'foreign' in own) return refuse('foreign_own_message');
      if (own) {
        const [source] = await this.eligibleDispatches(route, recipient, {
          verificationId: own.verificationId,
        });
        return source
          ? admit('own_message', source)
          : refuse('own_message_unverified');
      }
    }

    const sources = await this.eligibleDispatches(route, recipient, {
      receivedAt,
      windowDays: policy.windowDays,
    });
    if (!sources.length) return refuse('no_recent_dispatch');
    if (Number(sources[0].stores) > 1) return refuse('ambiguous_merchant');
    return admit('inferred', sources[0]);
  }

  /** The exact dispatch a quoted WAMID names, checked against the receiving number. */
  private quotedDispatch(
    route: ReceivingNumber,
    context: string,
    quoted: ReplyTarget,
  ) {
    // One WAMID may identify both the logical dispatch and its physical attempt.
    // Different dispatches, legacy conflicts and service messages fail closed.
    return this.db.execute<{
      id: string;
      recipient: string | null;
      eligible: boolean;
      matches: boolean;
    }>(sql`
      WITH candidates AS (
        SELECT id FROM verification_message_dispatches WHERE provider_message_id = ${context}
        UNION SELECT dispatch_id FROM verification_sender_attempts WHERE provider_message_id = ${context}
      )
      SELECT d.id, d.recipient_hash AS recipient, d.kind IN ('initial','follow_up') AS eligible,
        (d.org_id = ${quoted.orgId} AND d.verification_id = ${quoted.id}
        AND d.state = 'accepted'
        AND o.is_test = false AND o.external_order_id NOT LIKE 'akeed-test-%'
        AND d.integration_id = o.integration_id
        AND d.sender_phone_number_id = ${route.phoneNumberId}
        AND NOT EXISTS (SELECT 1 FROM verifications v WHERE v.wa_message_id = ${context} AND v.id <> d.verification_id)
        AND NOT EXISTS (SELECT 1 FROM verification_service_messages s WHERE s.provider_message_id = ${context})
        AND ${
          route.orgId
            ? sql`(d.sender_kind = 'merchant_own' AND d.org_id = ${route.orgId}
            AND d.sender_connection_id = ${route.connectionId}
            AND d.sender_connection_generation = ${route.signupGeneration ?? null}
            AND c.signup_generation = d.sender_connection_generation AND c.state <> 'disconnected'
            AND c.phone_number_id = d.sender_phone_number_id AND c.waba_id = ${route.wabaId}
            AND ((a.id IS NULL AND d.provider_message_id = ${context}) OR
              (a.state = 'accepted' AND a.connection_id = c.id AND a.waba_id = c.waba_id
                AND a.phone_number_id = c.phone_number_id AND a.signup_generation = c.signup_generation)))`
            : sql`(d.sender_kind = 'akeed_system' AND d.sender_connection_id IS NULL
            AND d.provider_message_id = ${context} AND a.id IS NULL)`
        }) AS matches
      FROM candidates x JOIN verification_message_dispatches d ON d.id = x.id
      JOIN verifications v ON v.id=d.verification_id AND v.org_id=d.org_id
      JOIN orders o ON o.id=v.order_id AND o.org_id=v.org_id
      LEFT JOIN whatsapp_connections c ON c.id=d.sender_connection_id AND c.org_id=d.org_id
      LEFT JOIN verification_sender_attempts a ON a.dispatch_id=d.id AND a.org_id=d.org_id AND a.provider_message_id=${context}
      LIMIT 2`);
  }

  /**
   * The order a quoted customer message already belongs to: an earlier admitted
   * message, or the customer's own confirm or cancel answer. Foreign when that
   * message reached another store or number; undefined when it names no order.
   */
  private async ownMessageTarget(
    route: ReceivingNumber,
    context: string,
  ): Promise<{ foreign: true } | { verificationId: string } | undefined> {
    const [row] = await this.db
      .select({
        orgId: customerMessages.orgId,
        connectionId: customerMessages.connectionId,
        verificationId: customerMessages.verificationId,
      })
      .from(customerMessages)
      .where(eq(customerMessages.providerMessageId, context))
      .limit(1);
    if (row) {
      if (
        (route.orgId && row.orgId !== route.orgId) ||
        row.connectionId !== route.connectionId
      )
        return { foreign: true };
      return row.verificationId
        ? { verificationId: row.verificationId }
        : undefined;
    }
    const answers = await this.db.execute<{ id: string; orgId: string }>(sql`
      SELECT id, org_id AS "orgId" FROM verifications
      WHERE customer_action_event_id = ${context} LIMIT 2`);
    if (answers.length !== 1) return undefined;
    if (route.orgId && answers[0].orgId !== route.orgId)
      return { foreign: true };
    return { verificationId: answers[0].id };
  }

  /**
   * Successfully sent confirmations and reminders to this customer through this
   * receiving number, newest first, with the number of stores among them.
   */
  private eligibleDispatches(
    route: ReceivingNumber,
    recipient: string,
    scope:
      | { dispatchId: string }
      | { verificationId: string }
      | { receivedAt: string; windowDays: number },
  ) {
    const filter =
      'dispatchId' in scope
        ? sql`d.id = ${scope.dispatchId}`
        : 'verificationId' in scope
          ? sql`d.verification_id = ${scope.verificationId}`
          : sql`d.accepted_at > ${scope.receivedAt}::timestamptz - make_interval(days => ${scope.windowDays})
              AND d.accepted_at <= ${scope.receivedAt}::timestamptz + interval '60 seconds'`;
    const sender = route.orgId
      ? sql`d.sender_kind = 'merchant_own' AND d.org_id = ${route.orgId}
          AND d.sender_connection_id = ${route.connectionId}`
      : sql`d.sender_kind = 'akeed_system' AND d.sender_connection_id IS NULL`;
    return this.db.execute<InquirySource & { stores: number }>(sql`
      WITH eligible AS (
        SELECT d.id AS "dispatchId", d.verification_id AS "verificationId",
          v.order_id AS "orderId", d.org_id AS "orgId", d.accepted_at
        FROM verification_message_dispatches d
        JOIN verifications v ON v.id = d.verification_id AND v.org_id = d.org_id
        JOIN orders o ON o.id = v.order_id AND o.org_id = v.org_id
        WHERE d.recipient_hash = ${recipient} AND d.state = 'accepted'
          AND d.failed_at IS NULL
          AND d.kind IN ('initial','follow_up')
          AND d.template_purpose IS DISTINCT FROM 'test'
          AND d.sender_phone_number_id = ${route.phoneNumberId} AND ${sender}
          AND d.integration_id = o.integration_id AND o.customer_phone <> ''
          AND NOT o.is_test AND o.external_order_id NOT LIKE 'akeed-test-%'
          AND ${filter}
      )
      SELECT "dispatchId", "verificationId", "orderId", "orgId",
        (SELECT count(DISTINCT "orgId") FROM eligible)::int AS stores
      FROM eligible ORDER BY accepted_at DESC NULLS LAST, "dispatchId" DESC LIMIT 1`);
  }

  async purge(): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < 10; batch++) {
      const rows = await this.db.execute(sql`
        DELETE FROM customer_messages WHERE id IN (
          SELECT id FROM customer_messages WHERE expires_at <= now() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
        ) RETURNING id`);
      deleted += rows.length;
      if (rows.length < 500) break;
    }
    // The merchant's replies are kept exactly as long.
    for (let batch = 0; batch < 10; batch++) {
      const rows = await this.db.execute(sql`
        DELETE FROM customer_message_replies WHERE id IN (
          SELECT id FROM customer_message_replies WHERE expires_at <= now() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
        ) RETURNING id`);
      deleted += rows.length;
      if (rows.length < 500) break;
    }
    return deleted;
  }
}

export function normalizeCustomerPhone(
  value: string | undefined,
): string | null {
  if (!value || !/^\+?[0-9 ()-]{6,32}$/.test(value)) return null;
  const digits = value.replace(/[^0-9]/g, '');
  return digits.length >= 6 && digits.length <= 15 ? digits : null;
}
