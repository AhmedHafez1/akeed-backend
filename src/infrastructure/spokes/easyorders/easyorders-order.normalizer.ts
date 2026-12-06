import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EasyOrdersConnectionsRepository,
  type EasyOrdersConnection,
} from '../../database/repositories/easyorders-connections.repository';
import type {
  WebhookNormalizationResult,
  WebhookOrderNormalizer,
} from '../../../modules/webhook-queue/interfaces/webhook-normalizer.interface';
import {
  padOrderTotal,
  validateCanonicalTotalPrice,
} from '../../../shared/commerce/canonical-order.rules';
import {
  toOrderLineItems,
  type OrderLineItemInput,
} from '../../../shared/commerce/order-line-items';
import { collectPaymentSignals } from '../../../shared/commerce/payment-signals';
import { intakeOrderId } from '../../../shared/commerce/order-intake.policy';
import {
  RetryableProviderError,
  RetryAfterError,
} from '../../../shared/http/bounded-http';
import type { PlatformType } from '../../../shared/interfaces/commerce-source.interface';
import { buildBackendLog } from '../../../shared/logging/backend-log.util';
import { PhoneService } from '../../../shared/services/phone.service';
import { decryptToken } from '../../../shared/utils/token-encryption.util';
import { EasyOrdersApiClient } from './easyorders-api.client';
import { EASYORDERS_UNVERIFIED_MARKER } from './easyorders-ingestion.policy';
import {
  EasyOrdersRateLimiter,
  msUntilNextMinute,
} from './easyorders-rate-limiter';

/**
 * Why an EasyOrders order did not become an Akeed order. Recorded on the
 * event; none of them carries provider text or customer data.
 */
export type EasyOrdersSkipReason =
  | 'source_connection_missing'
  | 'store_mismatch'
  | 'store_unverified'
  | 'store_unavailable'
  | 'source_credentials_rejected'
  | 'order_not_found'
  | 'incomplete_payload'
  | 'missing_currency'
  | 'missing_phone_country'
  | 'invalid_phone'
  | 'invalid_amount';

/** An inactive store is a health state, retried slowly (section 2). */
const INACTIVE_STORE_RETRY_MS = 5 * 60_000;
const ORDER_NUMBER_LENGTH = 8;

export function easyOrdersText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const text = easyOrdersText;

type OrderLookup = { id: string } | { shortId: string };

/** `total_cost` is a bare number; it is stored as decimal text. */
function toDecimalText(value: unknown, currency: string): string | null {
  const amount =
    typeof value === 'number' && Number.isFinite(value)
      ? currency === 'LYD'
        ? String(value)
        : value.toFixed(2)
      : text(value);
  if (!validateCanonicalTotalPrice(amount, currency).ok) return null;
  return currency === 'LYD' ? padOrderTotal(amount, currency) : amount;
}

function hasAmount(value: unknown): boolean {
  return typeof value === 'number' || text(value) !== '';
}

/** The fields an order needs before it can be normalized at all. */
function isIncomplete(order: Record<string, unknown>): boolean {
  return (
    !hasAmount(order.total_cost) || !text(order.phone) || !text(order.full_name)
  );
}

/**
 * Turns an EasyOrders order into a `NormalizedOrder`.
 *
 * Currency and phone country come from the integration's own settings, never
 * from the payload or a guess. The order is read back from EasyOrders only
 * when the webhook lacks a field, the store is still an unverified claim, or
 * the delivery was accepted before its webhook secret was known, always with
 * this integration's key and inside its rate budget.
 */
@Injectable()
export class EasyOrdersOrderNormalizer implements WebhookOrderNormalizer {
  readonly platform: PlatformType = 'easyorders';

  private readonly logger = new Logger(EasyOrdersOrderNormalizer.name);

  constructor(
    private readonly connections: EasyOrdersConnectionsRepository,
    private readonly api: EasyOrdersApiClient,
    private readonly limiter: EasyOrdersRateLimiter,
    private readonly phones: PhoneService,
    private readonly config: ConfigService,
  ) {}

  describeIntake(rawPayload: Record<string, unknown>): {
    externalOrderId: string | null;
    paymentMethod: string;
  } {
    return {
      externalOrderId: intakeOrderId(rawPayload.id),
      paymentMethod: text(rawPayload.payment_method),
    };
  }

  async normalizeOrder(
    rawPayload: Record<string, unknown>,
    integrationId: string,
    orgId: string,
  ): Promise<WebhookNormalizationResult> {
    const connection = await this.connections.findByIntegration(
      integrationId,
      orgId,
    );
    // A disconnected connection has no key to look an order up with.
    if (!connection || !connection.apiKeyEncrypted)
      return this.skip(orgId, integrationId, 'source_connection_missing');
    const apiKeyEncrypted = connection.apiKeyEncrypted;
    if (rawPayload.store_id !== connection.storeId)
      return this.skip(orgId, integrationId, 'store_mismatch');

    const orderId = text(rawPayload.id);
    let order = rawPayload;
    if (
      !orderId ||
      isIncomplete(rawPayload) ||
      !text(rawPayload.payment_method) ||
      connection.storeVerifiedAt === null ||
      rawPayload[EASYORDERS_UNVERIFIED_MARKER] === true
    ) {
      if (!orderId)
        return this.skip(orgId, integrationId, 'incomplete_payload');
      const fetched = await this.readVerifiedOrder(
        connection,
        apiKeyEncrypted,
        {
          id: orderId,
        },
      );
      if ('skipped' in fetched) return fetched;
      order = fillMissing(rawPayload, fetched.order);
    }

    return this.normalizeVerifiedOrder(order, connection, orderId, rawPayload);
  }

  normalizeVerifiedOrder(
    order: Record<string, unknown>,
    connection: EasyOrdersConnection,
    orderId: string,
    rawPayload = order,
    orderNumber = orderId.slice(0, ORDER_NUMBER_LENGTH),
  ): WebhookNormalizationResult {
    const { orgId, integrationId } = connection;
    if (isIncomplete(order))
      return this.skip(orgId, integrationId, 'incomplete_payload');
    if (!connection.currency)
      return this.skip(orgId, integrationId, 'missing_currency');
    if (!connection.phoneCountry)
      return this.skip(orgId, integrationId, 'missing_phone_country');

    const phone = this.phones.standardizeMobile(
      text(order.phone),
      connection.phoneCountry,
    );
    if (!phone.ok) return this.skip(orgId, integrationId, 'invalid_phone');
    const totalPrice = toDecimalText(order.total_cost, connection.currency);
    if (!totalPrice) return this.skip(orgId, integrationId, 'invalid_amount');

    const paymentMethod = text(order.payment_method);
    const lineItems = toOrderLineItems(readCartItems(order.cart_items));
    return {
      orgId,
      integrationId,
      externalOrderId: orderId,
      orderNumber,
      customerPhone: phone.e164,
      customerName: text(order.full_name),
      totalPrice,
      currency: connection.currency,
      paymentMethod,
      paymentSignals: collectPaymentSignals(undefined, paymentMethod),
      ...(lineItems.length ? { lineItems } : {}),
      // EasyOrders names the governorate `government`; it has no city field.
      ...(text(order.government)
        ? { shippingRegion: text(order.government) }
        : {}),
      ...(text(order.address) ? { shippingAddress: text(order.address) } : {}),
      rawPayload,
    };
  }

  /**
   * One read of the order, with the integration's own key. A store id that
   * matches turns the store claim into a verified one; anything else stops
   * the order. Throws for whatever should be tried again.
   */
  async readVerifiedOrder(
    connection: EasyOrdersConnection,
    apiKeyEncrypted: string,
    lookup: OrderLookup,
  ): Promise<
    | { order: Record<string, unknown> }
    | { skipped: true; reason: EasyOrdersSkipReason }
  > {
    const { integrationId, orgId } = connection;
    const budget = this.limiter.acquire(integrationId, 'lookup');
    if (!budget.allowed)
      throw new RetryAfterError(
        'source_rate_budget_exhausted',
        budget.retryAfterMs,
      );

    const apiKey = decryptToken(
      apiKeyEncrypted,
      this.config.getOrThrow<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY'),
    );
    const result =
      'id' in lookup
        ? await this.api.getOrder(apiKey, lookup.id)
        : await this.api.getOrderByShortId(apiKey, lookup.shortId);
    this.logger.log(
      buildBackendLog(EasyOrdersOrderNormalizer.name, {
        action: 'easyorders-order-lookup',
        outcome: result.kind === 'found' ? 'success' : 'failure',
        orgId,
        integrationId,
        lookupResult: result.kind,
      }),
    );

    switch (result.kind) {
      case 'rate_limited': {
        const delayMs = result.retryAfterMs ?? msUntilNextMinute(Date.now());
        this.limiter.pause(integrationId, delayMs);
        throw new RetryAfterError('source_rate_limited', delayMs);
      }
      case 'unavailable':
        throw new RetryableProviderError('source_unavailable');
      case 'store_inactive':
        await this.connections.setHealth(
          integrationId,
          orgId,
          'store_inactive',
        );
        throw new RetryAfterError(
          'source_store_inactive',
          INACTIVE_STORE_RETRY_MS,
        );
      case 'credentials_rejected':
        await this.connections.setHealth(
          integrationId,
          orgId,
          'credentials_rejected',
        );
        return this.skip(orgId, integrationId, 'source_credentials_rejected');
      case 'not_found':
        return this.skip(orgId, integrationId, 'order_not_found');
      case 'found':
        break;
    }

    if (connection.health !== 'ok')
      await this.connections.setHealth(integrationId, orgId, 'ok');
    // Data read with the stored key must name the same store, or the claim
    // is not proven and nothing is taken from the response.
    if (typeof result.order.store_id !== 'string')
      return this.skip(orgId, integrationId, 'store_unverified');
    if (result.order.store_id !== connection.storeId)
      return this.skip(orgId, integrationId, 'store_mismatch');
    if (
      connection.storeVerifiedAt === null &&
      (await this.connections.markStoreVerified(
        integrationId,
        orgId,
        connection.storeId,
      )) === 'taken'
    )
      return this.skip(orgId, integrationId, 'store_unavailable');
    return { order: result.order };
  }

  private skip(
    orgId: string,
    integrationId: string,
    reason: EasyOrdersSkipReason,
  ): { skipped: true; reason: EasyOrdersSkipReason } {
    this.logger.warn(
      buildBackendLog(EasyOrdersOrderNormalizer.name, {
        action: 'easyorders-order-normalize',
        outcome: 'skipped',
        orgId,
        integrationId,
        reason,
      }),
    );
    return { skipped: true, reason };
  }
}

/** The webhook wins; the fetched order only supplies what it lacks. */
function fillMissing(
  payload: Record<string, unknown>,
  fetched: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...payload };
  for (const field of ['total_cost', 'phone', 'full_name', 'payment_method'])
    if (
      (field === 'total_cost'
        ? !hasAmount(merged[field])
        : !text(merged[field])) &&
      fetched[field] !== undefined
    )
      merged[field] = fetched[field];
  for (const field of ['government', 'address'])
    if (!text(merged[field]) && fetched[field] !== undefined)
      merged[field] = fetched[field];
  if (
    readCartItems(merged.cart_items).length === 0 &&
    fetched.cart_items !== undefined
  )
    merged.cart_items = fetched.cart_items;
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `cart_items` as the order carries them: the product's name, the quantity,
 * the unit price and the variant's properties (colour, size).
 */
function readCartItems(value: unknown): OrderLineItemInput[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((item) => {
    const product = isRecord(item.product) ? item.product : {};
    const variant = isRecord(item.variant) ? item.variant : {};
    const props = Array.isArray(variant.variation_props)
      ? variant.variation_props.filter(isRecord)
      : [];
    return {
      name: product.name,
      quantity: item.quantity,
      unitPrice: item.price,
      options: props.map((prop) => ({
        name: prop.variation,
        value: prop.variation_prop,
      })),
    };
  });
}
