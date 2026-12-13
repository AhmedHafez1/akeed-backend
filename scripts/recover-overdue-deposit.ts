import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../src/infrastructure/database';
import { DepositWorkflowRepository } from '../src/infrastructure/database/repositories/deposit-workflow.repository';
import { DepositReceiptsRepository } from '../src/infrastructure/database/repositories/deposit-receipts.repository';
import { OrdersRepository } from '../src/infrastructure/database/repositories/orders.repository';
import { CommerceOutcomeSyncsRepository } from '../src/infrastructure/database/repositories/commerce-outcome-syncs.repository';
import { VerificationChangeRequestsRepository } from '../src/infrastructure/database/repositories/verification-change-requests.repository';
import { ShopifyApiService } from '../src/infrastructure/spokes/shopify/services/shopify-api.service';
import { ShopifyOutcomeAdapter } from '../src/infrastructure/spokes/shopify/services/shopify-outcome.adapter';
import { SupabaseDepositReceiptStorage } from '../src/infrastructure/storage/supabase-deposit-receipt.storage';
import { CommerceOutcomeRegistryService } from '../src/modules/commerce-outcomes/commerce-outcome-registry.service';
import { CommerceOutcomeSyncTracker } from '../src/modules/commerce-outcomes/commerce-outcome-sync-tracker.service';
import { CommerceOutcomeSyncProducer } from '../src/modules/commerce-outcomes/commerce-outcome-sync.producer';
import {
  COMMERCE_OUTCOME_SYNC_QUEUE_NAME,
  type CommerceOutcomeSyncJobPayload,
} from '../src/modules/commerce-outcomes/commerce-outcome-sync.constants';
import { DepositWorkflowService } from '../src/modules/deposits/deposit-workflow.service';
import {
  DepositDeadlineQueue,
  DEPOSIT_MAINTENANCE_QUEUE,
} from '../src/modules/deposits/deposit-queue';
import { parseDepositRequestsConfig } from '../src/shared/config/deposit-requests.config';

// No app bootstrap, migrations, token refresh or background workers. Input is
// an explicit list of reviewed org/deposit/revision triples, never a wildcard.
async function main() {
  const [mode, ...items] = process.argv.slice(2);
  if (
    !['--dry-run', '--execute'].includes(mode) ||
    !items.length ||
    !process.env.DATABASE_URL
  )
    throw Error();
  const execute = mode === '--execute';
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const targets = items.map((item) => {
    const [orgId, id, value, ...extra] = item.split(':');
    if (
      !uuid.test(orgId) ||
      !uuid.test(id) ||
      !/^\d+$/.test(value) ||
      extra.length
    )
      throw Error();
    return { orgId, id, revision: Number(value) };
  });
  const settings = parseDepositRequestsConfig(process.env);
  if (!settings.enabled) throw Error();
  const config = new ConfigService({ depositRequests: settings });
  const client = postgres(process.env.DATABASE_URL, {
    prepare: false,
    max: 2,
    connect_timeout: 10,
    onnotice: () => undefined,
  });
  const db = drizzle(client, { schema });
  const repo = new DepositWorkflowRepository(db);
  const orders = new OrdersRepository(db);
  const adapter = new ShopifyOutcomeAdapter(
    new ShopifyApiService(new HttpService(), config),
  );
  const connection = { url: process.env.REDIS_URL };
  if (execute && !connection.url) throw Error();
  const syncQueue = execute
    ? new Queue<CommerceOutcomeSyncJobPayload>(
        COMMERCE_OUTCOME_SYNC_QUEUE_NAME,
        { connection },
      )
    : undefined;
  const depositQueue = execute
    ? new Queue(DEPOSIT_MAINTENANCE_QUEUE, { connection })
    : undefined;
  const registry = new CommerceOutcomeRegistryService(
    orders,
    [adapter],
    syncQueue
      ? new CommerceOutcomeSyncTracker(
          new CommerceOutcomeSyncsRepository(db),
          new CommerceOutcomeSyncProducer(syncQueue),
        )
      : undefined,
    new VerificationChangeRequestsRepository(db),
  );
  const worker = depositQueue
    ? new DepositWorkflowService(
        repo,
        new DepositReceiptsRepository(db),
        new SupabaseDepositReceiptStorage(config),
        registry,
        config,
        new DepositDeadlineQueue(depositQueue),
      )
    : undefined;
  try {
    for (const { orgId, id, revision } of targets) {
      const context = await repo.context(orgId, id);
      if (
        !context?.active ||
        !(await repo.recoveryCandidate(orgId, id, revision))
      ) {
        process.stdout.write(JSON.stringify({ id, action: 'excluded' }) + '\n');
        continue;
      }
      const target = {
        orgId,
        integrationId: context.deposit.integrationId,
        externalOrderId: context.orderId,
      };
      const live = await registry.depositOutcome(target, {
        kind: 'inspect',
        marker: 'Akeed deposit (' + id + ')',
      });
      const order = live.outcome === 'inspected' ? live.order : null;
      const inspection = await registry.inspectForCancellation({
        ...target,
        action: 'automatic_no_reply_cancellation',
        correlationId: context.deposit.verificationId,
      });
      const eligible =
        order?.unpaid &&
        order.unshipped &&
        !order.canceled &&
        !order.hasDepositDiscount &&
        inspection.state === 'cancellable';
      const action = eligible
        ? 'cancel'
        : order?.canceled && inspection.state === 'already_canceled'
          ? 'reconcile'
          : 'exclude';
      process.stdout.write(
        JSON.stringify({
          id,
          action,
          inspection: inspection.state,
          unpaid: order?.unpaid,
          unshipped: order?.unshipped,
          restock: context.options.autoCancelRestock,
          notify: context.options.autoCancelNotifyCustomer,
        }) + '\n',
      );
      if (worker && action !== 'exclude') {
        await worker.sync(orgId, id, { reviewedRevision: revision });
        const state = await repo.context(orgId, id);
        process.stdout.write(
          JSON.stringify({
            id,
            claimed: !!state?.deposit.cancelClaimedAt,
            dispatched: !!state?.deposit.cancelOperationId,
            status: state?.verificationStatus,
            sync: state?.deposit.storeSyncState,
          }) + '\n',
        );
      }
    }
  } finally {
    await Promise.all([
      syncQueue?.close(),
      depositQueue?.close(),
      client.end(),
    ]);
  }
}
Logger.overrideLogger(false);
void main().catch(() => {
  process.stderr.write(
    'Deposit recovery stopped. Check the current order and audit state before any retry.\n',
  );
  process.exitCode = 1;
});
