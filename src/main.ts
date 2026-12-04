import { NestFactory, HttpAdapterHost } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './shared/filters/global-exception.filter';
import { runMigrations } from './infrastructure/database/migrate';
import { applyOrderApiEdge } from './modules/order-api/edge/order-api.edge';
import { applyWooCommerceWebhookEdge } from './infrastructure/spokes/woocommerce/woocommerce-webhook.edge';
import { applyMetaWebhookEdge } from './infrastructure/spokes/meta/meta-webhook.edge';
import { applyShopifyWebhookEdge } from './infrastructure/spokes/shopify/shopify-webhook.edge';
import {
  buildBackendLog,
  normalizeError,
} from './shared/logging/backend-log.util';

const logger = new Logger('Bootstrap');

async function bootstrap() {
  await runMigrations();

  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  // Before anything else registers middleware: the order API reads its body
  // under its own size limit, ahead of the app-wide parser.
  applyOrderApiEdge(app);
  // Likewise: WooCommerce deliveries are read as raw bytes, whatever their
  // content type.
  applyWooCommerceWebhookEdge(app);
  // Likewise: Meta sends bodies larger than the app-wide limit.
  applyMetaWebhookEdge(app);
  // Likewise: a large Shopify order is over the app-wide limit.
  applyShopifyWebhookEdge(app);
  const adapterHost = app.get(HttpAdapterHost);
  app.useGlobalFilters(new GlobalExceptionFilter(adapterHost));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap().catch((err) => {
  logger.error(
    buildBackendLog('Bootstrap', {
      action: 'bootstrap',
      outcome: 'failure',
      ...normalizeError(err),
    }),
  );
  process.exit(1);
});
