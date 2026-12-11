import type { ResolvedSender } from './sender-resolver.port';
import type { MerchantAttemptContext } from './sender-recovery.port';
import type { MerchantReplySender } from '../messaging/merchant-reply-sender';

export interface MerchantFreeFormSender extends MerchantReplySender {
  kind: 'merchant_own';
  orgId: string;
  serviceMessageId: string;
}
import type {
  SelectedCodTemplate,
  SentTemplateIdentity,
} from '../messaging/cod-template-selector';
import type { OrderDetailValues } from '../messaging/order-detail-values';

export const MESSAGING_PORT = Symbol('MESSAGING_PORT');

/**
 * Whether this deployment holds the shared Akeed sender's credentials. It is
 * read from configuration: no provider call, and no claim about delivery,
 * template approval or number quality.
 */
export interface MessagingSenderStatus {
  sender: 'akeed_shared';
  status: 'configured' | 'not_configured' | 'unknown';
}

export interface DepositMediaRequest {
  mediaId: string;
  orgId: string;
  phoneNumberId: string;
  connectionId: string | null;
  signupGeneration: number | null;
}

export class DepositMediaError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

export interface MessagingPort {
  downloadDepositMedia?(request: DepositMediaRequest): Promise<Buffer>;
  /** Optional: an adapter that cannot tell is reported as `unknown`. */
  getSenderStatus?(): MessagingSenderStatus;
  sendVerificationTemplate(params: {
    to: string;
    customerName?: string | null;
    storeName?: string | null;
    orderNumber: string;
    totalPrice: string;
    verificationId: string;
    confirmationCycle?: number;
    /** Selected before the dispatch was claimed; the adapter sends this one. */
    template: SelectedCodTemplate;
    /** Persist the actual attempt before provider I/O, including a confirmed media fallback. */
    beforeTemplateAttempt?: (identity: SentTemplateIdentity) => Promise<void>;
    sender?: ResolvedSender;
    dispatchContext?: {
      orgId: string;
      dispatchId: string;
      merchantAttempt?: MerchantAttemptContext;
    };
    /**
     * Words for a missing customer or store name, in the template's language.
     * Absent: the adapter keeps its own words, as before.
     */
    fallbacks?: { customer?: string; store?: string };
    /**
     * The order's items, region and address, ready to send, for the detail
     * variables the template uses. The caller sends a template only when the
     * order can fill it, so a value is absent only for a variable not used.
     */
    detailValues?: OrderDetailValues;
    /** The `{{tracking}}` line of a shipping message, ready to send. */
    tracking?: string;
    /**
     * The quick-reply payloads in button order. Present for a shipping
     * message, whose buttons are not Confirm and Cancel; absent, the adapter
     * builds the confirmation payloads as before.
     */
    buttonPayloads?: readonly string[];
    /**
     * The end of the Track order link (the shipment's code). Sent only when
     * the template holds a link button; otherwise ignored.
     */
    trackingCode?: string;
  }): Promise<{
    messages?: Array<{ id: string }>;
    /** What the adapter sent. Absent when an adapter does not report it. */
    template?: SentTemplateIdentity;
  }>;
  /**
   * A plain text inside the customer service window. Optional: an adapter
   * without it sends no acknowledgment or nudge. Never throws.
   */
  sendFreeFormText?(params: {
    to: string;
    body: string;
    /** The body contains private access data. Omit provider text and causes from logs. */
    sensitiveBody?: boolean;
    /** For logs only. */
    verificationId: string;
    sender?: MerchantFreeFormSender;
    /** A paid change-request reply is authorized by its immutable dispatch. */
    dispatchContext?: { orgId: string; dispatchId: string };
    /**
     * One link button under the text (a deposit request's payment link). The
     * body then holds at most 1,024 characters and the label at most 20.
     */
    urlButton?: { displayText: string; url: string };
  }): Promise<FreeFormTextOutcome>;
}

/**
 * What became of a free-form text. Sent once and never
 * retried.
 *
 * - `accepted`: the provider took it and gave its message id.
 * - `window_closed`: the customer service window had closed (record
 *   4.10.3). Expected, not a failure.
 * - `rejected`: the provider refused it for another reason.
 * - `failed`: no clear answer. It may or may not have been sent.
 */
export type FreeFormTextOutcome =
  | { outcome: 'accepted'; providerMessageId: string }
  | { outcome: 'window_closed' }
  | { outcome: 'rejected'; code: string }
  | { outcome: 'failed'; code: string };

export class ConfirmedMessageRejection extends Error {
  /**
   * @param providerErrorCode The provider's own error code, when it gave one
   *   (for example `131026`: the number cannot receive WhatsApp messages).
   */
  constructor(
    readonly code: string,
    readonly providerErrorCode?: string,
  ) {
    super('The messaging provider confirmed rejection.');
  }
}

/**
 * Akeed refused the send itself, before any request reached the provider, so
 * the message certainly did not go out.
 */
export class LocalMessageRefusal extends ConfirmedMessageRejection {}
