import { Injectable, Logger } from '@nestjs/common';
import { isPlanFeatureAvailable } from '../../shared/billing/plan-features.policy';
import { ConfigService } from '@nestjs/config';
import { VerificationDepositsRepository } from '../../infrastructure/database/repositories/verification-deposits.repository';
import { readDepositRequestsConfig } from '../../shared/config/deposit-requests.config';
import { resolveDepositCountry } from '../../shared/deposits/deposit-countries';
import type { DepositPlan } from '../../shared/deposits/deposit-plan';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { isTerminalStatus } from '../../shared/verification/verification-lifecycle';
import { decideDepositEligibility } from './deposit-eligibility.policy';

/**
 * Decides whether a customer's Confirm opens a deposit (D1-D3). Reads only
 * the database and the switch, so the webhook path can hold it without the
 * sending stack.
 */
@Injectable()
export class DepositConfirmPlanner {
  private readonly logger = new Logger(DepositConfirmPlanner.name);

  constructor(
    private readonly config: ConfigService,
    private readonly deposits: VerificationDepositsRepository,
  ) {}

  /**
   * The deposit a customer's Confirm opens, computed before the answer is
   * written; null when the order is not asked for one, which leaves the
   * Confirm exactly as it is today.
   */
  async planForConfirm(params: {
    verificationId: string;
    /** The receiving number's organization, when the reply names one. */
    orgId?: string;
  }): Promise<DepositPlan | null> {
    const carried = await this.deposits.carriedForConfirm(
      params.verificationId,
      params.orgId,
    );
    if (carried) return carried;
    const switchOn = readDepositRequestsConfig(this.config).enabled;
    if (!switchOn) return null;
    const facts = await this.deposits.loadConfirmFacts(
      params.verificationId,
      params.orgId,
    );
    if (!facts) return null;
    const country = resolveDepositCountry(facts.store);
    const decision = decideDepositEligibility({
      switchOn,
      planAllows: isPlanFeatureAvailable(facts.store, 'deposits'),
      depositCurrency: country?.country.currency ?? null,
      settings: facts.store.isActive ? facts.settings : null,
      intent: 'confirmed',
      isTestOrder: facts.isTestOrder,
      orderPaid: facts.orderPaid,
      orderClosed: facts.merchantCanceled || isTerminalStatus(facts.status),
      orderTotal: facts.orderTotal,
      orderCurrency: facts.orderCurrency,
    });
    if (!decision.eligible) {
      // Stores that never turned deposits on are the common case: no log.
      if (decision.reason !== 'setting_off' || facts.settings.enabled)
        this.logger.log(
          buildBackendLog(DepositConfirmPlanner.name, {
            action: 'deposit-plan',
            outcome: 'skipped',
            orgId: facts.orgId,
            verificationId: facts.verificationId,
            reason: decision.reason,
          }),
        );
      return null;
    }
    return {
      orgId: facts.orgId,
      integrationId: facts.integrationId,
      verificationId: facts.verificationId,
      orderId: facts.orderId,
      confirmationCycle: facts.confirmationCycle,
      amountMinor: decision.amountMinor,
      currency: decision.currency,
      orderTotalMinor: decision.orderTotalMinor,
      amountType: decision.amountType,
      amountValue: decision.amountValue,
      overdueHours: decision.overdueHours,
    };
  }
}
