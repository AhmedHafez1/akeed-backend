import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DepositSettingsRepository } from '../../infrastructure/database/repositories/deposit-settings.repository';
import { readDepositRequestsConfig } from '../../shared/config/deposit-requests.config';
import {
  resolveDepositCountry,
  type DepositCountry,
  type DepositStoreFacts,
} from '../../shared/deposits/deposit-countries';
import type { DepositSettings } from '../../shared/deposits/deposit.types';
import {
  applyDepositSettingsInput,
  DEPOSIT_SETTINGS_ERROR_CODES,
  toDepositSettingsView,
  type DepositSettingsInput,
  type DepositSettingsView,
} from './deposit-settings.policy';
import {
  assertPlanFeatureAvailable,
  type PlanFeatureSource,
} from '../../shared/billing/plan-features.policy';

export interface DepositStore extends DepositStoreFacts {
  id: string;
  orgId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REFUSAL_MESSAGES: Record<string, string> = {
  [DEPOSIT_SETTINGS_ERROR_CODES.payeeRequired]:
    'Deposit requests need the account holder and a way to pay',
  [DEPOSIT_SETTINGS_ERROR_CODES.linkInvalid]: 'The payment link is not valid',
  [DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid]:
    'The deposit amount is not valid',
  [DEPOSIT_SETTINGS_ERROR_CODES.invalid]: 'The deposit settings are not valid',
};

/**
 * A store's deposit settings, offered only while the switch is on and the
 * store's platform and country have a deposit flow. The caller checks the
 * user may write; every read and write is scoped to the store's organization.
 */
@Injectable()
export class DepositSettingsService {
  constructor(
    private readonly config: ConfigService,
    private readonly repository: DepositSettingsRepository,
  ) {}

  /** The store's deposit country, or null while deposits are not offered. */
  availability(store: DepositStore): DepositCountry | null {
    if (!readDepositRequestsConfig(this.config).enabled) return null;
    return resolveDepositCountry(store)?.country ?? null;
  }

  /** What Settings shows; null keeps the field out of the response. */
  async view(store: DepositStore): Promise<DepositSettingsView | null> {
    const country = this.availability(store);
    if (!country) return null;
    const settings = await this.repository.find(store.orgId, store.id);
    return toDepositSettingsView(settings, country.currency);
  }

  /**
   * Checks the merchant's change against the saved settings, without saving.
   * Throws the coded refusal the frontend translates.
   */
  /**
   * Pass `plan` on a save: switching deposits on then needs a plan that
   * includes them. A preview passes none.
   */
  async prepare(
    store: DepositStore,
    input: unknown,
    plan?: PlanFeatureSource,
  ): Promise<DepositSettings> {
    const country = this.availability(store);
    if (!country)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Deposit requests are not available for this store',
        code: DEPOSIT_SETTINGS_ERROR_CODES.unavailable,
      });
    if (typeof input !== 'object' || input === null || Array.isArray(input))
      throw this.refusal(DEPOSIT_SETTINGS_ERROR_CODES.invalid, 'deposit');
    const current = await this.repository.find(store.orgId, store.id);
    const decision = applyDepositSettingsInput(
      current,
      input as DepositSettingsInput,
      { currency: country.currency, instapayHosts: country.instapayHosts },
    );
    if (!decision.ok) throw this.refusal(decision.code, decision.field);
    // Switching deposits on needs a plan that includes them.
    if (plan && decision.settings.enabled && !current.enabled)
      assertPlanFeatureAvailable(plan, 'deposits');
    return decision.settings;
  }

  save(
    store: DepositStore,
    settings: DepositSettings,
    userId: string | null,
  ): Promise<void> {
    // A Shopify session's user id is not always a UUID; then none is kept.
    const updatedBy = userId && UUID.test(userId) ? userId : null;
    return this.repository.save(store.orgId, store.id, settings, updatedBy);
  }

  private refusal(code: string, field: string): BadRequestException {
    return new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message:
        REFUSAL_MESSAGES[code] ??
        REFUSAL_MESSAGES[DEPOSIT_SETTINGS_ERROR_CODES.invalid],
      code,
      field,
    });
  }
}
