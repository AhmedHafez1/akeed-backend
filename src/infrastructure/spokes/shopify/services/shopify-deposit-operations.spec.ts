import { executeShopifyDeposit } from './shopify-deposit-operations';
import type { DepositBalance } from '../../../../shared/deposits/deposit-handoff';

const marker = 'Akeed deposit (synthetic-id)';
const money = (value: number) => ({
  shopMoney: { amount: value.toFixed(2), currencyCode: 'EGP' },
  presentmentMoney: { amount: value.toFixed(2), currencyCode: 'EGP' },
});

function fixture({
  tax = 0,
  capacity = 900,
  timeout = false,
  paid = false,
} = {}) {
  let total = 1_000;
  let staged = total;
  const discountApplications: { description?: string; title?: string }[] = [
    { title: 'Existing promotion' },
  ];
  const tags: string[] = [];
  let metafield: { value: string; compareDigest: string } | null = null;
  const operations: string[] = [];
  const graphql = <T>(
    query: string,
    inputs: Record<string, unknown>,
  ): Promise<T> => {
    const result = () => {
      if (query.includes('query DepositOrder'))
        return {
          order: {
            id: 'gid://shopify/Order/101',
            tags,
            displayFinancialStatus: paid ? 'PAID' : 'PENDING',
            paymentGatewayNames: ['Cash on Delivery (COD)'],
            displayFulfillmentStatus: 'UNFULFILLED',
            cancelledAt: null,
            currentTotalPriceSet: money(total),
            totalOutstandingSet: money(paid ? 0 : total),
            currentTotalTaxSet: money(tax),
            totalShippingPriceSet: money(50),
            metafield,
            lineItems: {
              nodes: [
                {
                  id: 'Line1',
                  currentQuantity: 1,
                  discountedTotalSet: money(900),
                },
              ],
              pageInfo: { hasNextPage: false },
            },
            discountApplications: {
              nodes: discountApplications,
              pageInfo: { hasNextPage: false },
            },
          },
        };
      if (query.includes('mutation DepositBegin')) {
        operations.push('begin');
        staged = total;
        return {
          orderEditBegin: {
            calculatedOrder: {
              id: 'gid://shopify/CalculatedOrder/1',
              totalPriceSet: money(total),
              totalOutstandingSet: money(total),
              lineItems: {
                nodes: [
                  {
                    id: 'closed-line',
                    editableQuantity: 0,
                    editableSubtotalSet: money(100),
                  },
                  {
                    id: 'Line1',
                    editableQuantity: 1,
                    editableSubtotalSet: money(capacity),
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        };
      }
      if (query.includes('mutation DepositStage')) {
        operations.push('stage');
        if (inputs.line !== 'Line1') throw new Error('Wrong allocation');
        const discount = inputs.discount as { fixedValue: { amount: string } };
        const net =
          Math.round(
            Number(discount.fixedValue.amount) * (tax ? 1.14 : 1) * 100,
          ) / 100;
        staged = total - net;
        return {
          orderEditAddLineItemDiscount: {
            calculatedOrder: {
              id: 'gid://shopify/CalculatedOrder/1',
              totalPriceSet: money(staged),
              totalOutstandingSet: money(staged),
            },
          },
        };
      }
      if (query.includes('mutation DepositCommit')) {
        operations.push('commit');
        expect(query).toMatch(/notifyCustomer:\s*false/);
        discountApplications.push({ description: marker });
        total = staged;
        if (timeout) throw new Error('timed out after commit');
        return { orderEditCommit: { order: { id: 'order' } } };
      }
      if (query.includes('mutation DepositPublish')) {
        operations.push('publish');
        const [field] = inputs.fields as { value: string }[];
        metafield = { value: field.value, compareDigest: 'synthetic-digest' };
        return { metafieldsSet: { metafields: [{ id: 'field' }] } };
      }
      if (query.includes('tagsAdd')) {
        operations.push('tag');
        tags.push(...(inputs.tags as string[]));
        return { tagsAdd: { node: { id: 'order' } } };
      }
      throw new Error('Unexpected operation');
    };
    return Promise.resolve().then(() => result() as T);
  };
  return {
    graphql,
    operations,
    total: () => total,
    exported: () => JSON.parse(metafield?.value ?? '{}') as unknown,
  };
}

async function initialBalance(
  graphql: ReturnType<typeof fixture>['graphql'],
): Promise<DepositBalance> {
  const inspection = await executeShopifyDeposit(graphql, '101', {
    kind: 'inspect',
    marker,
  });
  if (inspection.outcome !== 'inspected' || !inspection.order)
    throw new Error('Order fixture unavailable');
  return {
    orderTotalMinor: 100_000,
    depositReceivedMinor: 20_000,
    codToCollectMinor: 80_000,
    currency: 'EGP',
    orderRevision: inspection.order.revision,
  };
}

describe('Shopify deposit outcomes', () => {
  it('detects a paid order even when Shopify names a COD gateway', async () => {
    const { graphql, operations } = fixture({ paid: true });
    expect(
      await executeShopifyDeposit(graphql, '101', { kind: 'inspect', marker }),
    ).toMatchObject({
      outcome: 'inspected',
      order: { paid: true, unpaid: false, outstandingMinor: 0 },
    });
    expect(operations).toEqual([]);
  });

  it.each([0, 114])(
    'checks staged and committed totals with tax %i, shipping, and an existing discount',
    async (tax) => {
      const { graphql, operations, total, exported } = fixture({ tax });
      const balance = await initialBalance(graphql);
      const staged = await executeShopifyDeposit(graphql, '101', {
        kind: 'stage',
        balance,
        marker,
      });
      if (staged.outcome !== 'staged')
        throw new Error('Discount fixture could not stage');
      const commit = {
        kind: 'commit',
        balance,
        attempt: staged.attempt,
      } as const;
      await expect(
        executeShopifyDeposit(graphql, '101', commit),
      ).resolves.toEqual({ outcome: 'applied' });
      expect(total()).toBe(800);
      const inspection = await executeShopifyDeposit(graphql, '101', {
        kind: 'inspect',
        marker,
      });
      if (inspection.outcome !== 'inspected' || !inspection.order)
        throw new Error('Order fixture unavailable');
      const readyBalance = {
        ...balance,
        orderRevision: inspection.order.revision,
      };
      const verify = {
        kind: 'tags',
        tag: 'deposit_received',
        verified: true,
        readyBalance,
      } as const;
      expect(await executeShopifyDeposit(graphql, '101', verify)).toEqual({
        outcome: 'rejected',
      });
      await executeShopifyDeposit(graphql, '101', {
        kind: 'publish',
        balance: readyBalance,
      });
      expect(await executeShopifyDeposit(graphql, '101', verify)).toEqual({
        outcome: 'applied',
      });
      expect(exported()).toEqual({
        orderTotalMinor: 100000,
        depositReceivedMinor: 20000,
        codToCollectMinor: 80000,
        currency: 'EGP',
      });
      expect(operations.slice(-2)).toEqual(['publish', 'tag']);
    },
  );

  it('reconciles a timeout after commit against Shopify before attempting another edit', async () => {
    const { graphql, operations, total } = fixture({ timeout: true });
    const balance = await initialBalance(graphql);
    const staged = await executeShopifyDeposit(graphql, '101', {
      kind: 'stage',
      balance,
      marker,
    });
    if (staged.outcome !== 'staged')
      throw new Error('Discount fixture could not stage');
    const commit = {
      kind: 'commit',
      balance,
      attempt: staged.attempt,
    } as const;
    expect(await executeShopifyDeposit(graphql, '101', commit)).toEqual({
      outcome: 'unavailable',
    });
    expect(await executeShopifyDeposit(graphql, '101', commit)).toEqual({
      outcome: 'applied',
    });
    expect(
      operations.filter((operation) => operation === 'commit'),
    ).toHaveLength(1);
    expect(total()).toBe(800);
  });

  it('cannot commit when eligible lines cannot cover the reduction', async () => {
    const { graphql, operations, total } = fixture({ capacity: 100 });
    const balance = await initialBalance(graphql);
    expect(
      await executeShopifyDeposit(graphql, '101', {
        kind: 'stage',
        balance,
        marker,
      }),
    ).toEqual({ outcome: 'rejected' });
    expect(operations).not.toContain('commit');
    expect(total()).toBe(1000);
  });

  it('exports the manual handoff balance and a waived full total without staging discounts', async () => {
    const { graphql, operations, exported } = fixture();
    const balance = await initialBalance(graphql);
    await executeShopifyDeposit(graphql, '101', { kind: 'publish', balance });
    expect(exported()).toMatchObject({ codToCollectMinor: 80000 });
    await executeShopifyDeposit(graphql, '101', {
      kind: 'publish',
      balance: {
        ...balance,
        depositReceivedMinor: 0,
        codToCollectMinor: 100000,
      },
    });
    expect(exported()).toMatchObject({ codToCollectMinor: 100000 });
    expect(operations).toEqual(['publish', 'publish']);
  });
});
