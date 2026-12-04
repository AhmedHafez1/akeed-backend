import type { IncomingMessage } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { json, type NextFunction, type Request, type Response } from 'express';

export const SHOPIFY_WEBHOOK_PATH = '/webhooks/shopify';

/**
 * An order with many line items, discounts or fulfillments can exceed the
 * app-wide 100 KB limit. The limit stays bounded so a body is still read in
 * memory before the HMAC guard runs.
 */
export const SHOPIFY_WEBHOOK_MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * The app-wide parser answers a large order 413 before the HMAC guard could
 * accept it, and Shopify drops the delivery after its retries. It keeps the
 * bytes the guard verifies.
 */
const parseJson = json({
  limit: SHOPIFY_WEBHOOK_MAX_BODY_BYTES,
  verify: (request: IncomingMessage & { rawBody?: Buffer }, _res, buffer) => {
    request.rawBody = buffer;
  },
});

/**
 * Wrapped, because the name matters: Nest skips its app-wide JSON parser when
 * any middleware is called `jsonParser`, which is what `json()` returns.
 */
export function shopifyWebhookBodyParser(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  parseJson(request, response, next);
}

/**
 * Mounts the parser ahead of Nest's own. Call it before the app is
 * initialised: Nest's parser then finds the body already read.
 */
export function applyShopifyWebhookEdge(app: INestApplication): void {
  app.use(SHOPIFY_WEBHOOK_PATH, shopifyWebhookBodyParser);
}
