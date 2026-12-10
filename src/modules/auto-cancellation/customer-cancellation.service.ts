import { Injectable } from '@nestjs/common';
import {
  CustomerCancellationsRepository,
  type CustomerCancellationRow,
} from '../../infrastructure/database/repositories/customer-cancellations.repository';
import type { CommerceOutcomeDispatchCommand } from '../../shared/commerce/commerce-outcome';
import { AUTO_CANCEL_CONFIRMATION_TIMEOUT_MS } from '../../shared/verification/auto-cancel.policy';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import {
  AUTO_CANCELLATION_CONFIRM_DELAY_MS,
  AUTO_CANCELLATION_CONFIRM_REPEAT_MS,
} from './auto-cancellation.constants';
import { AutoCancellationProducer } from './auto-cancellation.producer';

@Injectable()
export class CustomerCancellationService {
  constructor(
    private readonly repo: CustomerCancellationsRepository,
    private readonly commerce: CommerceOutcomeRegistryService,
    private readonly producer: AutoCancellationProducer,
  ) {}

  async sweep(): Promise<void> {
    const now = new Date();
    const rows = await this.repo.listDue(now.toISOString());
    await Promise.all(
      rows.map((row) => this.producer.enqueueCustomerCancellation(row.id, now)),
    );
  }

  async process(id: string): Promise<void> {
    const row = await this.repo.findById(id);
    if (
      !row ||
      (row.status !== 'queued' && row.status !== 'submitted') ||
      Date.parse(row.nextCheckAt) > Date.now()
    )
      return;

    const command: CommerceOutcomeDispatchCommand = {
      orgId: row.orgId,
      integrationId: row.integrationId,
      externalOrderId: row.externalOrderId,
      correlationId: row.verificationId,
      action: 'customer_store_cancellation',
    };
    if (row.status === 'queued') {
      // Recover the independent tag write if the reply worker stopped after committing.
      await this.commerce.dispatch({
        ...command,
        action: 'customer_cancellation',
        retryInBackground: true,
        skipIfSynced: true,
      });
      if (!row.optedIn) {
        await this.repo.advance(row, {
          status: 'stopped',
          reason: 'setting_changed',
        });
        return;
      }
    }
    const inspection = await this.commerce.inspectForCancellation(command);
    if (inspection.state === 'already_canceled') {
      await this.repo.advance(row, { status: 'verified', reason: null });
      return;
    }
    const timedOut =
      Date.now() - Date.parse(row.submittedAt ?? row.createdAt) >=
      AUTO_CANCEL_CONFIRMATION_TIMEOUT_MS;
    if (
      (row.status === 'queued' && inspection.state === 'not_cancellable') ||
      inspection.state === 'permanent_failure' ||
      inspection.state === 'unsupported' ||
      timedOut
    ) {
      const reason =
        inspection.state === 'not_cancellable'
          ? inspection.reason
          : inspection.state === 'permanent_failure'
            ? inspection.errorCode
            : inspection.state === 'unsupported'
              ? 'source_unavailable'
              : row.status === 'submitted'
                ? 'platform_confirmation_timeout'
                : 'source_unavailable';
      await this.repo.advance(row, { status: 'failed', reason });
      return;
    }
    if (
      row.status === 'submitted' ||
      inspection.state === 'retryable_failure'
    ) {
      await this.defer(row);
      return;
    }

    const now = new Date();
    const next = new Date(now.getTime() + AUTO_CANCELLATION_CONFIRM_DELAY_MS);
    if (
      !(await this.repo.startSubmission(
        row,
        now.toISOString(),
        next.toISOString(),
      ))
    )
      return;
    // This marker is committed before the irreversible call. A crash from here
    // on permits reads only, even when Shopify's response was lost.
    const result = await this.commerce.dispatch({
      ...command,
      cancellation: {
        restock: true,
        notifyCustomer: false,
        staffNote: 'Customer canceled their order through Akeed.',
      },
    });
    if (
      result.status === 'permanent_failure' ||
      result.status === 'unsupported'
    ) {
      await this.repo.advance(
        { ...row, status: 'submitted', nextCheckAt: next.toISOString() },
        {
          status: 'failed',
          reason:
            result.status === 'permanent_failure'
              ? result.errorCode
              : 'source_unavailable',
        },
      );
      return;
    }
    await this.producer.enqueueCustomerCancellation(row.id, next);
  }

  private async defer(row: CustomerCancellationRow) {
    const next = new Date(Date.now() + AUTO_CANCELLATION_CONFIRM_REPEAT_MS);
    if (await this.repo.advance(row, { nextCheckAt: next.toISOString() }))
      await this.producer.enqueueCustomerCancellation(row.id, next);
  }
}
