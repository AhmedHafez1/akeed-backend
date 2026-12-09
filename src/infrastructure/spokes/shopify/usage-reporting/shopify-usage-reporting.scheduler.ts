import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { JobsOptions, Queue } from 'bullmq';
import { getShopifyAppPricingConfig } from '../../../../shared/config/shopify-app-pricing.config';
import {
  buildBackendLog,
  normalizeError,
} from '../../../../shared/logging/backend-log.util';
import {
  SHOPIFY_USAGE_RECONCILE_EVERY_MS,
  SHOPIFY_USAGE_RECONCILE_JOB,
  SHOPIFY_USAGE_RECONCILE_SCHEDULER,
  SHOPIFY_USAGE_REPORT_EVERY_MS,
  SHOPIFY_USAGE_REPORT_JOB,
  SHOPIFY_USAGE_REPORT_SCHEDULER,
  SHOPIFY_USAGE_REPORTING_QUEUE,
} from './shopify-usage-reporting.constants';

/** A run is not retried: the next one repeats every due report. */
const JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 24 * 60 * 60, count: 50 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 100 },
};

/**
 * Reports run whatever the rollout switch says: charges made before it was
 * switched off are still owed, and reversals are still owed back.
 * Reconciliation needs the Partner API credentials.
 */
@Injectable()
export class ShopifyUsageReportingScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShopifyUsageReportingScheduler.name);

  constructor(
    @InjectQueue(SHOPIFY_USAGE_REPORTING_QUEUE)
    private readonly queue: Queue,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    void this.ensure();
  }

  async ensure(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SHOPIFY_USAGE_REPORT_SCHEDULER,
        { every: SHOPIFY_USAGE_REPORT_EVERY_MS },
        { name: SHOPIFY_USAGE_REPORT_JOB, data: {}, opts: JOB_OPTIONS },
      );
      if (getShopifyAppPricingConfig(this.config).partner)
        await this.queue.upsertJobScheduler(
          SHOPIFY_USAGE_RECONCILE_SCHEDULER,
          { every: SHOPIFY_USAGE_RECONCILE_EVERY_MS },
          { name: SHOPIFY_USAGE_RECONCILE_JOB, data: {}, opts: JOB_OPTIONS },
        );
      else
        await this.queue.removeJobScheduler(SHOPIFY_USAGE_RECONCILE_SCHEDULER);
    } catch (error) {
      this.logger.error(
        buildBackendLog(ShopifyUsageReportingScheduler.name, {
          action: 'shopify-usage-reporting-scheduler-ensure',
          outcome: 'failure',
          errorCode: 'queue_unavailable',
          ...normalizeError(error),
        }),
      );
    }
  }
}
