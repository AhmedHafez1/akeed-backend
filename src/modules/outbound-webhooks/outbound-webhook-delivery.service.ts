import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  RestrictedHttpError,
  type RestrictedHttp,
} from '../../shared/http/restricted-http';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  OUTBOUND_WEBHOOK_MAX_RESPONSE_BYTES,
  OUTBOUND_WEBHOOK_RETENTION_DAYS,
  decideAttempt,
  type AttemptResult,
} from '../../shared/outbound-webhooks/outbound-webhook-delivery.policy';
import { buildSignatureHeader } from '../../shared/outbound-webhooks/outbound-webhook-signature';
import {
  OutboundWebhooksRepository,
  type OutboundWebhookEndpointRow,
  type OutboundWebhookEventRow,
} from '../../infrastructure/database/repositories/outbound-webhooks.repository';
import {
  OUTBOUND_WEBHOOK_CLAIM_BATCH,
  OUTBOUND_WEBHOOK_HTTP,
} from './outbound-webhooks.constants';
import { signingSecretsOf } from './outbound-webhook-secrets';

/** Most claim rounds one run makes, so a run always ends. */
const MAX_ROUNDS_PER_RUN = 10;

/**
 * Sends outbound webhook events. Each request is a fresh signature over the
 * stored payload's exact bytes with a fresh timestamp; the event id and the
 * payload never change between attempts.
 */
@Injectable()
export class OutboundWebhookDeliveryService {
  private readonly logger = new Logger(OutboundWebhookDeliveryService.name);

  constructor(
    private readonly repo: OutboundWebhooksRepository,
    @Inject(OUTBOUND_WEBHOOK_HTTP) private readonly http: RestrictedHttp,
    private readonly config: ConfigService,
  ) {}

  /** Replaced in tests. */
  clock: () => number = Date.now;

  /** Claims and delivers due events until none are left or the cap is hit. */
  async deliverDue(): Promise<number> {
    let handled = 0;
    for (let round = 0; round < MAX_ROUNDS_PER_RUN; round += 1) {
      const events = await this.repo.claimDue(OUTBOUND_WEBHOOK_CLAIM_BATCH);
      if (events.length === 0) break;
      await Promise.all(events.map((event) => this.deliverClaimed(event)));
      handled += events.length;
    }
    return handled;
  }

  async purge(): Promise<number> {
    return this.repo.purgeOlderThan(OUTBOUND_WEBHOOK_RETENTION_DAYS);
  }

  /** One claimed event: send once, record what happened. Never throws. */
  async deliverClaimed(event: OutboundWebhookEventRow): Promise<void> {
    try {
      const endpoint = await this.repo.findEndpoint(event.orgId);
      if (!endpoint || endpoint.id !== event.endpointId || !endpoint.enabled) {
        await this.settle(event, {
          state: 'skipped',
          statusCode: null,
          errorCode: 'endpoint_disabled',
        });
        return;
      }
      const now = this.clock();
      const expiresAt = Date.parse(event.expiresAt);
      if (now >= expiresAt) {
        await this.settle(event, {
          state: 'failed',
          statusCode: null,
          errorCode: 'expired',
        });
        return;
      }
      const result = await this.send(endpoint, event);
      const decision = decideAttempt(result, {
        attemptsMade: event.attempts,
        expiresAt,
        now: this.clock(),
      });
      await this.settle(event, decision);
    } catch (error) {
      // The lease frees the row; the next run tries again.
      this.logger.error(
        buildBackendLog(OutboundWebhookDeliveryService.name, {
          action: 'outbound-webhook-deliver',
          outcome: 'failure',
          orgId: event.orgId,
          eventId: event.id,
          ...normalizeError(error),
        }),
      );
    }
  }

  /** One signed POST. Transport and HTTP failures come back as a result. */
  async send(
    endpoint: OutboundWebhookEndpointRow,
    event: Pick<OutboundWebhookEventRow, 'id' | 'type' | 'payload'>,
  ): Promise<AttemptResult> {
    const secrets = signingSecretsOf(
      endpoint,
      this.encryptionKey(),
      this.clock(),
    );
    if (secrets.length === 0)
      return { kind: 'error', code: 'secret_unavailable' };
    const body = JSON.stringify(event.payload);
    const timestamp = Math.floor(this.clock() / 1000);
    try {
      const response = await this.http({
        url: endpoint.url,
        method: 'POST',
        contentType: 'application/json',
        body,
        maxResponseBytes: OUTBOUND_WEBHOOK_MAX_RESPONSE_BYTES,
        akeedHeaders: {
          'X-Akeed-Event-Id': event.id,
          'X-Akeed-Event-Type': event.type,
          'X-Akeed-Timestamp': String(timestamp),
          'X-Akeed-Signature': buildSignatureHeader(secrets, timestamp, body),
        },
      });
      return {
        kind: 'response',
        status: response.status,
        retryAfter: response.headers['retry-after'],
      };
    } catch (error) {
      if (error instanceof RestrictedHttpError) {
        // A response we refused to read in full still reached the receiver;
        // it is not a delivery we can confirm, so it is retried as a network fault.
        const code =
          error.code === 'response_too_large' ? 'network' : error.code;
        return { kind: 'error', code };
      }
      return { kind: 'error', code: 'network' };
    }
  }

  private async settle(
    event: OutboundWebhookEventRow,
    outcome: Parameters<OutboundWebhooksRepository['settle']>[1],
  ): Promise<void> {
    const recorded = await this.repo.settle(event, outcome);
    const fields = {
      action: 'outbound-webhook-deliver',
      outcome:
        outcome.state === 'delivered'
          ? ('success' as const)
          : ('failure' as const),
      orgId: event.orgId,
      eventId: event.id,
      eventType: event.type,
      attempt: event.attempts,
      state: outcome.state,
      statusCode: outcome.statusCode,
      ...(outcome.state === 'delivered'
        ? {}
        : { errorCode: outcome.errorCode }),
      ...(recorded ? {} : { reason: 'claim_lost' }),
    };
    if (outcome.state === 'delivered')
      this.logger.log(
        buildBackendLog(OutboundWebhookDeliveryService.name, fields),
      );
    else
      this.logger.warn(
        buildBackendLog(OutboundWebhookDeliveryService.name, fields),
      );
  }

  private encryptionKey(): string {
    return this.config.getOrThrow<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY');
  }
}
