import { Injectable, Logger, Optional } from '@nestjs/common';
import { MerchantAppOpensRepository } from '../../infrastructure/database/repositories/merchant-app-opens.repository';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';

/** How long this process skips a store's repeat opens before writing again. */
export const APP_OPEN_THROTTLE_MS = 60 * 60_000;
/** Bound on remembered stores; the oldest are dropped first. */
const MAX_REMEMBERED_STORES = 10_000;

/**
 * Records when a merchant opens Akeed, for staff to see who uses the app.
 * It is observability: a failed write is logged and never fails the request
 * that triggered it.
 */
@Injectable()
export class MerchantAppOpensService {
  private readonly logger = new Logger(MerchantAppOpensService.name);
  private readonly lastWrite = new Map<string, number>();

  constructor(
    @Optional() private readonly opens?: MerchantAppOpensRepository,
  ) {}

  /** Records the open in the background; never throws. */
  record(orgId: string, integrationId: string): void {
    if (!this.opens) return;
    const at = Date.now();
    const previous = this.lastWrite.get(integrationId);
    if (previous !== undefined && at - previous < APP_OPEN_THROTTLE_MS) return;

    this.lastWrite.delete(integrationId);
    this.lastWrite.set(integrationId, at);
    if (this.lastWrite.size > MAX_REMEMBERED_STORES) {
      const oldest = this.lastWrite.keys().next().value;
      if (oldest !== undefined) this.lastWrite.delete(oldest);
    }

    void this.opens
      .recordOpen({
        orgId,
        integrationId,
        openedAt: new Date(at).toISOString(),
      })
      .catch((error: unknown) => {
        this.lastWrite.delete(integrationId);
        this.logger.warn(
          buildBackendLog(MerchantAppOpensService.name, {
            action: 'merchant-app-open-record',
            outcome: 'failure',
            orgId,
            integrationId,
            ...normalizeError(error),
          }),
        );
      });
  }
}
