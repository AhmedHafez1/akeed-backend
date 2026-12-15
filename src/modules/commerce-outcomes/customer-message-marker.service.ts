import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  CustomerInquiriesRepository,
  type CustomerMessageMarkerTarget,
} from '../../infrastructure/database/repositories/customer-inquiries.repository';
import { CUSTOMER_MESSAGE_RECONCILIATION } from '../../shared/commerce/commerce-outcome';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import { CommerceOutcomeRegistryService } from './commerce-outcome-registry.service';
import { CommerceOutcomeSyncTracker } from './commerce-outcome-sync-tracker.service';

/** Orders one sweep queues at most; the next sweep takes the rest. */
export const CUSTOMER_MESSAGE_MARKER_SWEEP_LIMIT = 200;

export type CustomerMessageMarkerSource = 'inbound' | 'read' | 'sweep';

/**
 * Asks the store to mark orders with unread customer messages, or unmark them.
 * It only queues work: each try reads the unread state again just before it
 * writes, so a request never carries an add or a remove. A failure here never
 * reaches the caller; the sweep finds whatever was missed.
 */
@Injectable()
export class CustomerMessageMarkerService {
  private readonly logger = new Logger(CustomerMessageMarkerService.name);

  constructor(
    private readonly inquiries: CustomerInquiriesRepository,
    private readonly registry: CommerceOutcomeRegistryService,
    @Optional() private readonly tracker?: CommerceOutcomeSyncTracker,
  ) {}

  /** Queues the marker of the orders behind these verifications. */
  async request(
    orgId: string,
    verificationIds: readonly string[],
    source: CustomerMessageMarkerSource,
  ): Promise<void> {
    const unique = [...new Set(verificationIds)];
    if (!unique.length || !this.tracker) return;
    try {
      const targets = await this.inquiries.markerTargets(orgId, unique);
      await this.queue(targets, source, orgId);
    } catch (error) {
      this.logger.error(
        buildBackendLog(CustomerMessageMarkerService.name, {
          action: 'customer-message-marker-request',
          outcome: 'failure',
          orgId,
          source,
          ...normalizeError(error),
        }),
      );
    }
  }

  /** Queues the markers of the orders these stored customer messages belong to. */
  async requestForMessages(
    providerMessageIds: readonly string[],
  ): Promise<void> {
    const unique = [...new Set(providerMessageIds)];
    if (!unique.length || !this.tracker) return;
    try {
      const found = await this.inquiries.inquiryVerifications(unique);
      const byOrg = new Map<string, string[]>();
      for (const { orgId, verificationId } of found)
        byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), verificationId]);
      for (const [orgId, verificationIds] of byOrg)
        await this.request(orgId, verificationIds, 'inbound');
    } catch (error) {
      this.logger.error(
        buildBackendLog(CustomerMessageMarkerService.name, {
          action: 'customer-message-marker-request',
          outcome: 'failure',
          source: 'inbound',
          ...normalizeError(error),
        }),
      );
    }
  }

  /** One pass of the backfill and drift repair, across all stores. */
  async sweep(): Promise<{ found: number; queued: number }> {
    if (!this.tracker) return { found: 0, queued: 0 };
    const targets = await this.inquiries.markerDrift(
      this.registry.platformsSupporting(CUSTOMER_MESSAGE_RECONCILIATION),
      CUSTOMER_MESSAGE_MARKER_SWEEP_LIMIT,
    );
    const queued = await this.queue(targets, 'sweep');
    this.logger.log(
      buildBackendLog(CustomerMessageMarkerService.name, {
        action: 'customer-message-marker-sweep',
        outcome: 'success',
        found: targets.length,
        queued,
      }),
    );
    return { found: targets.length, queued };
  }

  private async queue(
    targets: readonly CustomerMessageMarkerTarget[],
    source: CustomerMessageMarkerSource,
    orgId?: string,
  ): Promise<number> {
    const eligible = targets.filter(
      (target) =>
        target.integrationActive &&
        this.registry.supports(
          target.platformType,
          CUSTOMER_MESSAGE_RECONCILIATION,
        ),
    );
    let queued = 0;
    for (const target of eligible) {
      const ok = await this.tracker!.request(
        {
          orgId: target.orgId,
          integrationId: target.integrationId,
          externalOrderId: target.externalOrderId,
          action: CUSTOMER_MESSAGE_RECONCILIATION,
          // One marker per order, whichever verification raised it.
          correlationId: target.orderId,
          retryInBackground: true,
        },
        target.orderId,
      );
      if (ok) queued += 1;
    }
    if (source !== 'sweep')
      this.logger.log(
        buildBackendLog(CustomerMessageMarkerService.name, {
          action: 'customer-message-marker-request',
          outcome:
            queued === eligible.length
              ? eligible.length
                ? 'success'
                : 'skipped'
              : 'failure',
          orgId,
          source,
          orderCount: eligible.length,
          queued,
          ...(eligible.length ? {} : { reason: 'no_supported_store' }),
        }),
      );
    return queued;
  }
}
