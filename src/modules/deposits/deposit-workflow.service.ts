import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DepositDeadlineQueue } from './deposit-queue';
import { ConfigService } from '@nestjs/config';
import {
  DepositWorkflowRepository,
  type DepositActionInput,
  type DepositPatch,
} from '../../infrastructure/database/repositories/deposit-workflow.repository';
import type { VerificationDepositRecord } from '../../infrastructure/database/repositories/verification-deposits.repository';
import { DepositReceiptsRepository } from '../../infrastructure/database/repositories/deposit-receipts.repository';
import {
  DEPOSIT_RECEIPT_STORAGE,
  type DepositReceiptStorage,
} from '../../shared/ports/deposit-receipt-storage.port';
import { assertOrganizationWriteAllowed } from '../auth/organization-role';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import type { DepositReceiptState } from '../../shared/deposits/deposit-handoff';
import { readDepositRequestsConfig } from '../../shared/config/deposit-requests.config';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import type {
  DepositCommerceOperation,
  DepositOrderSnapshot,
} from '../../shared/commerce/deposit-commerce-outcome';
import {
  calculateDepositBalance,
  depositActions,
  depositActionPatch,
  SYNC_PENDING,
} from './deposit-workflow.policy';

type Context = NonNullable<
  Awaited<ReturnType<DepositWorkflowRepository['context']>>
>;

@Injectable()
export class DepositWorkflowService {
  private readonly logger = new Logger(DepositWorkflowService.name);

  constructor(
    private readonly deposits: DepositWorkflowRepository,
    private readonly receipts: DepositReceiptsRepository,
    @Inject(DEPOSIT_RECEIPT_STORAGE)
    private readonly storage: DepositReceiptStorage,
    private readonly outcomes: CommerceOutcomeRegistryService,
    private readonly config: ConfigService,
    private readonly deadlines: DepositDeadlineQueue,
  ) {}

  async get(user: AuthenticatedUser, verificationId: string) {
    const row = await this.find(user, verificationId);
    const receipt = await this.receipts.latest(user.orgId, row.id);
    return {
      ...depositView(row, user.role !== 'viewer', receipt?.state ?? null),
      receipt: receipt
        ? {
            id: receipt.id,
            state: receipt.state,
            contentType: receipt.content_type,
            expiresAt: receipt.expires_at,
            failureCode: receipt.failure_code,
            receivedAt: new Date(receipt.received_at).toISOString(),
          }
        : null,
    };
  }

  async sign(
    user: AuthenticatedUser,
    verificationId: string,
    receiptId: string,
  ) {
    const row = await this.find(user, verificationId);
    const context = await this.deposits.context(user.orgId, row.id);
    if (!context?.active) return this.notFound();
    const receipt = await this.receipts.latest(user.orgId, row.id);
    if (
      receipt?.id !== receiptId ||
      receipt.state !== 'saved' ||
      !receipt.content_type
    )
      throw new NotFoundException({
        code: 'DEPOSIT_NOT_FOUND',
        message: 'Receipt is unavailable.',
      });
    const expiresIn = Math.min(
      60,
      Math.floor((new Date(receipt.expires_at).getTime() - Date.now()) / 1000),
    );
    if (expiresIn < 1)
      throw new NotFoundException({
        code: 'DEPOSIT_NOT_FOUND',
        message: 'Receipt is unavailable.',
      });
    const url = await this.storage.sign(
      receipt.id,
      receipt.content_type,
      expiresIn,
    );
    const current = await this.receipts.latest(user.orgId, row.id);
    if (current?.id !== receipt.id || current.state !== 'saved')
      throw new NotFoundException({
        code: 'DEPOSIT_NOT_FOUND',
        message: 'Receipt is unavailable.',
      });
    return { url, expiresIn };
  }

  async decide(
    user: AuthenticatedUser,
    verificationId: string,
    input: DepositActionInput,
  ) {
    assertOrganizationWriteAllowed(user.role, {
      code: 'VERIFICATION_ROLE_REQUIRED',
      message: 'Your role cannot make deposit decisions.',
    });
    const result = await this.deposits.decide(
      user.orgId,
      verificationId,
      user.userId,
      input,
      (row) => depositActionPatch(row, input.action, user.userId, new Date()),
    );
    if (result === 'missing') this.notFound();
    if (result === 'conflict')
      throw new ConflictException({
        code: 'DEPOSIT_STATE_CONFLICT',
        message: 'The deposit changed. Refresh and try again.',
      });
    const deposit = await this.get(user, verificationId);
    if (input.action === 'reject' && deposit.dueAt)
      await this.deadlines.schedule(user.orgId, deposit.id, deposit.dueAt);
    return deposit;
  }

  private async find(user: AuthenticatedUser, id: string) {
    const result = await this.deposits.current(user.orgId, id);
    if (!result) return this.notFound();
    return result.deposit;
  }

  private notFound(): never {
    throw new NotFoundException({
      code: 'DEPOSIT_NOT_FOUND',
      message: 'Deposit not found.',
    });
  }

  async sync(orgId: string, depositId: string) {
    const lease = await this.deposits.claimSynchronization(orgId, depositId);
    if (!lease) return;
    try {
      await this.runSync(orgId, depositId);
    } finally {
      await this.deposits.releaseSynchronization(orgId, depositId, lease);
    }
  }

  private async runSync(orgId: string, depositId: string) {
    const context = await this.deposits.context(orgId, depositId);
    if (!context?.active) return;
    let row = context.deposit;
    if (
      row.state !== 'received' &&
      row.confirmationCycle !== context.cycle &&
      row.state !== 'voided'
    )
      return;
    if (row.state === 'voided' && row.voidReason === 'new_confirmation') {
      await this.deposits.update(row, { storeSyncState: 'synced' });
      return;
    }
    if (
      row.nextSyncAt &&
      Date.parse(row.nextSyncAt) > Date.now() &&
      (!row.dueAt || row.overdueAt || Date.parse(row.dueAt) > Date.now())
    )
      return;

    const marker = 'Akeed deposit (' + row.id + ')';
    const inspected = await this.apply(context, {
      kind: 'inspect',
      marker,
      reprice: row.handoffState === 'reviewing',
    });
    if (inspected.outcome !== 'inspected') {
      await this.failed(row, inspected.outcome === 'unavailable');
      return;
    }

    const order = inspected.order;
    if (!order) {
      await this.failed(row, false);
      return;
    }
    if (order.canceled) {
      await this.canceled(context);
      return;
    }
    if (row.cancelClaimedAt) {
      await this.cancel(context, order);
      return;
    }
    if (
      row.dueAt &&
      Date.parse(row.dueAt) <= Date.now() &&
      !row.overdueAt &&
      (row.state === 'requested' || row.state === 'receipt_rejected')
    ) {
      const auto =
        readDepositRequestsConfig(this.config).enabled &&
        row.state === 'requested' &&
        !row.lastReceiptAt &&
        context.delivered &&
        context.options.enabled &&
        context.options.autoCancelUnpaid &&
        row.autoCancelRevision !== null &&
        row.autoCancelRevision === context.settings?.autoCancelRevision &&
        order.unpaid &&
        order.unshipped;
      const overdue = await this.deposits.update(
        row,
        {
          overdueAt: new Date().toISOString(),
          desiredStoreTag: 'deposit_not_paid',
          ...(auto
            ? {
                cancelClaimedAt: new Date().toISOString(),
                cancelSource: 'automatic' as const,
              }
            : {}),
        },
        true,
      );
      if (!overdue) return;
      row = overdue;
      if (auto) {
        await this.cancel({ ...context, deposit: row }, order);
        return;
      }
    }
    if (row.state !== 'received' && row.state !== 'waived') {
      await this.finishTags({ ...context, deposit: row }, false);
      return;
    }
    if (
      context.verificationStatus !== 'awaiting_deposit' &&
      context.verificationStatus !== 'confirmed'
    ) {
      // A carried deposit cannot release a later cycle before the customer responds.
      await this.deposits.finishSynchronization(row);
      return;
    }
    await this.handoff({ ...context, deposit: row }, order, marker);
  }

  private async handoff(
    context: Context,
    order: DepositOrderSnapshot,
    marker: string,
  ) {
    let row = context.deposit;
    const accepted = row.state === 'received' ? row.amountMinor : 0;
    const reconciliationRequired =
      row.state === 'received' &&
      (order.paid ||
        (row.handoffState === 'reconciliation_required' && !order.unpaid));
    const previous = row.balance;
    const current = calculateDepositBalance(
      order,
      row.currency,
      accepted,
      previous,
    );
    if (
      reconciliationRequired ||
      row.handoffState === 'reconciliation_required' ||
      row.handoffState === 'review_required' ||
      !current ||
      (previous &&
        previous.orderRevision !== order.revision &&
        row.handoffState !== 'pending' &&
        row.handoffState !== 'reviewing')
    ) {
      const handoffState = reconciliationRequired
        ? 'reconciliation_required'
        : 'review_required';
      const changed = row.handoffState !== handoffState;
      const blocked = changed
        ? await this.deposits.update(
            row,
            {
              handoffState,
              handoffBy: null,
              handoffAt: null,
            },
            true,
          )
        : row;
      if (!blocked) return;
      if (changed && reconciliationRequired)
        this.logger.warn(
          buildBackendLog(DepositWorkflowService.name, {
            action: 'deposit-handoff',
            outcome: 'skipped',
            reason: 'order_paid',
            orgId: row.orgId,
            verificationId: row.verificationId,
          }),
        );
      if (order.unshipped)
        await this.deposits.setVerification(blocked, 'awaiting_deposit');
      const verified =
        !order.unshipped && context.verificationStatus === 'confirmed';
      const tags = await this.apply(context, {
        kind: 'tags',
        tag: blocked.desiredStoreTag,
        verified,
      });
      const cleared = await this.apply(context, {
        kind: 'publish',
        balance: null,
      });
      if (tags.outcome !== 'applied' || cleared.outcome !== 'applied')
        return this.failed(
          blocked,
          tags.outcome === 'unavailable' || cleared.outcome === 'unavailable',
        );
      await this.deposits.finishSynchronization(blocked);
      return;
    }

    let balance = current;
    let ready =
      accepted === 0 ||
      (order.hasDepositDiscount &&
        order.outstandingMinor === balance.codToCollectMinor) ||
      ((row.handoffState === 'manual_confirmed' ||
        row.handoffState === 'ready') &&
        Boolean(row.handoffBy));
    let handoffState: DepositPatch['handoffState'] = 'manual_required';
    if (
      !ready &&
      row.handoffState !== 'edit_failed' &&
      balance.codToCollectMinor > 0 &&
      !order.hasDepositDiscount &&
      row.handoffState !== 'reviewing' &&
      (context.options.discountOrder || row.editAttempt)
    ) {
      if (!row.editAttempt) {
        const staged = await this.apply(context, {
          kind: 'stage',
          marker,
          balance,
        });
        if (staged.outcome === 'staged') {
          const saved = await this.deposits.update(row, {
            editAttempt: staged.attempt,
            balance,
          });
          if (!saved) return;
          row = saved;
        }
      }
      if (row.editAttempt) {
        const queued = await this.deposits.update(row, {
          nextSyncAt: new Date(Date.now() + 120_000).toISOString(),
        });
        if (!queued) return;
        const settled = await this.apply(context, {
          kind: 'commit',
          attempt: row.editAttempt,
          balance,
        });
        if (settled.outcome === 'unavailable') return this.failed(row, true);
        if (settled.outcome === 'applied') {
          const checked = await this.apply(context, {
            kind: 'inspect',
            marker,
          });
          if (checked.outcome !== 'inspected' || !checked.order)
            return this.failed(row, true);
          const exact = calculateDepositBalance(
            checked.order,
            row.currency,
            accepted,
            balance,
          );
          if (!exact || !checked.order.hasDepositDiscount)
            return this.failed(row, false);
          balance = exact;
          ready = true;
        }
      }
      if (!ready) handoffState = 'edit_failed';
    } else if (!ready && row.handoffState === 'edit_failed') {
      handoffState = 'edit_failed';
    }

    const published = await this.apply(context, { kind: 'publish', balance });
    if (published.outcome !== 'applied')
      return this.failed(row, published.outcome === 'unavailable');
    const status = ready ? 'ready' : handoffState;
    const changed =
      row.handoffState !== status ||
      row.balance?.orderRevision !== balance.orderRevision;
    const updated = await this.deposits.update(
      row,
      { balance, handoffState: status },
      changed,
    );
    if (!updated) return;
    await this.finishTags({ ...context, deposit: updated }, ready, ready);
  }

  private async cancel(context: Context, order: DepositOrderSnapshot) {
    const row = context.deposit;
    const command = {
      ...this.command(context),
      correlationId: row.verificationId,
      action: 'automatic_no_reply_cancellation' as const,
      cancellation: {
        restock: context.options.autoCancelRestock,
        notifyCustomer: context.options.autoCancelNotifyCustomer,
        staffNote: 'Unpaid COD deposit',
      },
    };
    if (row.cancelOperationId) {
      if (row.cancelOperationId === 'unknown') return this.failed(row, true);
      const resolution = await this.outcomes.resolveOperation(
        command,
        row.cancelOperationId,
      );
      if (resolution.state !== 'failed') return this.failed(row, true);
      await this.deposits.update(
        row,
        { cancelClaimedAt: null, cancelOperationId: null, ...SYNC_PENDING },
        true,
      );
      return;
    }
    if (!order.unpaid || !order.unshipped) {
      await this.deposits.update(
        row,
        { cancelClaimedAt: null, ...SYNC_PENDING },
        true,
      );
      return;
    }
    const inspect = await this.outcomes.inspectForCancellation(command);
    if (inspect.state !== 'cancellable') {
      if (inspect.state === 'already_canceled') return this.canceled(context);
      if (inspect.state === 'retryable_failure') return this.failed(row, true);
      await this.deposits.update(
        row,
        { cancelClaimedAt: null, ...SYNC_PENDING },
        true,
      );
      return;
    }
    // Persist the send boundary. An ambiguous cancel is only inspected again.
    const fenced =
      row.cancelSource === 'automatic' &&
      !readDepositRequestsConfig(this.config).enabled
        ? undefined
        : await this.deposits.fenceCancellation(row);
    if (!fenced) {
      await this.deposits.update(
        row,
        { cancelClaimedAt: null, cancelSource: null, ...SYNC_PENDING },
        true,
      );
      return;
    }
    const result = await this.outcomes.dispatch(command);
    switch (result.status) {
      case 'applied':
      case 'accepted_without_reference':
        await this.failed(fenced, true);
        return;
      case 'pending_provider_operation':
        await this.deposits.update(fenced, {
          cancelOperationId: result.providerOperationId,
          ...SYNC_PENDING,
        });
        return;
      case 'permanent_failure':
      case 'unsupported':
        await this.deposits.update(
          fenced,
          { cancelClaimedAt: null, cancelOperationId: null, ...SYNC_PENDING },
          true,
        );
        return;
      default:
        await this.failed(fenced, true);
    }
  }

  private async canceled(context: Context) {
    let row = context.deposit;
    if (!row.canceledAt || row.cancelClaimedAt) {
      const now = new Date().toISOString();
      const canceled = await this.deposits.update(
        row,
        {
          canceledAt: now,
          cancelClaimedAt: null,
          cancelOperationId: null,
          cancelSource: row.cancelSource ?? 'store',
          dueAt: null,
          handoffState: null,
          handoffAt: null,
          handoffBy: null,
          reasonCode: null,
          desiredStoreTag: row.overdueAt
            ? 'deposit_not_paid'
            : row.state === 'received'
              ? 'deposit_received'
              : null,
          ...(row.state === 'received' || row.state === 'voided'
            ? {}
            : { state: 'voided', voidedAt: now, voidReason: 'order_canceled' }),
        },
        true,
      );
      if (!canceled) return;
      row = canceled;
    }
    await this.deposits.setVerification(row, 'canceled');
    const cleared = await this.apply(context, {
      kind: 'publish',
      balance: null,
    });
    if (cleared.outcome !== 'applied')
      return this.failed(row, cleared.outcome === 'unavailable');
    const tagged = await this.outcomes.dispatch({
      ...this.command(context),
      correlationId: row.verificationId,
      action: 'merchant_cancellation_tagging',
    });
    if (tagged.status !== 'applied')
      return this.failed(row, tagged.status === 'retryable_failure');
    await this.finishTags({ ...context, deposit: row }, false);
  }

  private async finishTags(
    context: Context,
    verified: boolean,
    finalize = false,
  ) {
    const row = context.deposit;
    const result = await this.apply(context, {
      kind: 'tags',
      tag: row.desiredStoreTag,
      verified,
      ...(finalize && row.balance ? { readyBalance: row.balance } : {}),
    });
    if (result.outcome !== 'applied')
      return this.failed(row, result.outcome === 'unavailable');
    if (finalize && !(await this.deposits.setVerification(row, 'confirmed')))
      return;
    await this.deposits.finishSynchronization(row);
  }

  private async failed(row: VerificationDepositRecord, retry: boolean) {
    const attempts = row.syncAttempts + 1;
    const wait =
      retry && attempts < 5
        ? Math.min(30 * 60_000, 15_000 * 4 ** (attempts - 1))
        : 0;
    await this.deposits.update(row, {
      storeSyncState: wait ? 'pending' : 'failed',
      syncAttempts: attempts,
      nextSyncAt: wait ? new Date(Date.now() + wait).toISOString() : null,
    });
  }

  private command(context: Context) {
    return {
      orgId: context.deposit.orgId,
      integrationId: context.deposit.integrationId,
      externalOrderId: context.orderId,
    };
  }

  private apply(context: Context, operation: DepositCommerceOperation) {
    return this.outcomes.depositOutcome(this.command(context), operation);
  }
}

export function depositView(
  row: VerificationDepositRecord,
  canWrite: boolean,
  receiptState: DepositReceiptState | null = null,
) {
  return {
    id: row.id,
    state: row.state,
    revision: row.revision,
    requestFailure: row.reasonCode,
    requestedAmountMinor: row.amountMinor,
    receivedAmountMinor:
      row.state === 'received'
        ? row.amountMinor
        : row.state === 'waived'
          ? 0
          : null,
    currency: row.currency,
    codToCollectMinor:
      row.handoffState === 'reconciliation_required'
        ? null
        : (row.balance?.codToCollectMinor ?? null),
    orderTotalMinor: row.balance?.orderTotalMinor ?? null,
    handoffState: row.handoffState,
    syncState: row.storeSyncState,
    hasReceipt: receiptState === 'saved',
    receiptState,
    dueAt: row.dueAt,
    overdueAt: row.overdueAt,
    replyOutcome: row.lastOutboundReply,
    allowedActions: canWrite ? depositActions(row) : [],
  };
}
