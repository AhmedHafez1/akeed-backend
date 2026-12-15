import type { PlatformType } from '../interfaces/commerce-source.interface';

export const COMMON_COMMERCE_OUTCOME_ACTIONS = [
  'customer_confirmation',
  'customer_cancellation',
  'merchant_no_reply_cancellation',
  'merchant_cancellation_tagging',
  'automatic_no_reply_tagging',
  'automatic_no_whatsapp_tagging',
  'automatic_no_reply_cancellation',
  'change_request_reconciliation',
] as const;

export const CUSTOMER_STORE_CANCELLATION = 'customer_store_cancellation';
/** Keeps the store's marker for unread customer messages in step with Akeed. */
export const CUSTOMER_MESSAGE_RECONCILIATION =
  'customer_message_reconciliation';
export const COMMERCE_OUTCOME_ACTIONS = [
  ...COMMON_COMMERCE_OUTCOME_ACTIONS,
  CUSTOMER_STORE_CANCELLATION,
  CUSTOMER_MESSAGE_RECONCILIATION,
] as const;
export type CommerceOutcomeAction = (typeof COMMERCE_OUTCOME_ACTIONS)[number];

/**
 * How a store cancellation treats stock and the customer. Only stores that
 * let the caller choose (Shopify) read it; the others follow their own
 * settings.
 */
export interface CommerceCancellationOptions {
  restock: boolean;
  notifyCustomer: boolean;
  staffNote?: string;
}

export interface CommerceOutcomeDispatchCommand {
  orgId: string;
  integrationId: string;
  externalOrderId: string;
  action: CommerceOutcomeAction;
  correlationId: string;
  /**
   * Lets a tracked adapter's retryable failure be tried again by the outcome
   * sync worker. Left unset when the caller is itself the retry, as a merchant
   * pressing a button is.
   */
  retryInBackground?: boolean;
  /**
   * For a repeat of an outcome that may already have been sent. A tracked
   * outcome that succeeded, or has a background try scheduled, is left alone:
   * a merchant may have moved the order on since, and a repeat would undo that
   * or report a failure that isn't one.
   */
  skipIfSynced?: boolean;
  /** Options for automatic and customer-requested store cancellation. */
  cancellation?: CommerceCancellationOptions;
}

export interface CommerceOutcomeConnection {
  id: string;
  orgId: string;
  platformType: string;
  platformStoreUrl: string;
  accessToken: string | null;
  isActive: boolean | null;
  metadata: unknown;
}

export interface CommerceOutcomeAdapterRequest extends CommerceOutcomeDispatchCommand {
  connection: CommerceOutcomeConnection;
  /** Read from Akeed immediately before reconciling its own platform markers. */
  changeRequestState?: ChangeRequestPlatformState;
  /** Read from Akeed immediately before reconciling the unread-message marker. */
  customerMessageState?: CustomerMessagePlatformState;
}

export interface CustomerMessagePlatformState {
  /** At least one customer message on the order is still unread. */
  unread: boolean;
}

export interface ChangeRequestPlatformState {
  revision: string;
  open: boolean;
  status: string;
  confirmationCycle: number;
}

/**
 * `providerStatus` is the remote state an adapter last saw, as an opaque
 * label for support. `retryAfterMs` is a wait the provider or its rate budget
 * named. `requiresAssistance` marks a failure only the merchant can clear
 * (revoked key, missing permission): it is never retried automatically.
 */
export type CommerceOutcomeOperationResult =
  | { status: 'applied'; providerStatus?: string }
  | { status: 'accepted_without_reference' }
  | {
      status: 'unsupported';
      reason: 'adapter_not_registered' | 'capability_not_supported';
    }
  | {
      status: 'pending_provider_operation';
      providerOperationId: string;
    }
  | {
      status: 'retryable_failure';
      errorCode: string;
      retryAfterMs?: number;
      providerStatus?: string;
    }
  | {
      status: 'permanent_failure';
      errorCode: string;
      requiresAssistance?: boolean;
      providerStatus?: string;
    };

/** What the merchant is shown about the remote side of an outcome. */
export const COMMERCE_OUTCOME_SYNC_STATES = [
  'pending',
  'succeeded',
  'failed',
  'unsupported',
] as const;

export type CommerceOutcomeSyncState =
  (typeof COMMERCE_OUTCOME_SYNC_STATES)[number];

export type CommerceOutcomeDispatchResult = CommerceOutcomeOperationResult &
  CommerceOutcomeDispatchCommand;

export interface CommerceOutcomeAdapter {
  executeDeposit?(
    connection: CommerceOutcomeConnection,
    externalOrderId: string,
    operation: import('./deposit-commerce-outcome').DepositCommerceOperation,
  ): Promise<import('./deposit-commerce-outcome').DepositCommerceResult>;
  readonly platformType: PlatformType;
  readonly capabilities: ReadonlySet<CommerceOutcomeAction>;
  readonly requiresActiveConnection: boolean;
  /**
   * True when each dispatch is recorded as a sync state and may be retried in
   * the background. Adapters that leave it unset behave as they always have.
   */
  readonly tracksSynchronization?: boolean;
  /**
   * Limits tracking to these actions when set; the others dispatch untracked.
   * Unset, every action of a tracking adapter is tracked.
   */
  readonly trackedActions?: ReadonlySet<CommerceOutcomeAction>;
  execute(
    request: CommerceOutcomeAdapterRequest,
  ): Promise<CommerceOutcomeOperationResult>;
  /**
   * The store's current view of the order, read just before an automatic
   * cancellation and again to confirm it. Adapters without it cannot cancel
   * automatically.
   */
  inspectForCancellation?(
    request: CommerceOutcomeAdapterRequest,
  ): Promise<CommerceCancellationInspection>;
  /** Whether an asynchronous store operation has finished. */
  resolveOperation?(
    request: CommerceOutcomeAdapterRequest,
    providerOperationId: string,
  ): Promise<CommerceOperationResolution>;
}

/** Why the store says an order must not be canceled automatically. */
export type CommerceNotCancellableReason =
  | 'paid'
  | 'not_cod'
  | 'fulfilled'
  | 'fulfillment_in_progress'
  | 'status_not_writable'
  | 'order_not_found';

export type CommerceCancellationInspection =
  | { state: 'cancellable'; providerStatus?: string }
  | { state: 'already_canceled'; providerStatus?: string }
  | {
      state: 'not_cancellable';
      reason: CommerceNotCancellableReason;
      providerStatus?: string;
    }
  | { state: 'unsupported'; reason: string }
  | { state: 'retryable_failure'; errorCode: string; retryAfterMs?: number }
  | { state: 'permanent_failure'; errorCode: string };

export type CommerceOperationResolution =
  | { state: 'done' }
  | { state: 'running' }
  | { state: 'unsupported' }
  | { state: 'failed'; errorCode: string };

export const COMMERCE_OUTCOME_ADAPTERS = Symbol('COMMERCE_OUTCOME_ADAPTERS');

export interface CancelOrderResponse {
  success: true;
  verificationId: string;
  status: 'canceled';
  alreadyCanceled?: boolean;
  providerOperationId?: string;
  operation?: CommerceOutcomeOperationResult;
}
