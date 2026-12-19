import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import {
  CUSTOMER_HISTORY_QUEUE,
  CUSTOMER_HISTORY_SYNC_JOB,
  CUSTOMER_PHONE_EXCLUSIONS_JOB,
} from './customer-history.constants';
import { CustomerHistoryService } from './customer-history.service';
import { CustomerPhoneExclusionsService } from './customer-phone-exclusions.service';

/** One job at a time, so two runs never add the same batch. */
@Processor(CUSTOMER_HISTORY_QUEUE, { concurrency: 1 })
@Injectable()
export class CustomerHistoryProcessor extends WorkerHost {
  private readonly logger = new Logger(CustomerHistoryProcessor.name);

  constructor(
    private readonly history: CustomerHistoryService,
    private readonly exclusions: CustomerPhoneExclusionsService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === CUSTOMER_HISTORY_SYNC_JOB) {
      await this.history.sync();
      return;
    }
    if (job.name === CUSTOMER_PHONE_EXCLUSIONS_JOB) {
      await this.exclusions.refresh();
      return;
    }
    this.logger.warn(
      buildBackendLog(CustomerHistoryProcessor.name, {
        action: 'customer-history-job',
        outcome: 'skipped',
        reason: 'unknown_job',
        jobName: job.name,
      }),
    );
  }
}
