import { Injectable, Logger } from '@nestjs/common';
import { ShopifyOverageReportsRepository } from '../../../database/repositories/shopify-overage-reports.repository';
import type { ClaimedOverageReport } from '../../../database/repositories/shopify-overage-reports.repository';
import { SHOPIFY_OVERAGE_EVENT_HANDLE } from '../../../../shared/config/shopify-overage.config';
import {
  buildBackendLog,
  normalizeError,
} from '../../../../shared/logging/backend-log.util';
import { ShopifyPartnerSubscriptionClient } from '../services/shopify-partner-subscription.client';
import {
  ShopifyAppEventsClient,
  type AppEventOutcome,
} from './shopify-app-events.client';
import {
  MAX_REPORT_ATTEMPTS,
  decideReportStep,
  reportRetryDelayMs,
} from './shopify-usage-report.policy';
import {
  SHOPIFY_USAGE_REPORT_BATCH,
  SHOPIFY_USAGE_REPORT_LEASE_MS,
  type ShopifyUsageReconcileSummary,
  type ShopifyUsageReportSummary,
} from './shopify-usage-reporting.constants';

const HOUR_MS = 60 * 60_000;
/** The Partner API allows four requests a second; stay well under it. */
const RECONCILE_SPACING_MS = 500;

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function later(now: Date, ms: number): string {
  return new Date(now.getTime() + ms).toISOString();
}

@Injectable()
export class ShopifyUsageReportingService {
  private readonly logger = new Logger(ShopifyUsageReportingService.name);

  constructor(
    private readonly reports: ShopifyOverageReportsRepository,
    private readonly events: ShopifyAppEventsClient,
    private readonly partner: ShopifyPartnerSubscriptionClient,
  ) {}

  /** Sends every due report and reversal once; failures wait their turn. */
  async reportDue(now = new Date()): Promise<ShopifyUsageReportSummary> {
    const summary: ShopifyUsageReportSummary = {
      claimed: 0,
      reported: 0,
      reversed: 0,
      absorbed: 0,
      held: 0,
      retried: 0,
      failed: 0,
      superseded: 0,
    };
    const claimed = await this.reports.claimDue(
      now,
      SHOPIFY_USAGE_REPORT_LEASE_MS,
      SHOPIFY_USAGE_REPORT_BATCH,
    );
    summary.claimed = claimed.length;
    for (const charge of claimed) {
      const result = await this.reportOne(charge, now);
      summary[result] += 1;
    }
    if (summary.claimed)
      this.logger.log(
        buildBackendLog(ShopifyUsageReportingService.name, {
          action: 'shopify-usage-report',
          outcome: summary.failed || summary.retried ? 'retry' : 'success',
          ...summary,
        }),
      );
    return summary;
  }

  private async reportOne(
    charge: ClaimedOverageReport,
    now: Date,
  ): Promise<keyof Omit<ShopifyUsageReportSummary, 'claimed'>> {
    const step = decideReportStep(charge, charge, now);
    const write = async (
      result: Parameters<ShopifyOverageReportsRepository['complete']>[1],
      counted: keyof Omit<ShopifyUsageReportSummary, 'claimed'>,
    ) =>
      (await this.reports.complete(charge, result, now))
        ? counted
        : 'superseded';

    if (step.kind === 'hold')
      return write(
        {
          reportStatus: charge.reportStatus,
          reportDueAt: later(now, step.retryInMs),
          reportErrorCode: step.code,
        },
        'held',
      );
    if (step.kind === 'absorb') {
      this.warn(charge, step.code);
      return write(
        {
          reportStatus: 'absorbed',
          reportDueAt: null,
          reportErrorCode: step.code,
        },
        'absorbed',
      );
    }

    let outcome: AppEventOutcome = { outcome: 'accepted', replay: false };
    let accepted = 0;
    for (const event of step.events) {
      try {
        outcome = await this.events.send({
          shopGid: charge.shopGid!,
          ...event,
        });
      } catch (error) {
        this.logger.warn(
          buildBackendLog(ShopifyUsageReportingService.name, {
            action: 'shopify-usage-report-event',
            outcome: 'failure',
            chargeId: charge.id,
            ...normalizeError(error),
          }),
        );
        outcome = { outcome: 'retry', code: 'network' };
      }
      if (outcome.outcome !== 'accepted') break;
      accepted += 1;
    }
    // The original went through even if the reversal did not: next time only
    // the reversal is sent.
    const originalConfirmed =
      !charge.reportedAt && accepted > 0 && step.events[0]?.value === 1
        ? { reportedAt: now.toISOString() }
        : {};

    if (outcome.outcome === 'accepted')
      return step.onSuccess === 'reported'
        ? write(
            {
              reportStatus: 'reported',
              reportDueAt: null,
              reportErrorCode: null,
              reportedAt: now.toISOString(),
            },
            'reported',
          )
        : write(
            {
              reportStatus: 'reversed',
              reportDueAt: null,
              reportErrorCode: null,
              reversedAt: now.toISOString(),
              ...originalConfirmed,
            },
            'reversed',
          );

    if (outcome.outcome === 'not_installed') {
      this.warn(charge, 'not_installed');
      return write(
        {
          reportStatus: 'absorbed',
          reportDueAt: null,
          reportErrorCode: 'not_installed',
          ...originalConfirmed,
        },
        'absorbed',
      );
    }

    this.warn(charge, outcome.code);
    const exhausted =
      charge.reportStatus === 'pending' &&
      (outcome.outcome === 'rejected' ||
        charge.reportAttempts >= MAX_REPORT_ATTEMPTS);
    if (exhausted)
      return write(
        {
          reportStatus: 'failed',
          reportDueAt: null,
          reportErrorCode: outcome.code,
        },
        'failed',
      );
    // A reversal is never given up: it owes the merchant money back.
    return write(
      {
        reportStatus: charge.reportStatus,
        reportDueAt: later(
          now,
          outcome.outcome === 'rejected'
            ? HOUR_MS
            : reportRetryDelayMs(charge.reportAttempts),
        ),
        reportErrorCode: outcome.code,
        ...originalConfirmed,
      },
      'retried',
    );
  }

  /**
   * Compares, per store, the extra messages Akeed reported in the store's
   * current Shopify cycle with the meter usage Shopify shows. Each result is
   * kept for the admin dashboard and a mismatch is also logged; nothing is
   * corrected automatically.
   */
  async reconcile(): Promise<ShopifyUsageReconcileSummary> {
    const summary: ShopifyUsageReconcileSummary = {
      checked: 0,
      matched: 0,
      mismatched: 0,
      skipped: 0,
      failed: 0,
    };
    const targets = await this.reports.reconciliationTargets();
    for (const [index, target] of targets.entries()) {
      if (index > 0) await delay(RECONCILE_SPACING_MS);
      summary.checked += 1;
      try {
        const usage = await this.partner.getMeterUsage(
          target.shopGid,
          SHOPIFY_OVERAGE_EVENT_HANDLE,
        );
        const cycleStart = usage?.currentBillingCycle?.startTime.getTime();
        if (
          !usage ||
          usage.quantity === null ||
          cycleStart !== new Date(target.cycleStartAt).getTime()
        ) {
          summary.skipped += 1;
          continue;
        }
        await this.reports.recordReconciliation(target, {
          expectedQuantity: target.expectedQuantity,
          shopifyQuantity: usage.quantity,
          at: new Date(),
        });
        if (Math.abs(usage.quantity - target.expectedQuantity) < 1e-6) {
          summary.matched += 1;
          continue;
        }
        summary.mismatched += 1;
        this.logger.warn(
          buildBackendLog(ShopifyUsageReportingService.name, {
            action: 'shopify-usage-reconcile',
            outcome: 'failure',
            errorCode: 'quantity_mismatch',
            integrationId: target.integrationId,
            orgId: target.orgId,
            expectedQuantity: target.expectedQuantity,
            shopifyQuantity: usage.quantity,
          }),
        );
      } catch (error) {
        summary.failed += 1;
        this.logger.warn(
          buildBackendLog(ShopifyUsageReportingService.name, {
            action: 'shopify-usage-reconcile',
            outcome: 'failure',
            integrationId: target.integrationId,
            ...normalizeError(error),
          }),
        );
      }
    }
    if (summary.checked)
      this.logger.log(
        buildBackendLog(ShopifyUsageReportingService.name, {
          action: 'shopify-usage-reconcile',
          outcome: summary.mismatched || summary.failed ? 'retry' : 'success',
          ...summary,
        }),
      );
    return summary;
  }

  private warn(charge: ClaimedOverageReport, errorCode: string) {
    this.logger.warn(
      buildBackendLog(ShopifyUsageReportingService.name, {
        action: 'shopify-usage-report-event',
        outcome: 'failure',
        chargeId: charge.id,
        integrationId: charge.integrationId,
        reportStatus: charge.reportStatus,
        attempts: charge.reportAttempts,
        errorCode,
      }),
    );
  }
}
