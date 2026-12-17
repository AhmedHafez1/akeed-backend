import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import type { RefusedOrderCost } from '../../shared/savings/refused-order-cost.policy';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { assertOrganizationWriteAllowed } from '../auth/organization-role';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import type { SetRefusedOrderCostDto } from './dto/set-refused-order-cost.dto';

/** The store's own cost of a refused COD order, for the money saved card. */
@Injectable()
export class SavingsService {
  private readonly logger = new Logger(SavingsService.name);

  constructor(private readonly integrations: IntegrationsRepository) {}

  /** Owners and admins set the cost for their org's one active store. */
  async setRefusedOrderCost(
    user: AuthenticatedUser,
    payload: SetRefusedOrderCostDto,
  ): Promise<{ cost: RefusedOrderCost }> {
    assertOrganizationWriteAllowed(user.role, {
      code: 'ORGANIZATION_ROLE_REQUIRED',
      message: 'Only an owner or admin can change the store settings.',
    });
    const active = await this.integrations.findActiveByOrg(user.orgId);
    const saved =
      active.length === 1
        ? await this.integrations.setRefusedOrderCost(
            user.orgId,
            active[0].id,
            {
              amount: payload.amount,
              currency: payload.currency,
            },
          )
        : null;
    if (!saved)
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'There is no single active store to update.',
        code: 'SAVINGS_STORE_UNAVAILABLE',
      });

    this.logger.log(
      buildBackendLog(SavingsService.name, {
        action: 'refused-order-cost-set',
        outcome: 'success',
        orgId: user.orgId,
        integrationId: active[0].id,
      }),
    );
    return {
      cost: {
        amount: Number(saved.amount),
        currency: saved.currency,
        source: 'merchant',
      },
    };
  }
}
