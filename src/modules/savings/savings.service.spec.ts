import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { SavingsService } from './savings.service';

const owner = {
  userId: 'user-1',
  orgId: 'org-1',
  role: 'owner',
  source: 'supabase',
} as AuthenticatedUser;

function build(active: Array<{ id: string }>, saved: unknown) {
  const integrations = {
    findActiveByOrg: jest.fn(() => Promise.resolve(active)),
    setRefusedOrderCost: jest.fn(() => Promise.resolve(saved)),
  };
  return {
    service: new SavingsService(
      integrations as unknown as IntegrationsRepository,
    ),
    integrations,
  };
}

describe('SavingsService.setRefusedOrderCost', () => {
  it("saves the cost on the org's active store", async () => {
    const { service, integrations } = build([{ id: 'int-1' }], {
      amount: '95.500',
      currency: 'EGP',
    });

    await expect(
      service.setRefusedOrderCost(owner, { amount: 95.5, currency: 'EGP' }),
    ).resolves.toEqual({
      cost: { amount: 95.5, currency: 'EGP', source: 'merchant' },
    });
    expect(integrations.findActiveByOrg).toHaveBeenCalledWith('org-1');
    expect(integrations.setRefusedOrderCost).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      { amount: 95.5, currency: 'EGP' },
    );
  });

  it('refuses a viewer', async () => {
    const { service, integrations } = build([{ id: 'int-1' }], null);

    await expect(
      service.setRefusedOrderCost(
        { ...owner, role: 'viewer' } as AuthenticatedUser,
        { amount: 80, currency: 'EGP' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(integrations.setRefusedOrderCost).not.toHaveBeenCalled();
  });

  it.each([[[]], [[{ id: 'int-1' }, { id: 'int-2' }]]])(
    'refuses without exactly one active store',
    async (active) => {
      const { service, integrations } = build(active, null);

      await expect(
        service.setRefusedOrderCost(owner, { amount: 80, currency: 'EGP' }),
      ).rejects.toMatchObject({
        response: { code: 'SAVINGS_STORE_UNAVAILABLE' },
      });
      expect(integrations.setRefusedOrderCost).not.toHaveBeenCalled();
    },
  );

  it('refuses when the store stopped being active', async () => {
    const { service } = build([{ id: 'int-1' }], null);

    await expect(
      service.setRefusedOrderCost(owner, { amount: 80, currency: 'EGP' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
