import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DRIZZLE } from '../../infrastructure/database/database.provider';
import { OutboundWebhooksController } from './outbound-webhooks.controller';
import { OUTBOUND_WEBHOOK_QUEUE } from './outbound-webhooks.constants';
import { OutboundWebhooksModule } from './outbound-webhooks.module';

/**
 * Compiles the module as Nest does at boot, so a provider the controller's
 * guards or the services need but the module does not import fails here
 * rather than in production. The database, Redis and config are replaced.
 */
describe('OutboundWebhooksModule', () => {
  it('resolves every provider, guard and controller', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        OutboundWebhooksModule,
      ],
    })
      .overrideProvider(DRIZZLE)
      .useValue({})
      .overrideProvider(getQueueToken(OUTBOUND_WEBHOOK_QUEUE))
      .useValue({})
      .overrideProvider(ConfigService)
      .useValue({
        get: () => undefined,
        getOrThrow: (key: string) =>
          key.endsWith('_URL') ? 'https://example.com' : 'a'.repeat(64),
      })
      .compile();

    expect(moduleRef.get(OutboundWebhooksController)).toBeDefined();
    await moduleRef.close();
  });
});
