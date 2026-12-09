import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  SHOPIFY_USAGE_RECONCILE_JOB,
  SHOPIFY_USAGE_REPORTING_QUEUE,
} from './shopify-usage-reporting.constants';
import { ShopifyUsageReportingService } from './shopify-usage-reporting.service';

/** One worker: reports go one event per request, in due order. */
@Processor(SHOPIFY_USAGE_REPORTING_QUEUE, { concurrency: 1 })
@Injectable()
export class ShopifyUsageReportingProcessor extends WorkerHost {
  constructor(private readonly reporting: ShopifyUsageReportingService) {
    super();
  }

  async process(job?: Job): Promise<void> {
    if (job?.name === SHOPIFY_USAGE_RECONCILE_JOB) {
      await this.reporting.reconcile();
      return;
    }
    await this.reporting.reportDue();
  }
}
