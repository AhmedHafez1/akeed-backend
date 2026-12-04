import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import request from 'supertest';
import type { RequestWithRawBody } from '../../../shared/models/request-with-raw-body.interface';
import {
  SHOPIFY_WEBHOOK_MAX_BODY_BYTES,
  applyShopifyWebhookEdge,
} from './shopify-webhook.edge';

@Controller()
class ProbeController {
  @Post('webhooks/shopify/orders-updated')
  @HttpCode(200)
  shopify(
    @Body() body: { note?: string },
    @Req() req: RequestWithRawBody,
  ): { noteLength: number; rawBytes: number } {
    return {
      noteLength: body.note?.length ?? 0,
      rawBytes: req.rawBody?.length ?? 0,
    };
  }

  @Post('other')
  @HttpCode(200)
  other(
    @Body() body: { note?: string },
    @Req() req: RequestWithRawBody,
  ): { noteLength: number; rawBytes: number } {
    return {
      noteLength: body.note?.length ?? 0,
      rawBytes: req.rawBody?.length ?? 0,
    };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('Shopify webhook edge', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, {
      rawBody: true,
      logger: false,
    });
    applyShopifyWebhookEdge(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];
  const body = (bytes: number) => JSON.stringify({ note: 'x'.repeat(bytes) });

  it('accepts an order over the app-wide 100 KB limit and keeps the raw bytes', async () => {
    const payload = body(600 * 1024);
    const res = await request(server())
      .post('/webhooks/shopify/orders-updated')
      .set('content-type', 'application/json')
      .send(payload)
      .expect(200);

    expect(res.body).toEqual({
      noteLength: 600 * 1024,
      rawBytes: Buffer.byteLength(payload),
    });
  });

  it('still refuses a body over its own limit', async () => {
    await request(server())
      .post('/webhooks/shopify/orders-updated')
      .set('content-type', 'application/json')
      .send(body(SHOPIFY_WEBHOOK_MAX_BODY_BYTES + 1))
      .expect(413);
  });

  it('leaves the app-wide parser and its limit in place for other routes', async () => {
    const small = body(10);
    const res = await request(server())
      .post('/other')
      .set('content-type', 'application/json')
      .send(small)
      .expect(200);
    expect(res.body).toEqual({
      noteLength: 10,
      rawBytes: Buffer.byteLength(small),
    });

    await request(server())
      .post('/other')
      .set('content-type', 'application/json')
      .send(body(600 * 1024))
      .expect(413);
  });
});
