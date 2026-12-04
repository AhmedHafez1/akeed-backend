import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import {
  SHOPIFY_HOSTED_SUBSCRIPTION_SWEEP_JOB,
  SHOPIFY_HOSTED_SUBSCRIPTION_WEBHOOK_JOB,
  SHOPIFY_SUBSCRIPTION_SYNC_ENABLED_KEY,
  SHOPIFY_SUBSCRIPTION_SYNC_QUEUE,
  isShopifySubscriptionSyncEnabled,
  type ShopifyHostedWebhookJobData,
} from './shopify-subscription-sync.constants';
import { ShopifySubscriptionSyncService } from './shopify-subscription-sync.service';

@Processor(SHOPIFY_SUBSCRIPTION_SYNC_QUEUE, { concurrency: 1 })
@Injectable()
export class ShopifySubscriptionSyncProcessor extends WorkerHost {
  constructor(
    private readonly sync: ShopifySubscriptionSyncService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  async process(job?: Job<ShopifyHostedWebhookJobData>): Promise<void> {
    if (job?.name === SHOPIFY_HOSTED_SUBSCRIPTION_WEBHOOK_JOB) {
      await this.sync.reconcileWebhook(
        job.data.integrationId,
        job.data.orgId,
        job.data.statusHint,
      );
      return;
    }
    if (job?.name === SHOPIFY_HOSTED_SUBSCRIPTION_SWEEP_JOB) {
      await this.sync.reconcileHosted();
      return;
    }
    if (
      !isShopifySubscriptionSyncEnabled(
        this.config.get<string>(SHOPIFY_SUBSCRIPTION_SYNC_ENABLED_KEY),
      )
    )
      return;
    await this.sync.reconcileAll();
  }
}
