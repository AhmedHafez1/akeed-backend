import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { AuthenticatedUser } from '../../../modules/auth/guards/dual-auth.guard';
import { VerificationHubService } from '../../../modules/verification-core/verification-hub.service';
import { EasyOrdersConnectionsRepository } from '../../database/repositories/easyorders-connections.repository';
import { IntegrationsRepository } from '../../database/repositories/integrations.repository';
import { OrdersRepository } from '../../database/repositories/orders.repository';
import { VerificationsRepository } from '../../database/repositories/verifications.repository';
import {
  EasyOrdersOrderNormalizer,
  easyOrdersText,
} from './easyorders-order.normalizer';

function shortNumber(value: unknown): string | null {
  const number = typeof value === 'number' ? String(value) : value;
  if (typeof number !== 'string' || !/^\d{1,15}$/.test(number)) return null;
  return Number(number) > 0 ? String(Number(number)) : null;
}

function canSend(order: Record<string, unknown>) {
  return order.status === 'pending' && order.payment_method === 'cod';
}

function orderNotFound() {
  return new NotFoundException({
    code: 'EASYORDERS_EXISTING_ORDER_NOT_FOUND',
    message: 'EasyOrders order not found.',
  });
}

function sourceUnavailable() {
  return new ServiceUnavailableException({
    code: 'EASYORDERS_EXISTING_ORDER_UNAVAILABLE',
    message: 'EasyOrders order lookup is unavailable.',
  });
}

type OrderStore = Awaited<
  ReturnType<EasyOrdersExistingOrderService['storeFor']>
>;
type ExistingOrder = {
  orderId: string;
  verificationStatus: string;
};

@Injectable()
export class EasyOrdersExistingOrderService {
  constructor(
    private readonly integrations: IntegrationsRepository,
    private readonly connections: EasyOrdersConnectionsRepository,
    private readonly orders: OrdersRepository,
    private readonly verifications: VerificationsRepository,
    private readonly normalizer: EasyOrdersOrderNormalizer,
    private readonly verificationHub: VerificationHubService,
  ) {}

  async preview(user: AuthenticatedUser, input: string) {
    const number = shortNumber(input);
    if (!number) {
      throw new BadRequestException({
        code: 'EASYORDERS_EXISTING_ORDER_NUMBER_INVALID',
        message: 'Enter an EasyOrders order number.',
      });
    }
    const store = await this.storeFor(user);
    const order = await this.readOrder(store, { shortId: number });
    const externalOrderId = easyOrdersText(order.id);
    if (shortNumber(order.short_id) !== number || !isUUID(externalOrderId))
      throw orderNotFound();

    const existing = await this.findExisting(store, externalOrderId);
    const normalized = this.normalizer.normalizeVerifiedOrder(
      order,
      store.connection,
      externalOrderId,
    );
    const details =
      normalized && !('skipped' in normalized) ? normalized : null;
    const phone = easyOrdersText(order.phone).replace(/\D/g, '');
    return {
      externalOrderId,
      number,
      sourceStatus: easyOrdersText(order.status),
      paymentMethod: easyOrdersText(order.payment_method),
      customerName: easyOrdersText(order.full_name),
      phoneLastFour: phone.length >= 7 ? phone.slice(-4) : null,
      currency: details?.currency ?? null,
      total: details?.totalPrice ?? null,
      canSend: !existing && canSend(order) && details !== null,
      existing,
    };
  }

  // This action is available even to Viewers of the connected account.
  // Connection changes and all other order writes retain their own guards.
  async send(user: AuthenticatedUser, externalOrderId: string) {
    const store = await this.storeFor(user);
    const order = await this.readOrder(store, { id: externalOrderId });
    if (order.id !== externalOrderId) throw orderNotFound();
    const existing = await this.findExisting(store, externalOrderId);
    if (existing) return { status: 'existing' as const, ...existing };
    if (!canSend(order)) {
      return {
        status: 'ineligible' as const,
        sourceStatus: easyOrdersText(order.status),
      };
    }

    const normalized = this.normalizer.normalizeVerifiedOrder(
      order,
      store.connection,
      externalOrderId,
      {
        id: externalOrderId,
        store_id: store.connection.storeId,
        status: order.status,
      },
      shortNumber(order.short_id) ?? undefined,
    );
    if (!normalized || 'skipped' in normalized) {
      return { status: 'unavailable' as const };
    }
    const processed = await this.verificationHub.handleNewOrder(
      normalized,
      store.integration,
      { explicitlyRequested: true },
    );
    // Look up on either outcome so a webhook can win while the hub checks
    // readiness, creates the verification, or claims the initial send.
    const current = await this.findExisting(store, externalOrderId);
    if ('skipped' in processed) {
      return current
        ? { status: 'existing' as const, ...current }
        : { status: 'unavailable' as const };
    }
    return {
      status: processed.existing
        ? ('existing' as const)
        : ('accepted' as const),
      orderId: processed.orderId,
      verificationStatus: current?.verificationStatus ?? 'pending',
    };
  }

  private async storeFor(user: AuthenticatedUser) {
    if (user.source !== 'supabase') throw orderNotFound();
    const integration = await this.integrations.findActiveByOrgAndPlatform(
      user.orgId,
      'easyorders',
    );
    if (!integration) throw orderNotFound();
    const connection = await this.connections.findByIntegration(
      integration.id,
      user.orgId,
    );
    if (!connection?.apiKeyEncrypted) throw sourceUnavailable();
    return {
      integration,
      connection,
      apiKeyEncrypted: connection.apiKeyEncrypted,
    };
  }

  private async readOrder(
    store: OrderStore,
    lookup: { id: string } | { shortId: string },
  ) {
    const result = await this.normalizer
      .readVerifiedOrder(store.connection, store.apiKeyEncrypted, lookup)
      .catch(() => {
        throw sourceUnavailable();
      });
    if ('skipped' in result) {
      if (
        ['order_not_found', 'store_mismatch', 'store_unverified'].includes(
          result.reason,
        )
      )
        throw orderNotFound();
      throw sourceUnavailable();
    }
    const current = await this.connections.findByIntegration(
      store.integration.id,
      store.integration.orgId,
    );
    if (
      current?.storeId !== store.connection.storeId ||
      current.apiKeyEncrypted !== store.apiKeyEncrypted
    )
      throw sourceUnavailable();
    return result.order;
  }

  private async findExisting(
    { integration }: OrderStore,
    externalOrderId: string,
  ): Promise<ExistingOrder | null> {
    const order = await this.orders.findBySourceExternalId({
      orgId: integration.orgId,
      integrationId: integration.id,
      externalOrderId,
    });
    if (!order) return null;
    // order.id came from the org- and integration-scoped lookup above.
    const verification = await this.verifications.findByOrderId(order.id);
    return {
      orderId: order.id,
      verificationStatus: verification?.status ?? 'recorded',
    };
  }
}
