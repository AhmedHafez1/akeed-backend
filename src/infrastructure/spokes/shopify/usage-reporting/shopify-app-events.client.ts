import { HttpService } from '@nestjs/axios';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { firstValueFrom, timeout } from 'rxjs';
import {
  SHOPIFY_OVERAGE_EVENT_HANDLE,
  getShopifyOverageConfig,
} from '../../../../shared/config/shopify-overage.config';

const TOKEN_URL = 'https://api.shopify.com/auth/access_token';
const REQUEST_TIMEOUT_MS = 10_000;
/** Shopify tokens last 60 minutes; renew a little early. */
const TOKEN_LIFETIME_MS = 55 * 60_000;
const SHOP_GID = /^gid:\/\/shopify\/Shop\/[1-9]\d*$/;
const USER_AGENT = 'Akeed-Backend/1.0';

export interface AppEventInput {
  shopGid: string;
  idempotencyKey: string;
  value: 1 | -1;
  timestamp: string;
}

/**
 * What became of one event. `retry` is safe for every case it covers: Shopify
 * keeps idempotency keys for billing events permanently, so a repeat of an
 * event it already has changes nothing.
 */
export type AppEventOutcome =
  | { outcome: 'accepted'; replay: boolean }
  | {
      outcome: 'retry';
      code:
        | 'in_flight'
        | 'rate_limited'
        | 'server_error'
        | 'network'
        | 'unauthorized'
        | 'forbidden'
        | 'not_configured';
    }
  | { outcome: 'rejected'; code: string }
  | { outcome: 'not_installed' };

@Injectable()
export class ShopifyAppEventsClient {
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string | null> | null = null;

  constructor(
    @Inject(HttpService) private readonly http: HttpService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  async send(event: AppEventInput): Promise<AppEventOutcome> {
    if (!SHOP_GID.test(event.shopGid))
      return { outcome: 'rejected', code: 'invalid_shop' };
    const first = await this.post(event, false);
    if (first.outcome === 'retry' && first.code === 'unauthorized') {
      // The token may have been revoked early; one fresh token, then retry later.
      this.token = null;
      return this.post(event, true);
    }
    return first;
  }

  private async post(
    event: AppEventInput,
    freshToken: boolean,
  ): Promise<AppEventOutcome> {
    const token = await this.accessToken(freshToken);
    if (!token) return { outcome: 'retry', code: 'not_configured' };
    const version = getShopifyOverageConfig(this.config).appEventsApiVersion;
    try {
      const response = await firstValueFrom(
        this.http
          .post<unknown>(
            `https://api.shopify.com/app/${version}/events`,
            {
              shop_id: event.shopGid,
              event_handle: SHOPIFY_OVERAGE_EVENT_HANDLE,
              timestamp: event.timestamp,
              idempotency_key: event.idempotencyKey,
              attributes: { value: event.value },
            },
            {
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                'User-Agent': USER_AGENT,
              },
              timeout: REQUEST_TIMEOUT_MS,
              maxRedirects: 0,
              maxContentLength: 64 * 1_024,
            },
          )
          .pipe(timeout(REQUEST_TIMEOUT_MS)),
      );
      if (response.status === 202 || response.status === 200)
        return {
          outcome: 'accepted',
          replay:
            String(response.headers?.['idempotent-replay']).toLowerCase() ===
            'true',
        };
      return { outcome: 'retry', code: 'server_error' };
    } catch (error) {
      return classifyEventError(error);
    }
  }

  private async accessToken(fresh: boolean): Promise<string | null> {
    if (!fresh && this.token && this.token.expiresAt > Date.now())
      return this.token.value;
    this.pendingToken ??= this.requestToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async requestToken(): Promise<string | null> {
    const clientId = this.config.get<string>('SHOPIFY_API_KEY')?.trim();
    const clientSecret = this.config.get<string>('SHOPIFY_API_SECRET')?.trim();
    if (!clientId || !clientSecret) return null;
    try {
      const { data } = await firstValueFrom(
        this.http
          .post<unknown>(
            TOKEN_URL,
            {
              client_id: clientId,
              client_secret: clientSecret,
              grant_type: 'client_credentials',
            },
            {
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'User-Agent': USER_AGENT,
              },
              timeout: REQUEST_TIMEOUT_MS,
              maxRedirects: 0,
              maxContentLength: 16 * 1_024,
            },
          )
          .pipe(timeout(REQUEST_TIMEOUT_MS)),
      );
      const value =
        data && typeof data === 'object'
          ? (data as Record<string, unknown>).access_token
          : undefined;
      if (typeof value !== 'string' || !/^[!-~]+$/.test(value)) return null;
      this.token = { value, expiresAt: Date.now() + TOKEN_LIFETIME_MS };
      return value;
    } catch {
      // Axios errors carry the request body, including the client secret.
      return null;
    }
  }
}

/** Never returns anything read from the request: it holds the token. */
export function classifyEventError(error: unknown): AppEventOutcome {
  if (!isAxiosError(error) || !error.response)
    return { outcome: 'retry', code: 'network' };
  const status = error.response.status;
  if (status === 401) return { outcome: 'retry', code: 'unauthorized' };
  if (status === 403) {
    // Only Shopify's own code means the store is gone; any other refusal may
    // be our credentials, so it is retried and stays visible, never dropped.
    return readErrorCode(error.response.data) === 'not_installed'
      ? { outcome: 'not_installed' }
      : { outcome: 'retry', code: 'forbidden' };
  }
  if (status === 409) return { outcome: 'retry', code: 'in_flight' };
  if (status === 429) return { outcome: 'retry', code: 'rate_limited' };
  if (status >= 500) return { outcome: 'retry', code: 'server_error' };
  return {
    outcome: 'rejected',
    code: readErrorCode(error.response.data) ?? `http_${status}`,
  };
}

/** The first error code Shopify returns, if it is a plain short token. */
function readErrorCode(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const errors = (data as Record<string, unknown>).errors;
  const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
  const code =
    first && typeof first === 'object'
      ? (first as Record<string, unknown>).code
      : undefined;
  return typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)
    ? code
    : undefined;
}
