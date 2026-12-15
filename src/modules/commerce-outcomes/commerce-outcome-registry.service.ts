import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import {
  COMMERCE_OUTCOME_ADAPTERS,
  CUSTOMER_MESSAGE_RECONCILIATION,
  type CommerceOutcomeAction,
  type CommerceOutcomeAdapterRequest,
  type CommerceCancellationInspection,
  type CommerceOperationResolution,
  type CommerceOutcomeAdapter,
  type CommerceOutcomeDispatchCommand,
  type CommerceOutcomeDispatchResult,
  type CommerceOutcomeOperationResult,
} from '../../shared/commerce/commerce-outcome';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { isSyntheticOrder } from '../../shared/commerce/synthetic-order';
import { CommerceOutcomeSyncTracker } from './commerce-outcome-sync-tracker.service';
import { VerificationChangeRequestsRepository } from '../../infrastructure/database/repositories/verification-change-requests.repository';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';

import type {
  DepositCommerceOperation,
  DepositCommerceResult,
} from '../../shared/commerce/deposit-commerce-outcome';

const TAGGING_ACTIONS = new Set<CommerceOutcomeAction>([
  'customer_confirmation',
  'customer_cancellation',
  'merchant_cancellation_tagging',
  'automatic_no_reply_tagging',
  'automatic_no_whatsapp_tagging',
]);

type OutcomeOrder = NonNullable<
  Awaited<ReturnType<OrdersRepository['findForOutcomeDispatch']>>
>;

/** Akeed's current state for a store marker, read just before writing it. */
interface MarkerState {
  revision: string;
  request: Pick<
    CommerceOutcomeAdapterRequest,
    'changeRequestState' | 'customerMessageState'
  >;
}

/** Waits before trying a marker again while another worker holds it. */
const MARKER_BUSY_RETRY_MS = 3_000;

@Injectable()
export class CommerceOutcomeRegistryService {
  private readonly logger = new Logger(CommerceOutcomeRegistryService.name);
  private readonly adaptersByPlatform: ReadonlyMap<
    string,
    CommerceOutcomeAdapter
  >;

  constructor(
    private readonly ordersRepository: OrdersRepository,
    @Inject(COMMERCE_OUTCOME_ADAPTERS)
    adapters: readonly CommerceOutcomeAdapter[],
    // Absent where nothing tracks synchronization; dispatch is then exactly
    // what it was before sync states existed.
    @Optional() private readonly tracker?: CommerceOutcomeSyncTracker,
    @Optional()
    private readonly changeRequests?: VerificationChangeRequestsRepository,
    @Optional()
    private readonly customerMessages?: CustomerInquiriesRepository,
  ) {
    const adaptersByPlatform = new Map<string, CommerceOutcomeAdapter>();
    for (const adapter of adapters) {
      if (adaptersByPlatform.has(adapter.platformType)) {
        throw new Error(
          `Duplicate commerce outcome adapter for ${adapter.platformType}`,
        );
      }
      adaptersByPlatform.set(adapter.platformType, adapter);
    }
    this.adaptersByPlatform = adaptersByPlatform;
  }

  /** The platforms whose adapter can take this action. */
  platformsSupporting(action: CommerceOutcomeAction): string[] {
    return [...this.adaptersByPlatform.values()]
      .filter((adapter) => adapter.capabilities.has(action))
      .map((adapter) => adapter.platformType);
  }

  supports(platformType: string, action: CommerceOutcomeAction): boolean {
    return (
      this.adaptersByPlatform.get(platformType)?.capabilities.has(action) ??
      false
    );
  }

  async depositOutcome(
    command: Pick<
      CommerceOutcomeDispatchCommand,
      'orgId' | 'integrationId' | 'externalOrderId'
    >,
    operation: DepositCommerceOperation,
  ): Promise<DepositCommerceResult> {
    const order = await this.ordersRepository.findForOutcomeDispatch(command);
    const connection = order?.integration;
    if (
      !order ||
      order.orgId !== command.orgId ||
      order.integrationId !== command.integrationId ||
      order.externalOrderId !== command.externalOrderId ||
      !connection ||
      !connection.isActive ||
      connection.orgId !== command.orgId ||
      connection.id !== command.integrationId ||
      isSyntheticOrder(order)
    )
      return { outcome: 'rejected' };
    const adapter = this.adaptersByPlatform.get(connection.platformType);
    return (
      adapter?.executeDeposit?.(
        connection,
        command.externalOrderId,
        operation,
      ) ?? { outcome: 'rejected' }
    );
  }

  async dispatch(
    command: CommerceOutcomeDispatchCommand,
  ): Promise<CommerceOutcomeDispatchResult> {
    const order = await this.ordersRepository.findForOutcomeDispatch(command);

    if (
      !order ||
      order.orgId !== command.orgId ||
      order.integrationId !== command.integrationId ||
      order.externalOrderId !== command.externalOrderId ||
      !order.integration ||
      order.integration.id !== command.integrationId ||
      order.integration.orgId !== command.orgId
    ) {
      return this.complete(command, {
        status: 'permanent_failure',
        errorCode: 'source_identity_mismatch',
      });
    }

    const adapter = this.adaptersByPlatform.get(order.integration.platformType);
    const tracker =
      adapter?.tracksSynchronization === true &&
      (adapter.trackedActions?.has(command.action) ?? true) &&
      !isSyntheticOrder(order)
        ? this.tracker
        : undefined;

    if (
      order.integration.isActive !== true &&
      (adapter?.requiresActiveConnection ?? true)
    ) {
      const inactive: CommerceOutcomeOperationResult = {
        status: 'permanent_failure',
        errorCode: 'integration_inactive',
      };
      await tracker?.recordWithoutAttempt(command, order.id, inactive);
      return this.complete(command, inactive);
    }

    if (!adapter) {
      return this.complete(command, {
        status: 'unsupported',
        reason: 'adapter_not_registered',
      });
    }

    if (!adapter.capabilities.has(command.action)) {
      const unsupported: CommerceOutcomeOperationResult = {
        status: 'unsupported',
        reason: 'capability_not_supported',
      };
      await tracker?.recordWithoutAttempt(command, order.id, unsupported);
      return this.complete(command, unsupported);
    }

    if (isSyntheticOrder(order)) {
      return this.complete(command, { status: 'applied' });
    }

    if (
      command.action === 'change_request_reconciliation' &&
      adapter.tracksSynchronization
    ) {
      return this.reconcileMarker(command, order, adapter, {
        unavailable: 'change_request_context_unavailable',
        followUpWhenBusy: false,
        read: async () => {
          const current = await this.changeRequests?.platformState(
            command.correlationId,
            command.orgId,
            order.id,
          );
          return current
            ? {
                revision: current.revision,
                request: { changeRequestState: current },
              }
            : null;
        },
      });
    }

    if (
      command.action === CUSTOMER_MESSAGE_RECONCILIATION &&
      adapter.tracksSynchronization
    ) {
      return this.reconcileMarker(command, order, adapter, {
        unavailable: 'customer_message_context_unavailable',
        // A new message may land while another worker holds the marker; its
        // own request then finds the lease busy and must not be lost.
        followUpWhenBusy: true,
        read: async () => {
          if (!this.customerMessages) return null;
          const unread = await this.customerMessages.orderHasUnread(
            command.orgId,
            order.id,
          );
          return {
            revision: unread ? 'unread' : 'read',
            request: { customerMessageState: { unread } },
          };
        },
      });
    }

    // An old outcome retry cannot put a retired status back after a change
    // request or a fresh confirmation cycle. Only capable adapters reconcile markers.
    if (
      TAGGING_ACTIONS.has(command.action) &&
      adapter.capabilities.has('change_request_reconciliation')
    ) {
      const current = await this.changeRequests?.platformState(
        command.correlationId,
        command.orgId,
        order.id,
      );
      if (current) {
        const actionMatches =
          !current.open &&
          ((command.action === 'customer_confirmation' &&
            current.status === 'confirmed') ||
            ([
              'customer_cancellation',
              'merchant_cancellation_tagging',
            ].includes(command.action) &&
              current.status === 'canceled') ||
            (command.action === 'automatic_no_reply_tagging' &&
              current.status === 'no_reply') ||
            (command.action === 'automatic_no_whatsapp_tagging' &&
              current.status === 'no_whatsapp'));
        const result: CommerceOutcomeOperationResult = actionMatches
          ? await this.dispatch({
              ...command,
              action: 'change_request_reconciliation',
              skipIfSynced: false,
            })
          : { status: 'permanent_failure', errorCode: 'outcome_superseded' };
        await tracker?.recordWithoutAttempt(command, order.id, result);
        return this.complete(command, result);
      }
    }

    if (
      command.skipIfSynced &&
      (await tracker?.isSettledOrScheduled(command, order.id))
    ) {
      return this.complete(command, { status: 'applied' });
    }

    const sync = await tracker?.begin(command, order.id);
    try {
      const result = await adapter.execute({
        ...command,
        connection: order.integration,
      });
      await tracker?.settle(sync, command, result);
      return this.complete(command, result);
    } catch (error: unknown) {
      this.logger.error(
        buildBackendLog(CommerceOutcomeRegistryService.name, {
          action: 'commerce-outcome-adapter-execute',
          outcome: 'failure',
          orgId: command.orgId,
          integrationId: command.integrationId,
          orderId: command.externalOrderId,
          commerceAction: command.action,
          correlationId: command.correlationId,
          platformType: order.integration.platformType,
          synchronizationState: 'retryable_failure',
          ...normalizeError(error),
        }),
      );
      const failed: CommerceOutcomeOperationResult = {
        status: 'retryable_failure',
        errorCode: 'adapter_execution_failed',
      };
      await tracker?.settle(sync, command, failed);
      return this.complete(command, failed);
    }
  }

  /**
   * The store's view of the order before (and after) an automatic
   * cancellation, through the same identity and connection checks as
   * `dispatch`. A test order is always cancellable.
   */
  async inspectForCancellation(
    command: CommerceOutcomeDispatchCommand,
  ): Promise<CommerceCancellationInspection> {
    const target = await this.loadInspectionTarget(command);
    if ('inspection' in target) return target.inspection;
    const { adapter, order } = target;
    if (isSyntheticOrder(order)) return { state: 'cancellable' };
    if (!adapter.inspectForCancellation) {
      return { state: 'unsupported', reason: 'inspection_not_supported' };
    }
    try {
      return await adapter.inspectForCancellation({
        ...command,
        connection: order.integration,
      });
    } catch (error: unknown) {
      this.logger.error(
        buildBackendLog(CommerceOutcomeRegistryService.name, {
          action: 'commerce-outcome-inspect',
          outcome: 'failure',
          orgId: command.orgId,
          integrationId: command.integrationId,
          correlationId: command.correlationId,
          platformType: order.integration.platformType,
          ...normalizeError(error),
        }),
      );
      return {
        state: 'retryable_failure',
        errorCode: 'adapter_inspect_failed',
      };
    }
  }

  /** Whether an asynchronous store operation the adapter started finished. */
  async resolveOperation(
    command: CommerceOutcomeDispatchCommand,
    providerOperationId: string,
  ): Promise<CommerceOperationResolution> {
    const target = await this.loadInspectionTarget(command);
    if ('inspection' in target) {
      return target.inspection.state === 'permanent_failure'
        ? { state: 'failed', errorCode: target.inspection.errorCode }
        : { state: 'unsupported' };
    }
    const { adapter, order } = target;
    if (isSyntheticOrder(order)) return { state: 'done' };
    if (!adapter.resolveOperation) return { state: 'unsupported' };
    try {
      return await adapter.resolveOperation(
        { ...command, connection: order.integration },
        providerOperationId,
      );
    } catch (error: unknown) {
      this.logger.error(
        buildBackendLog(CommerceOutcomeRegistryService.name, {
          action: 'commerce-outcome-resolve-operation',
          outcome: 'failure',
          orgId: command.orgId,
          integrationId: command.integrationId,
          correlationId: command.correlationId,
          providerOperationId,
          ...normalizeError(error),
        }),
      );
      return { state: 'running' };
    }
  }

  /**
   * Moves a store marker to Akeed's current state. One worker per order and
   * marker holds a lease; the state is read again before and after the write,
   * and a change in between schedules another pass, so the last write always
   * matches what Akeed holds by the time the row settles.
   */
  private async reconcileMarker(
    command: CommerceOutcomeDispatchCommand,
    order: OutcomeOrder,
    adapter: CommerceOutcomeAdapter,
    marker: {
      unavailable: string;
      followUpWhenBusy: boolean;
      read: () => Promise<MarkerState | null>;
    },
  ): Promise<CommerceOutcomeDispatchResult> {
    const current = await marker.read();
    if (!current || !this.tracker || !order.integration)
      return this.complete(command, {
        status: 'permanent_failure',
        errorCode: marker.unavailable,
      });
    const claim = await this.tracker.claimReconciliation(
      command,
      order.id,
      current.revision,
    );
    if (claim.kind === 'busy') {
      if (marker.followUpWhenBusy)
        await this.tracker
          .scheduleNow(claim.row, MARKER_BUSY_RETRY_MS)
          .catch((error: unknown) =>
            this.logger.error(
              buildBackendLog(CommerceOutcomeRegistryService.name, {
                action: 'commerce-outcome-marker-follow-up',
                outcome: 'failure',
                orgId: command.orgId,
                integrationId: command.integrationId,
                commerceAction: command.action,
                ...normalizeError(error),
              }),
            ),
          );
      return this.complete(command, {
        status: 'retryable_failure',
        errorCode: 'sync_in_progress',
        retryAfterMs: MARKER_BUSY_RETRY_MS,
      });
    }
    const beforeWrite = await marker.read();
    if (beforeWrite?.revision !== current.revision) {
      const superseded: CommerceOutcomeOperationResult = {
        status: 'retryable_failure',
        errorCode: 'sync_revision_changed',
        retryAfterMs: 0,
      };
      if (claim.kind === 'claimed')
        await this.tracker.settle(
          claim.row,
          { ...command, retryInBackground: true },
          superseded,
        );
      return this.complete(command, superseded);
    }
    if (claim.kind === 'settled')
      return this.complete(command, { status: 'applied' });
    let result: CommerceOutcomeOperationResult;
    try {
      result = await adapter.execute({
        ...command,
        connection: order.integration,
        ...current.request,
      });
    } catch (error) {
      this.logger.warn(
        buildBackendLog(CommerceOutcomeRegistryService.name, {
          action:
            command.action === 'change_request_reconciliation'
              ? 'change-request-platform-reconcile'
              : 'commerce-outcome-marker-reconcile',
          outcome: 'retry',
          orgId: command.orgId,
          commerceAction: command.action,
          ...normalizeError(error),
        }),
      );
      result = { status: 'retryable_failure', errorCode: 'source_unavailable' };
    }
    const after = await marker.read();
    if (after?.revision !== current.revision)
      result = {
        status: 'retryable_failure',
        errorCode: 'sync_revision_changed',
        retryAfterMs: 0,
      };
    await this.tracker.settle(
      claim.row,
      { ...command, retryInBackground: true },
      result,
    );
    return this.complete(command, result);
  }

  private async loadInspectionTarget(
    command: CommerceOutcomeDispatchCommand,
  ): Promise<
    | { inspection: CommerceCancellationInspection }
    | {
        adapter: CommerceOutcomeAdapter;
        order: OutcomeOrder & {
          integration: NonNullable<OutcomeOrder['integration']>;
        };
      }
  > {
    const order = await this.ordersRepository.findForOutcomeDispatch(command);
    if (
      !order ||
      order.orgId !== command.orgId ||
      order.integrationId !== command.integrationId ||
      order.externalOrderId !== command.externalOrderId ||
      !order.integration ||
      order.integration.id !== command.integrationId ||
      order.integration.orgId !== command.orgId
    ) {
      return {
        inspection: {
          state: 'permanent_failure',
          errorCode: 'source_identity_mismatch',
        },
      };
    }
    const adapter = this.adaptersByPlatform.get(order.integration.platformType);
    if (
      order.integration.isActive !== true &&
      (adapter?.requiresActiveConnection ?? true)
    ) {
      return {
        inspection: {
          state: 'permanent_failure',
          errorCode: 'integration_inactive',
        },
      };
    }
    if (!adapter || !adapter.capabilities.has(command.action)) {
      return {
        inspection: {
          state: 'unsupported',
          reason: 'capability_not_supported',
        },
      };
    }
    return { adapter, order: { ...order, integration: order.integration } };
  }

  private complete(
    command: CommerceOutcomeDispatchCommand,
    operation: CommerceOutcomeOperationResult,
  ): CommerceOutcomeDispatchResult {
    const outcome =
      operation.status === 'applied' ||
      operation.status === 'accepted_without_reference'
        ? 'success'
        : operation.status === 'unsupported'
          ? 'skipped'
          : operation.status === 'pending_provider_operation' ||
              operation.status === 'retryable_failure'
            ? 'retry'
            : 'failure';

    this.logger.log(
      buildBackendLog(CommerceOutcomeRegistryService.name, {
        action: 'commerce-outcome-dispatch',
        outcome,
        orgId: command.orgId,
        integrationId: command.integrationId,
        orderId: command.externalOrderId,
        commerceAction: command.action,
        correlationId: command.correlationId,
        synchronizationState: operation.status,
        providerOperationId:
          operation.status === 'pending_provider_operation'
            ? operation.providerOperationId
            : undefined,
        reason:
          operation.status === 'unsupported' ? operation.reason : undefined,
        errorCode:
          operation.status === 'retryable_failure' ||
          operation.status === 'permanent_failure'
            ? operation.errorCode
            : undefined,
      }),
    );

    return { ...operation, ...command };
  }
}
