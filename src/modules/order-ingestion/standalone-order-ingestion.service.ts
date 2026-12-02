import { Injectable, Logger } from '@nestjs/common';
import {
  ManualOrderAcceptanceStateError,
  ManualOrderIdentityConflictError,
  ManualOrderIngestionRepository,
  ManualOrderPayloadConflictError,
  type AcceptanceRowResult,
  type ManualOrderAcceptanceInput,
  type ManualOrderAcceptanceResult,
} from '../../infrastructure/database/repositories/manual-order-ingestion.repository';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import {
  buildStandaloneOrderEnvelope,
  type CanonicalOrderInput,
  type StandaloneIngestionChannel,
  type StandaloneOrderEnvelope,
} from '../../shared/commerce/standalone-order-envelope';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import {
  DispatchOutcome,
  WebhookDispatchService,
} from '../webhook-queue/webhook-dispatch.service';
import { namespaceIdempotencyKey } from './standalone-ingestion-keys';
import {
  StandaloneIngestionAcceptanceError,
  StandaloneIngestionConflictError,
  StandaloneIngestionDispatchError,
  StandaloneIngestionExternalIdConflictError,
} from './standalone-order-ingestion.errors';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { assertSendReady } from './standalone-readiness-gate';
import { StandaloneSendReadinessService } from './standalone-send-readiness.service';
import {
  StandaloneSourceResolver,
  type StandaloneIntegrationSourceCodeMap,
  type StandaloneSource,
  type StandaloneSourceCodeMap,
} from './standalone-source-resolver';
import type {
  AcceptManyInput,
  AcceptManyOptions,
  AcceptManyRowResult,
  AcceptOneOptions,
  AcceptOneResult,
  IntegrationIngestionPrincipal,
  StandaloneIngestionContext,
  StandaloneIngestionPrincipal,
  SubmitOneOptions,
} from './standalone-order-ingestion.types';

/**
 * Log actions per channel. Manual keeps the names it has always logged under
 * so existing searches and alerts still match.
 */
const LOG_ACTION_PREFIX: Record<StandaloneIngestionChannel, string> = {
  manual: 'manual-order',
  bulk_import: 'bulk-import-order',
  api: 'api-order',
};

/**
 * The one ingestion command for Standalone orders.
 *
 * Channel adapters (the manual form, file import, the server API) only
 * translate their input into a `CanonicalOrderInput`. Everything after that --
 * the source and readiness gates of a single submission, the envelope and
 * fingerprint, idempotent acceptance, the optional hold and the dispatch --
 * happens here, so no channel can build its own payload, write orders or
 * events, or start a verification by another route.
 */
@Injectable()
export class StandaloneOrderIngestionService {
  private readonly logger = new Logger(StandaloneOrderIngestionService.name);

  constructor(
    private readonly acceptance: ManualOrderIngestionRepository,
    private readonly dispatcher: WebhookDispatchService,
    private readonly verificationsRepo: VerificationsRepository,
    private readonly sourceResolver: StandaloneSourceResolver,
    private readonly readiness: StandaloneSendReadinessService,
  ) {}

  /**
   * Refuses viewers. Exposed on its own so a channel can keep its request
   * validation between the role check and the source lookup.
   */
  assertWritableRole(
    user: AuthenticatedUser,
    codes: StandaloneSourceCodeMap,
  ): void {
    this.sourceResolver.assertWritableRole(user, codes);
  }

  /** The single Standalone source the caller may write orders into. */
  resolveWritableSource(
    user: AuthenticatedUser,
    codes: StandaloneSourceCodeMap,
  ): Promise<StandaloneSource> {
    return this.sourceResolver.resolveWritable(user, codes);
  }

  /**
   * Submit one order that will be sent at once: resolve the caller's source,
   * refuse while that source cannot send, then accept.
   *
   * Every single-order channel enters here, so the manual form and the API
   * refuse the same situations in the same order and differ only in the codes
   * they answer with. A session user is resolved by organization and role, an
   * integration principal by the integration its credential was issued for;
   * both end in the same `StandaloneIngestionContext`.
   */
  submitOne(
    principal: AuthenticatedUser,
    input: CanonicalOrderInput,
    options: SubmitOneOptions<StandaloneSourceCodeMap>,
  ): Promise<AcceptOneResult>;
  submitOne(
    principal: IntegrationIngestionPrincipal,
    input: CanonicalOrderInput,
    options: SubmitOneOptions<StandaloneIntegrationSourceCodeMap>,
  ): Promise<AcceptOneResult>;
  async submitOne(
    principal: StandaloneIngestionPrincipal,
    input: CanonicalOrderInput,
    options:
      | SubmitOneOptions<StandaloneSourceCodeMap>
      | SubmitOneOptions<StandaloneIntegrationSourceCodeMap>,
  ): Promise<AcceptOneResult> {
    const { codes, ...acceptOptions } = options;
    const source =
      'integrationId' in principal
        ? await this.sourceResolver.resolveForIntegration(
            principal.orgId,
            principal.integrationId,
            codes.source,
          )
        : await this.sourceResolver.resolveWritable(
            principal,
            codes.source as StandaloneSourceCodeMap,
          );
    const ctx: StandaloneIngestionContext = { orgId: principal.orgId, source };
    const readiness = await this.readiness.evaluate(source, { required: 1 });
    // A source that cannot send refuses new orders only. A retry of a request
    // it already accepted, or an order it already has, sends nothing new and
    // is answered from what is stored. Otherwise a response lost on the
    // store's last credit would be retried into a credit refusal for an order
    // that was accepted and sent.
    if (
      readiness.blockers.length > 0 &&
      !(await this.isAlreadyStored(ctx, input, acceptOptions))
    ) {
      assertSendReady(readiness.blockers, codes.readiness);
    }
    return this.acceptOne(ctx, input, acceptOptions);
  }

  private isAlreadyStored(
    ctx: StandaloneIngestionContext,
    input: CanonicalOrderInput,
    options: AcceptOneOptions,
  ): Promise<boolean> {
    return this.acceptance.isKnown(
      this.toAcceptanceInput(
        ctx,
        buildStandaloneOrderEnvelope({
          ingestionType: options.channel,
          order: input,
          extras: options.envelopeExtras,
        }),
        {
          channel: options.channel,
          idempotencyKey: options.idempotencyKey,
          sourceReference: input.sourceReference,
        },
      ),
    );
  }

  async acceptOne(
    ctx: StandaloneIngestionContext,
    input: CanonicalOrderInput,
    options: AcceptOneOptions,
  ): Promise<AcceptOneResult> {
    const { channel } = options;
    const logPrefix = LOG_ACTION_PREFIX[channel];
    const envelope = buildStandaloneOrderEnvelope({
      ingestionType: channel,
      order: input,
      extras: options.envelopeExtras,
    });

    let acceptance: ManualOrderAcceptanceResult;
    try {
      acceptance = await this.acceptance.accept(
        this.toAcceptanceInput(ctx, envelope, {
          channel,
          idempotencyKey: options.idempotencyKey,
          sourceReference: input.sourceReference,
          hold: options.hold,
        }),
      );
    } catch (error) {
      if (error instanceof ManualOrderPayloadConflictError) {
        throw new StandaloneIngestionConflictError();
      }
      if (error instanceof ManualOrderIdentityConflictError) {
        throw new StandaloneIngestionExternalIdConflictError();
      }
      this.logger.error(
        buildBackendLog(StandaloneOrderIngestionService.name, {
          action: `${logPrefix}-accept`,
          outcome: 'failure',
          channel,
          orgId: ctx.orgId,
          integrationId: ctx.source.id,
          reason:
            error instanceof ManualOrderAcceptanceStateError
              ? 'acceptance_state_invalid'
              : 'database_failure',
          ...normalizeError(error),
        }),
      );
      throw new StandaloneIngestionAcceptanceError();
    }

    if (options.hold) {
      this.logger.log(
        buildBackendLog(StandaloneOrderIngestionService.name, {
          action: `${logPrefix}-hold`,
          outcome: 'success',
          channel,
          orgId: ctx.orgId,
          integrationId: ctx.source.id,
          orderId: acceptance.order.id,
          webhookEventId: acceptance.eventId,
          holdGroupId: options.hold.groupId,
          duplicate: acceptance.duplicate,
        }),
      );
      return {
        orderId: acceptance.order.id,
        eventId: acceptance.eventId,
        duplicate: acceptance.duplicate,
        held: true,
      };
    }

    // An order recognised by its external identity under a new key belongs to
    // another request's event, possibly another channel's. This request has
    // nothing of its own to dispatch, and dispatching that event would start
    // an import the merchant is still holding or has withdrawn.
    if (acceptance.replay !== 'external_id') {
      // `dispatchById` reports 'not_claimed' and 'failed' by returning them,
      // not by throwing. Discarding the return value meant an order whose job
      // never reached the queue still answered 202 "accepted" and logged
      // success, which is why these failures were invisible from both the UI
      // and the logs.
      let outcome: DispatchOutcome;
      try {
        outcome = await this.dispatcher.dispatchById(acceptance.eventId);
      } catch (error) {
        this.logger.error(
          buildBackendLog(StandaloneOrderIngestionService.name, {
            action: `${logPrefix}-dispatch`,
            outcome: 'failure',
            channel,
            orgId: ctx.orgId,
            integrationId: ctx.source.id,
            orderId: acceptance.order.id,
            webhookEventId: acceptance.eventId,
            ...normalizeError(error),
          }),
        );
        outcome = 'failed';
      }
      // A retry after a lost response is not claimed either: the first
      // request queued the event, so there is nothing left to recover and
      // nothing to report as a failure.
      const recovered =
        outcome === 'not_claimed' &&
        (await this.alreadyDispatched(acceptance.eventId));
      if (outcome !== 'dispatched' && !recovered) {
        this.logger.error(
          buildBackendLog(StandaloneOrderIngestionService.name, {
            action: `${logPrefix}-dispatch`,
            outcome: 'failure',
            reason: outcome,
            channel,
            orgId: ctx.orgId,
            integrationId: ctx.source.id,
            orderId: acceptance.order.id,
            webhookEventId: acceptance.eventId,
          }),
        );
        // The order and its event are committed, so retrying with the same
        // key takes the duplicate branch of `accept()` and re-dispatches that
        // same event. The retry cannot create a second order.
        throw new StandaloneIngestionDispatchError();
      }
    }

    let verificationId: string | undefined;
    try {
      verificationId = (
        await this.verificationsRepo.findByOrderId(acceptance.order.id)
      )?.id;
    } catch (error) {
      this.logger.warn(
        buildBackendLog(StandaloneOrderIngestionService.name, {
          action: `${logPrefix}-verification-read`,
          outcome: 'failure',
          channel,
          orgId: ctx.orgId,
          integrationId: ctx.source.id,
          orderId: acceptance.order.id,
          ...normalizeError(error),
        }),
      );
    }

    this.logger.log(
      buildBackendLog(StandaloneOrderIngestionService.name, {
        action: `${logPrefix}-accept`,
        outcome: 'success',
        channel,
        orgId: ctx.orgId,
        integrationId: ctx.source.id,
        orderId: acceptance.order.id,
        webhookEventId: acceptance.eventId,
        duplicate: acceptance.duplicate,
        ...(acceptance.replay ? { replay: acceptance.replay } : {}),
      }),
    );
    return {
      orderId: acceptance.order.id,
      eventId: acceptance.eventId,
      ...(verificationId ? { verificationId } : {}),
      duplicate: acceptance.duplicate,
      held: false,
    };
  }

  /** A failed read is not proof of a dispatch, so it stays a dispatch failure. */
  private async alreadyDispatched(eventId: string): Promise<boolean> {
    try {
      return await this.dispatcher.isAlreadyDispatched(eventId);
    } catch {
      return false;
    }
  }

  /**
   * Accept a batch of orders, held, in one command.
   *
   * The batch sibling of `acceptOne`: same envelope, same fingerprint, same
   * acceptance core, and no dispatch at all. Results come back in input order
   * so the caller can pair them with its own rows without matching on ids.
   */
  async acceptMany(
    ctx: StandaloneIngestionContext,
    inputs: AcceptManyInput[],
    options: AcceptManyOptions,
  ): Promise<AcceptManyRowResult[]> {
    const { channel, hold } = options;
    const logPrefix = LOG_ACTION_PREFIX[channel];
    const startedAt = Date.now();

    const acceptanceInputs = inputs.map((input) =>
      this.toAcceptanceInput(
        ctx,
        buildStandaloneOrderEnvelope({
          ingestionType: channel,
          order: input.order,
          extras: input.envelopeExtras,
        }),
        {
          channel,
          idempotencyKey: input.idempotencyKey,
          hold,
          sourceReference: input.order.sourceReference,
        },
      ),
    );

    let accepted: AcceptanceRowResult[];
    try {
      accepted = await this.acceptance.acceptMany(acceptanceInputs, { hold });
    } catch (error) {
      if (error instanceof ManualOrderPayloadConflictError) {
        throw new StandaloneIngestionConflictError();
      }
      this.logger.error(
        buildBackendLog(StandaloneOrderIngestionService.name, {
          action: `${logPrefix}-accept-chunk`,
          outcome: 'failure',
          channel,
          orgId: ctx.orgId,
          integrationId: ctx.source.id,
          holdGroupId: hold.groupId,
          rows: inputs.length,
          reason:
            error instanceof ManualOrderAcceptanceStateError
              ? 'acceptance_state_invalid'
              : 'database_failure',
          ...normalizeError(error),
        }),
      );
      throw new StandaloneIngestionAcceptanceError();
    }

    const results: AcceptManyRowResult[] = accepted.map((row) =>
      row.status === 'accepted'
        ? {
            status: 'accepted' as const,
            orderId: row.order.id,
            eventId: row.eventId,
            duplicate: row.duplicate,
          }
        : { status: 'already_imported' as const },
    );

    this.logger.log(
      buildBackendLog(StandaloneOrderIngestionService.name, {
        action: `${logPrefix}-accept-chunk`,
        outcome: 'success',
        channel,
        orgId: ctx.orgId,
        integrationId: ctx.source.id,
        holdGroupId: hold.groupId,
        rows: inputs.length,
        accepted: results.filter((row) => row.status === 'accepted').length,
        alreadyImported: results.filter(
          (row) => row.status === 'already_imported',
        ).length,
        durationMs: Date.now() - startedAt,
      }),
    );
    return results;
  }

  /**
   * The one place an envelope becomes rows for the acceptance repository.
   *
   * Shared by `acceptOne` and `acceptMany` so a single order and a batch row
   * can never drift in what they persist -- only the `hold` differs.
   */
  private toAcceptanceInput(
    ctx: StandaloneIngestionContext,
    envelope: StandaloneOrderEnvelope,
    options: {
      channel: StandaloneIngestionChannel;
      idempotencyKey: string;
      hold?: { groupId: string };
      sourceReference?: string;
    },
  ): ManualOrderAcceptanceInput {
    const { canonicalOrder, submissionFingerprint, rawPayload } = envelope;
    return {
      event: {
        idempotencyKey: namespaceIdempotencyKey(
          options.channel,
          options.idempotencyKey,
        ),
        storeDomain: ctx.source.platformStoreUrl,
        orgId: ctx.orgId,
        integrationId: ctx.source.id,
        rawPayload,
        submissionFingerprint,
        ...(options.hold ? { hold: options.hold } : {}),
      },
      order: {
        orgId: ctx.orgId,
        integrationId: ctx.source.id,
        externalOrderId: canonicalOrder.externalOrderId,
        orderNumber: canonicalOrder.orderNumber,
        customerPhone: canonicalOrder.customerPhone,
        customerName: canonicalOrder.customerName,
        totalPrice: canonicalOrder.totalPrice,
        currency: canonicalOrder.currency,
        paymentMethod: canonicalOrder.paymentMethod,
        rawPayload,
        isTest: false,
        ...(options.sourceReference
          ? { sourceReference: options.sourceReference }
          : {}),
      },
    };
  }
}
