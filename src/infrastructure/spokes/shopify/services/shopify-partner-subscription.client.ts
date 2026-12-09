import { HttpService } from '@nestjs/axios';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { firstValueFrom, timeout } from 'rxjs';
import { getShopifyAppPricingConfig } from '../../../../shared/config/shopify-app-pricing.config';
import { SHOPIFY_OVERAGE_EVENT_HANDLE } from '../../../../shared/config/shopify-overage.config';

const API_VERSION = '2026-10';
const REQUEST_TIMEOUT_MS = 5_000;
const REQUESTS_PER_SECOND = 4;
const RATE_LIMIT_WINDOW_MS = 1_000;
const SHOP_GID = /^gid:\/\/shopify\/Shop\/[1-9]\d*$/;
const LEGACY_GID = /^gid:\/\/shopify\/AppSubscription\/[1-9]\d*$/;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const ACTIVE_SUBSCRIPTION_QUERY = `
  fragment ShopifyPartnerSubscriptionItem on SubscriptionItem {
    handle
    price { __typename }
  }
  query AkeedActiveSubscription($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      app { id }
      shop { id }
      billingPeriod
      cancelAtEndOfCycle
      currentBillingCycle { startTime endTime }
      trialEndsAt
      items { ...ShopifyPartnerSubscriptionItem }
      legacySubscriptionId
      pendingUpdate {
        billingPeriod
        items { ...ShopifyPartnerSubscriptionItem }
        legacySubscriptionId
      }
    }
  }
`;

// Separate from the subscription query on purpose: a change in the usage
// fields can only break reconciliation, never the plan and status read.
const METER_USAGE_QUERY = `
  query AkeedMeterUsage($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      app { id }
      shop { id }
      currentBillingCycle { startTime endTime }
      items {
        handle
        usage { quantity cost { amount currencyCode } }
      }
    }
  }
`;

export type ShopifyPartnerBillingPeriod = 'EVERY_30_DAYS' | 'ANNUAL';

/** A usage meter's totals for the subscription's current billing cycle. */
export interface ShopifyPartnerMeterUsage {
  currentBillingCycle: { startTime: Date; endTime: Date } | null;
  /** Null when the subscription has no item with this event handle. */
  quantity: number | null;
  cost: { amount: string; currencyCode: string } | null;
}

export interface ShopifyPartnerPendingUpdate {
  planHandle: string | null;
  /** Event handles of the usage meters (tiered-price items). */
  usageHandles: string[];
  billingPeriod: ShopifyPartnerBillingPeriod;
  legacySubscriptionId: string | null;
}

export interface ShopifyPartnerSubscription extends ShopifyPartnerPendingUpdate {
  currentBillingCycle: { startTime: Date; endTime: Date } | null;
  trialEndsAt: Date | null;
  cancelAtEndOfCycle: boolean;
  pendingUpdate: ShopifyPartnerPendingUpdate | null;
}

export class ShopifyPartnerSubscriptionError extends Error {
  constructor(
    readonly reason:
      | 'not_configured'
      | 'invalid_shop'
      | 'rate_limited'
      | 'request_failed'
      | 'graphql_error'
      | 'invalid_response',
  ) {
    super(`Shopify Partner subscription lookup failed (${reason}).`);
    this.name = 'ShopifyPartnerSubscriptionError';
  }
}

function invalidResponse(): never {
  throw new ShopifyPartnerSubscriptionError('invalid_response');
}

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalidResponse();
  }
  return value as Record<string, unknown>;
}

function readDate(value: unknown): Date {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value))
    invalidResponse();
  const date = new Date(value);
  const calendar = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    invalidResponse();
  }
  return date;
}

function readItems(value: unknown): {
  planHandle: string | null;
  usageHandles: string[];
} {
  if (!Array.isArray(value)) invalidResponse();

  const recurringHandles: Array<string | null> = [];
  const usageHandles: string[] = [];
  for (const raw of value as unknown[]) {
    const { handle, price } = readObject(raw);
    if (
      handle !== null &&
      (typeof handle !== 'string' || !handle || /\s/.test(handle))
    ) {
      invalidResponse();
    }
    const { __typename: priceType } = readObject(price);
    // A meter priced at a flat rate per unit comes back as a FlatRatePrice,
    // like the plan's own charge, so Akeed's meter is known by its handle.
    if (handle === SHOPIFY_OVERAGE_EVENT_HANDLE) {
      usageHandles.push(handle);
    } else if (priceType === 'FlatRatePrice') {
      recurringHandles.push(handle);
    } else if (priceType === 'TieredPrice') {
      if (typeof handle === 'string') usageHandles.push(handle);
    } else {
      invalidResponse();
    }
  }

  if (recurringHandles.length > 1) invalidResponse();
  return { planHandle: recurringHandles[0] ?? null, usageHandles };
}

function readTerms(
  value: Record<string, unknown>,
): ShopifyPartnerPendingUpdate {
  const { billingPeriod, legacySubscriptionId } = value;
  if (billingPeriod !== 'EVERY_30_DAYS' && billingPeriod !== 'ANNUAL') {
    invalidResponse();
  }
  if (
    legacySubscriptionId !== null &&
    (typeof legacySubscriptionId !== 'string' ||
      !LEGACY_GID.test(legacySubscriptionId))
  ) {
    invalidResponse();
  }
  return {
    billingPeriod,
    legacySubscriptionId,
    ...readItems(value.items),
  };
}

function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return false;
  const { extensions, message } = error as Record<string, unknown>;
  if (message === 'Too many requests') return true;
  if (!extensions || typeof extensions !== 'object') return false;
  const { code } = extensions as Record<string, unknown>;
  return code === '429' || code === 'THROTTLED';
}

function decodeSubscription(
  response: unknown,
  appGid: string,
  shopGid: string,
): ShopifyPartnerSubscription | null {
  const envelope = readObject(response);
  if ('errors' in envelope) {
    if (!Array.isArray(envelope.errors) || envelope.errors.length === 0)
      invalidResponse();
    throw new ShopifyPartnerSubscriptionError(
      envelope.errors.some(isRateLimitError) ? 'rate_limited' : 'graphql_error',
    );
  }
  const { activeSubscription } = readObject(envelope.data);
  if (activeSubscription === null) return null;

  const subscription = readObject(activeSubscription);
  if (
    readObject(subscription.app).id !== appGid ||
    readObject(subscription.shop).id !== shopGid ||
    typeof subscription.cancelAtEndOfCycle !== 'boolean'
  ) {
    invalidResponse();
  }

  const cycle =
    subscription.currentBillingCycle === null
      ? null
      : readObject(subscription.currentBillingCycle);
  const currentBillingCycle = cycle && {
    startTime: readDate(cycle.startTime),
    endTime: readDate(cycle.endTime),
  };
  if (
    currentBillingCycle &&
    currentBillingCycle.startTime >= currentBillingCycle.endTime
  ) {
    invalidResponse();
  }

  return {
    ...readTerms(subscription),
    currentBillingCycle,
    trialEndsAt:
      subscription.trialEndsAt === null
        ? null
        : readDate(subscription.trialEndsAt),
    cancelAtEndOfCycle: subscription.cancelAtEndOfCycle,
    pendingUpdate:
      subscription.pendingUpdate === null
        ? null
        : readTerms(readObject(subscription.pendingUpdate)),
  };
}

function decodeMeterUsage(
  response: unknown,
  appGid: string,
  shopGid: string,
  eventHandle: string,
): ShopifyPartnerMeterUsage | null {
  const envelope = readObject(response);
  if ('errors' in envelope) {
    if (!Array.isArray(envelope.errors) || envelope.errors.length === 0)
      invalidResponse();
    throw new ShopifyPartnerSubscriptionError(
      envelope.errors.some(isRateLimitError) ? 'rate_limited' : 'graphql_error',
    );
  }
  const { activeSubscription } = readObject(envelope.data);
  if (activeSubscription === null) return null;
  const subscription = readObject(activeSubscription);
  if (
    readObject(subscription.app).id !== appGid ||
    readObject(subscription.shop).id !== shopGid ||
    !Array.isArray(subscription.items)
  )
    invalidResponse();
  const cycle =
    subscription.currentBillingCycle === null
      ? null
      : readObject(subscription.currentBillingCycle);
  const meter = (subscription.items as unknown[])
    .map(readObject)
    .find((item) => item.handle === eventHandle);
  if (!meter || meter.usage === null || meter.usage === undefined)
    return {
      currentBillingCycle: cycle && {
        startTime: readDate(cycle.startTime),
        endTime: readDate(cycle.endTime),
      },
      quantity: null,
      cost: null,
    };
  const usage = readObject(meter.usage);
  const cost = readObject(usage.cost);
  if (
    typeof usage.quantity !== 'number' ||
    !Number.isFinite(usage.quantity) ||
    typeof cost.amount !== 'string' ||
    !/^-?\d+(?:\.\d+)?$/.test(cost.amount) ||
    typeof cost.currencyCode !== 'string' ||
    !/^[A-Z]{3}$/.test(cost.currencyCode)
  )
    invalidResponse();
  return {
    currentBillingCycle: cycle && {
      startTime: readDate(cycle.startTime),
      endTime: readDate(cycle.endTime),
    },
    quantity: usage.quantity,
    cost: { amount: cost.amount, currencyCode: cost.currencyCode },
  };
}

@Injectable()
export class ShopifyPartnerSubscriptionClient {
  private requestTimes: number[] = [];
  private throttledUntil = 0;

  constructor(
    @Inject(HttpService) private readonly http: HttpService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  /** The shop GID must come from the authenticated tenant's Shopify link. */
  async getActiveSubscription(
    shopGid: string,
  ): Promise<ShopifyPartnerSubscription | null> {
    return this.query(ACTIVE_SUBSCRIPTION_QUERY, shopGid, (data, appGid) =>
      decodeSubscription(data, appGid, shopGid),
    );
  }

  /** Usage of one meter (by event handle) in the current Shopify cycle. */
  async getMeterUsage(
    shopGid: string,
    eventHandle: string,
  ): Promise<ShopifyPartnerMeterUsage | null> {
    return this.query(METER_USAGE_QUERY, shopGid, (data, appGid) =>
      decodeMeterUsage(data, appGid, shopGid, eventHandle),
    );
  }

  private async query<T>(
    query: string,
    shopGid: string,
    decode: (data: unknown, appGid: string) => T,
  ): Promise<T> {
    const { partner } = getShopifyAppPricingConfig(this.config);
    if (!partner) throw new ShopifyPartnerSubscriptionError('not_configured');
    if (!SHOP_GID.test(shopGid))
      throw new ShopifyPartnerSubscriptionError('invalid_shop');
    this.reserveRequest();

    try {
      const { data } = await firstValueFrom(
        this.http
          .post<unknown>(
            `https://partners.shopify.com/${partner.partnerId}/api/${API_VERSION}/graphql.json`,
            {
              query,
              variables: { appId: partner.appGid, shopId: shopGid },
            },
            {
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'X-Shopify-Access-Token': partner.accessToken,
              },
              timeout: REQUEST_TIMEOUT_MS,
              maxRedirects: 0,
              maxContentLength: 64 * 1_024,
            },
          )
          .pipe(timeout(REQUEST_TIMEOUT_MS)),
      );
      return decode(data, partner.appGid);
    } catch (error) {
      if (
        (isAxiosError(error) && error.response?.status === 429) ||
        (error instanceof ShopifyPartnerSubscriptionError &&
          error.reason === 'rate_limited')
      ) {
        this.throttledUntil = performance.now() + RATE_LIMIT_WINDOW_MS;
        throw new ShopifyPartnerSubscriptionError('rate_limited');
      }
      if (error instanceof ShopifyPartnerSubscriptionError) throw error;
      // Axios errors carry the request headers, including the Partner token.
      throw new ShopifyPartnerSubscriptionError('request_failed');
    }
  }

  private reserveRequest(): void {
    const now = performance.now();
    this.requestTimes = this.requestTimes.filter(
      (time) => now - time < RATE_LIMIT_WINDOW_MS,
    );
    if (
      now < this.throttledUntil ||
      this.requestTimes.length >= REQUESTS_PER_SECOND
    ) {
      throw new ShopifyPartnerSubscriptionError('rate_limited');
    }
    this.requestTimes.push(now);
  }
}
