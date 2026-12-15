import { Injectable } from '@nestjs/common';
import { isAxiosError } from 'axios';
import { isCashOnDeliveryPaymentSignal } from '../../../../shared/commerce/payment-signals';
import { isShopifyManualUnpaidCod } from './shopify-payment-signals';
import {
  COMMERCE_OUTCOME_ACTIONS,
  CUSTOMER_MESSAGE_RECONCILIATION,
  type CommerceCancellationInspection,
  type CommerceOperationResolution,
  type CommerceOutcomeAction,
  type CommerceOutcomeAdapter,
  type CommerceOutcomeAdapterRequest,
  type CommerceOutcomeOperationResult,
} from '../../../../shared/commerce/commerce-outcome';
import { ShopifyApiService } from './shopify-api.service';
import {
  ShopifyGraphqlError,
  type ShopifyOrderCancellationState,
} from './shopify-api.service.helpers';
import {
  ShopifyReauthRequiredError,
  ShopifyTokenRequestError,
} from './shopify-offline-token';

/** The tag each tagging outcome adds to the Shopify order. */
const OUTCOME_TAGS = {
  customer_confirmation: 'Akeed: Verified',
  customer_cancellation: 'Akeed: Canceled',
  merchant_cancellation_tagging: 'Akeed: Canceled',
  automatic_no_reply_tagging: 'Akeed: No Reply',
  automatic_no_whatsapp_tagging: 'Akeed: WhatsApp Undeliverable',
} as const satisfies Partial<Record<CommerceOutcomeAction, string>>;

type TaggingAction = keyof typeof OUTCOME_TAGS;
export const CHANGE_REQUEST_TAG = 'Akeed: Change Requested';
/**
 * Marks an order with unread customer messages. It is independent of the
 * status tags, so status reconciliation never removes it.
 */
export const CUSTOMER_MESSAGE_TAG = 'Akeed: Customer Message';
const OWNED_STATUS_TAGS = [
  ...new Set<string>(Object.values(OUTCOME_TAGS)),
  CHANGE_REQUEST_TAG,
];

/** Read when Shopify names a wait in seconds or as a date. */
function retryAfterMs(header: unknown): number | undefined {
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(seconds * 1000, 0);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}

/**
 * Turns a failed tag write into a result the outcome sync can act on, or
 * null for an error it cannot place (the registry then treats it as
 * retryable). Tagging is idempotent, so retrying an unclear failure is safe;
 * only a failure retrying cannot fix is reported as permanent.
 */
export function classifyShopifyWriteError(
  error: unknown,
): CommerceOutcomeOperationResult | null {
  if (error instanceof ShopifyReauthRequiredError)
    return {
      status: 'permanent_failure',
      errorCode: 'credentials_rejected',
      requiresAssistance: true,
    };
  if (error instanceof ShopifyTokenRequestError)
    return error.kind === 'transient'
      ? { status: 'retryable_failure', errorCode: 'source_unavailable' }
      : null;
  if (error instanceof ShopifyGraphqlError) {
    return error.kind === 'user'
      ? { status: 'permanent_failure', errorCode: 'remote_rejected' }
      : { status: 'retryable_failure', errorCode: 'source_unavailable' };
  }
  if (!isAxiosError(error)) return null;
  const status = error.response?.status;
  if (status === undefined)
    return { status: 'retryable_failure', errorCode: 'source_unavailable' };
  if (status === 401 || status === 403)
    return {
      status: 'permanent_failure',
      errorCode: 'credentials_rejected',
      requiresAssistance: true,
    };
  if (status === 404)
    return { status: 'permanent_failure', errorCode: 'order_not_found' };
  if (status === 429) {
    const wait = retryAfterMs(error.response?.headers?.['retry-after']);
    return {
      status: 'retryable_failure',
      errorCode: 'source_unavailable',
      ...(wait === undefined ? {} : { retryAfterMs: wait }),
    };
  }
  if (status >= 500)
    return { status: 'retryable_failure', errorCode: 'source_unavailable' };
  return null;
}

/** Financial states in which money was taken or promised. */
const PAID_FINANCIAL_STATUSES = new Set([
  'PAID',
  'PARTIALLY_PAID',
  'AUTHORIZED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

/** Fulfillment states where the goods are, or may be, on their way. */
const SHIPPED_FULFILLMENT_STATUSES = new Set([
  'FULFILLED',
  'PARTIALLY_FULFILLED',
]);

/**
 * Reads Shopify's view of an order for an automatic cancellation. Only an
 * open order that is still `PENDING` payment and `UNFULFILLED` may be
 * canceled; any other fulfillment state means a fulfillment hold, a schedule
 * or a fulfillment service already has it.
 */
export function classifyShopifyCancellationState(
  order: ShopifyOrderCancellationState | null,
): CommerceCancellationInspection {
  if (!order) return { state: 'not_cancellable', reason: 'order_not_found' };
  const providerStatus = `${order.displayFinancialStatus ?? 'UNKNOWN'}/${order.displayFulfillmentStatus ?? 'UNKNOWN'}`;
  if (order.cancelledAt) return { state: 'already_canceled', providerStatus };
  if (PAID_FINANCIAL_STATUSES.has(order.displayFinancialStatus ?? '')) {
    return { state: 'not_cancellable', reason: 'paid', providerStatus };
  }
  if (SHIPPED_FULFILLMENT_STATUSES.has(order.displayFulfillmentStatus ?? '')) {
    return { state: 'not_cancellable', reason: 'fulfilled', providerStatus };
  }
  if (order.displayFulfillmentStatus !== 'UNFULFILLED') {
    return {
      state: 'not_cancellable',
      reason: 'fulfillment_in_progress',
      providerStatus,
    };
  }
  if (order.closed || order.displayFinancialStatus !== 'PENDING') {
    return {
      state: 'not_cancellable',
      reason: 'status_not_writable',
      providerStatus,
    };
  }
  return { state: 'cancellable', providerStatus };
}

@Injectable()
export class ShopifyOutcomeAdapter implements CommerceOutcomeAdapter {
  readonly platformType = 'shopify';
  readonly capabilities = new Set(COMMERCE_OUTCOME_ACTIONS);
  readonly requiresActiveConnection = true;
  // Only tag writes are tracked: a cancellation answers with a Shopify job
  // that automatic cancellation resolves itself, so a sync row for it would
  // stay pending.
  readonly tracksSynchronization = true;
  readonly trackedActions: ReadonlySet<CommerceOutcomeAction> = new Set([
    ...(Object.keys(OUTCOME_TAGS) as TaggingAction[]),
    'change_request_reconciliation',
    CUSTOMER_MESSAGE_RECONCILIATION,
  ]);

  constructor(private readonly shopify: ShopifyApiService) {}

  executeDeposit(
    connection: import('../../../../shared/commerce/commerce-outcome').CommerceOutcomeConnection,
    externalOrderId: string,
    operation: import('../../../../shared/commerce/deposit-commerce-outcome').DepositCommerceOperation,
  ) {
    return this.shopify.depositOutcome(connection, externalOrderId, operation);
  }

  async execute(
    request: CommerceOutcomeAdapterRequest,
  ): Promise<CommerceOutcomeOperationResult> {
    const { connection, externalOrderId, action } = request;
    if (!connection.platformStoreUrl || !connection.accessToken) {
      return {
        status: 'permanent_failure',
        errorCode: 'connection_incomplete',
      };
    }
    if (
      action === 'merchant_no_reply_cancellation' ||
      action === 'automatic_no_reply_cancellation' ||
      action === 'customer_store_cancellation'
    ) {
      try {
        const result = await this.shopify.cancelOrder(
          connection,
          externalOrderId,
          'CUSTOMER',
          action === 'merchant_no_reply_cancellation'
            ? undefined
            : request.cancellation,
          ...(action === 'customer_store_cancellation' ? [10_000] : []),
        );
        return result.jobId
          ? {
              status: 'pending_provider_operation',
              providerOperationId: result.jobId,
            }
          : { status: 'accepted_without_reference' };
      } catch (error: unknown) {
        if (action !== 'customer_store_cancellation') throw error;
        const result = classifyShopifyWriteError(error);
        if (!result) throw error;
        return result;
      }
    }
    try {
      if (action === CUSTOMER_MESSAGE_RECONCILIATION) {
        const current = request.customerMessageState;
        if (!current)
          return {
            status: 'permanent_failure',
            errorCode: 'customer_message_context_unavailable',
          };
        if (current.unread)
          await this.shopify.addOrderTag(
            connection,
            externalOrderId,
            CUSTOMER_MESSAGE_TAG,
            10_000,
          );
        else
          await this.shopify.removeOrderTags(connection, externalOrderId, [
            CUSTOMER_MESSAGE_TAG,
          ]);
        return { status: 'applied' };
      }
      if (action === 'change_request_reconciliation') {
        const current = request.changeRequestState;
        if (!current)
          return {
            status: 'permanent_failure',
            errorCode: 'change_request_context_unavailable',
          };
        const tag = current.open
          ? CHANGE_REQUEST_TAG
          : current.status === 'confirmed'
            ? OUTCOME_TAGS.customer_confirmation
            : current.status === 'canceled'
              ? OUTCOME_TAGS.customer_cancellation
              : current.status === 'no_reply'
                ? OUTCOME_TAGS.automatic_no_reply_tagging
                : current.status === 'no_whatsapp'
                  ? OUTCOME_TAGS.automatic_no_whatsapp_tagging
                  : null;
        await this.shopify.removeOrderTags(
          connection,
          externalOrderId,
          OWNED_STATUS_TAGS.filter((owned) => owned !== tag),
        );
        if (tag)
          await this.shopify.addOrderTag(
            connection,
            externalOrderId,
            tag,
            10_000,
          );
        return { status: 'applied' };
      }
      await this.shopify.addOrderTag(
        connection,
        externalOrderId,
        OUTCOME_TAGS[action],
      );
    } catch (error: unknown) {
      const result = classifyShopifyWriteError(error);
      if (!result) throw error;
      return result;
    }
    return { status: 'applied' };
  }

  async inspectForCancellation(
    request: CommerceOutcomeAdapterRequest,
  ): Promise<CommerceCancellationInspection> {
    const { connection, externalOrderId } = request;
    if (!connection.platformStoreUrl || !connection.accessToken) {
      return { state: 'permanent_failure', errorCode: 'connection_incomplete' };
    }
    const order = await this.shopify.getOrderCancellationState(
      connection,
      externalOrderId,
      ...(request.action === 'customer_store_cancellation' ? [10_000] : []),
    );
    const inspection = classifyShopifyCancellationState(order);
    if (
      request.action === 'customer_store_cancellation' &&
      inspection.state === 'cancellable'
    ) {
      const gateways = order?.paymentGatewayNames ?? [];
      const isCod =
        gateways.length > 0 && gateways.every(isCashOnDeliveryPaymentSignal);
      if (
        !isCod &&
        !isShopifyManualUnpaidCod({
          payment_gateway_names: gateways,
          financial_status: order?.displayFinancialStatus,
        })
      )
        return { state: 'not_cancellable', reason: 'not_cod' };
    }
    return inspection;
  }

  async resolveOperation(
    request: CommerceOutcomeAdapterRequest,
    providerOperationId: string,
  ): Promise<CommerceOperationResolution> {
    const { connection } = request;
    if (!connection.platformStoreUrl || !connection.accessToken) {
      return { state: 'failed', errorCode: 'connection_incomplete' };
    }
    const done = await this.shopify.isJobDone(connection, providerOperationId);
    return { state: done ? 'done' : 'running' };
  }
}
