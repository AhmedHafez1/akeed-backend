import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  assertRestrictedUrl,
  RestrictedHttpError,
  type RestrictedLookup,
} from '../../shared/http/restricted-http';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import {
  OUTBOUND_WEBHOOK_API_VERSION,
  OUTBOUND_WEBHOOK_EVENT_TYPES,
  OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
  isOutboundWebhookEventType,
} from '../../shared/outbound-webhooks/outbound-webhook-events';
import { generateEventId } from '../../shared/outbound-webhooks/outbound-webhook-signature';
import {
  OutboundWebhooksRepository,
  type OutboundWebhookEndpointRow,
  type OutboundWebhookEventRow,
} from '../../infrastructure/database/repositories/outbound-webhooks.repository';
import {
  assertOrganizationWriteAllowed,
  type OrganizationRole,
} from '../auth/organization-role';
import { OUTBOUND_WEBHOOK_LOOKUP } from './outbound-webhooks.constants';
import { issueSigningSecret } from './outbound-webhook-secrets';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';

export interface OutboundWebhookCaller {
  orgId: string;
  role: OrganizationRole;
}

export interface OutboundWebhookConfigDto {
  url: string;
  enabled: boolean;
  events: string[];
  secretLast4: string;
  secretRotatedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutboundWebhookDeliveryDto {
  id: string;
  type: string;
  /** The integrator's order reference the event carries; null for a test. */
  orderReference: string | null;
  state: string;
  attempts: number;
  lastStatusCode: number | null;
  lastErrorCode: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
}

export interface SaveOutboundWebhookInput {
  url: string;
  enabled: boolean;
  events: string[];
}

/** After a rotation the replaced secret keeps signing this long. */
export const SECRET_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;
const TEST_SEND_MIN_INTERVAL_MS = 10_000;
const MAX_DELIVERIES_LISTED = 50;

const ROLE_REQUIRED = {
  code: 'OUTBOUND_WEBHOOK_ROLE_REQUIRED',
  message: 'Only an owner or admin can change webhooks.',
};

function badRequest(code: string, message: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message,
    code,
  });
}

function toConfigDto(
  row: OutboundWebhookEndpointRow,
): OutboundWebhookConfigDto {
  return {
    url: row.url,
    enabled: row.enabled,
    events: row.events,
    secretLast4: row.secretLast4,
    secretRotatedAt: row.secretRotatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function orderReferenceOf(payload: unknown): string | null {
  const data =
    payload && typeof payload === 'object'
      ? (payload as { data?: unknown }).data
      : undefined;
  const reference =
    data && typeof data === 'object'
      ? (data as { externalOrderId?: unknown }).externalOrderId
      : undefined;
  return typeof reference === 'string' ? reference : null;
}

function toDeliveryDto(
  row: OutboundWebhookEventRow,
): OutboundWebhookDeliveryDto {
  return {
    id: row.id,
    type: row.type,
    orderReference: orderReferenceOf(row.payload),
    state: row.state,
    attempts: row.attempts,
    lastStatusCode: row.lastStatusCode,
    lastErrorCode: row.lastErrorCode,
    createdAt: row.createdAt,
    lastAttemptAt: row.lastAttemptAt,
    nextAttemptAt: row.state === 'pending' ? row.nextAttemptAt : null,
    deliveredAt: row.deliveredAt,
  };
}

/**
 * The merchant's webhook settings. Every call is scoped to the caller's
 * organization; the signing secret leaves only in the response that
 * creates or rotates it.
 */
@Injectable()
export class OutboundWebhooksService {
  private readonly logger = new Logger(OutboundWebhooksService.name);
  private readonly lastTestAt = new Map<string, number>();

  constructor(
    private readonly repo: OutboundWebhooksRepository,
    private readonly delivery: OutboundWebhookDeliveryService,
    private readonly config: ConfigService,
    @Inject(OUTBOUND_WEBHOOK_LOOKUP)
    private readonly lookup: RestrictedLookup | null,
  ) {}

  async get(
    caller: OutboundWebhookCaller,
  ): Promise<OutboundWebhookConfigDto | null> {
    const row = await this.repo.findEndpoint(caller.orgId);
    return row ? toConfigDto(row) : null;
  }

  /** Creates or updates the endpoint. A new endpoint returns its secret once. */
  async save(
    caller: OutboundWebhookCaller,
    input: SaveOutboundWebhookInput,
  ): Promise<{ config: OutboundWebhookConfigDto; signingSecret?: string }> {
    assertOrganizationWriteAllowed(caller.role, ROLE_REQUIRED);
    const events = this.checkedEvents(input.events);
    const url = await this.checkedUrl(input.url);
    const save = { orgId: caller.orgId, url, enabled: input.enabled, events };

    const existing = await this.repo.findEndpoint(caller.orgId);
    if (existing) {
      const updated = await this.repo.updateEndpoint(save);
      if (!updated) throw this.notConfigured();
      this.audit('outbound-webhook-update', caller.orgId, url);
      return { config: toConfigDto(updated) };
    }
    const secret = issueSigningSecret(this.encryptionKey());
    const created = await this.repo.createEndpoint(save, secret);
    if (!created)
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'A webhook was just created. Reload and try again.',
        code: 'OUTBOUND_WEBHOOK_ALREADY_EXISTS',
      });
    this.audit('outbound-webhook-create', caller.orgId, url);
    return { config: toConfigDto(created), signingSecret: secret.plaintext };
  }

  async rotateSecret(
    caller: OutboundWebhookCaller,
  ): Promise<{ config: OutboundWebhookConfigDto; signingSecret: string }> {
    assertOrganizationWriteAllowed(caller.role, ROLE_REQUIRED);
    const secret = issueSigningSecret(this.encryptionKey());
    const row = await this.repo.rotateSecret(
      caller.orgId,
      secret,
      SECRET_ROTATION_GRACE_MS,
    );
    if (!row) throw this.notConfigured();
    this.audit('outbound-webhook-rotate-secret', caller.orgId, row.url);
    return { config: toConfigDto(row), signingSecret: secret.plaintext };
  }

  async remove(caller: OutboundWebhookCaller): Promise<void> {
    assertOrganizationWriteAllowed(caller.role, ROLE_REQUIRED);
    const deleted = await this.repo.deleteEndpoint(caller.orgId);
    if (!deleted) throw this.notConfigured();
    this.audit('outbound-webhook-delete', caller.orgId, null);
  }

  async listDeliveries(
    caller: OutboundWebhookCaller,
    limit = 20,
  ): Promise<OutboundWebhookDeliveryDto[]> {
    const bounded = Math.min(
      Math.max(Math.trunc(limit) || 20, 1),
      MAX_DELIVERIES_LISTED,
    );
    const rows = await this.repo.listRecentEvents(caller.orgId, bounded);
    return rows.map(toDeliveryDto);
  }

  /**
   * One signed `webhook.test` POST now, recorded in the history. Works while
   * the endpoint is disabled, so a merchant can check it before turning on.
   */
  async sendTest(caller: OutboundWebhookCaller): Promise<{
    eventId: string;
    delivered: boolean;
    statusCode: number | null;
    errorCode: string | null;
  }> {
    assertOrganizationWriteAllowed(caller.role, ROLE_REQUIRED);
    const endpoint = await this.repo.findEndpoint(caller.orgId);
    if (!endpoint) throw this.notConfigured();
    const now = Date.now();
    const last = this.lastTestAt.get(caller.orgId);
    if (last !== undefined && now - last < TEST_SEND_MIN_INTERVAL_MS)
      throw new HttpException(
        {
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'Wait a few seconds before sending another test.',
          code: 'OUTBOUND_WEBHOOK_TEST_RATE_LIMITED',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.lastTestAt.set(caller.orgId, now);

    const id = generateEventId();
    const payload = {
      id,
      type: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
      apiVersion: OUTBOUND_WEBHOOK_API_VERSION,
      createdAt: new Date(now).toISOString(),
      data: { test: true },
    };
    await this.repo.insertTestEvent({
      id,
      orgId: caller.orgId,
      endpointId: endpoint.id,
      payload,
    });
    const event = { id, orgId: caller.orgId, attempts: 1 };
    const result = await this.delivery.send(endpoint, {
      id,
      type: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
      payload,
    });
    const delivered =
      result.kind === 'response' && result.status >= 200 && result.status < 300;
    const statusCode = result.kind === 'response' ? result.status : null;
    const errorCode = delivered
      ? null
      : result.kind === 'response'
        ? `http_${result.status}`
        : result.code;
    await this.repo.settle(
      event,
      delivered
        ? { state: 'delivered', statusCode: statusCode as number }
        : { state: 'failed', statusCode, errorCode: errorCode as string },
    );
    this.logger.log(
      buildBackendLog(OutboundWebhooksService.name, {
        action: 'outbound-webhook-test',
        outcome: delivered ? 'success' : 'failure',
        orgId: caller.orgId,
        eventId: id,
        statusCode,
        ...(errorCode ? { errorCode } : {}),
      }),
    );
    return { eventId: id, delivered, statusCode, errorCode };
  }

  private checkedEvents(events: unknown): string[] {
    if (
      !Array.isArray(events) ||
      events.length === 0 ||
      !events.every(isOutboundWebhookEventType)
    )
      throw badRequest(
        'OUTBOUND_WEBHOOK_EVENTS_INVALID',
        `Choose at least one of: ${OUTBOUND_WEBHOOK_EVENT_TYPES.join(', ')}.`,
      );
    return OUTBOUND_WEBHOOK_EVENT_TYPES.filter((type) => events.includes(type));
  }

  /** HTTPS on 443, no credentials, and only public addresses. */
  private async checkedUrl(raw: unknown): Promise<string> {
    const url = typeof raw === 'string' ? raw.trim() : '';
    if (!url || url.length > 2048)
      throw badRequest(
        'OUTBOUND_WEBHOOK_URL_INVALID',
        'Enter a valid HTTPS URL.',
      );
    try {
      await assertRestrictedUrl(url, this.lookup ?? undefined);
    } catch (error) {
      if (
        error instanceof RestrictedHttpError &&
        error.code === 'address_not_public'
      )
        throw badRequest(
          'OUTBOUND_WEBHOOK_URL_NOT_PUBLIC',
          'The URL must point to a public internet address.',
        );
      throw badRequest(
        'OUTBOUND_WEBHOOK_URL_INVALID',
        'Enter a valid HTTPS URL on the default port, without a username or password.',
      );
    }
    return new URL(url).toString();
  }

  private notConfigured(): NotFoundException {
    return new NotFoundException({
      statusCode: 404,
      error: 'Not Found',
      message: 'No webhook is set up yet.',
      code: 'OUTBOUND_WEBHOOK_NOT_CONFIGURED',
    });
  }

  private audit(action: string, orgId: string, url: string | null): void {
    this.logger.log(
      buildBackendLog(OutboundWebhooksService.name, {
        action,
        outcome: 'success',
        orgId,
        ...(url ? { host: new URL(url).hostname } : {}),
      }),
    );
  }

  private encryptionKey(): string {
    return this.config.getOrThrow<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY');
  }
}
