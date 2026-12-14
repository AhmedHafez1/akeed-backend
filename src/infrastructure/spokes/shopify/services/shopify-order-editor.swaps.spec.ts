import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { ShopifyOrderEditGraphqlError } from './shopify-api.service.helpers';
import { ShopifyOrderEditorAdapter } from './shopify-order-editor.adapter';
import type { ShopifyApiService } from './shopify-api.service';
import {
  OrderEditStaleError,
  OrderEditVariantUnavailableError,
  type OrderEditSource,
} from '../../../../shared/ports/customer-order-editor.port';

const source: OrderEditSource = {
  connection: {
    id: 'integration',
    orgId: 'organization',
    platformType: 'shopify',
    platformStoreUrl: 'fixture.myshopify.com',
    accessToken: null,
    isActive: true,
    metadata: null,
  },
  externalOrderId: '1001',
};
const id = 'gid://shopify/Order/1001';
const productId = 'gid://shopify/Product/10';
const oldVariant = 'gid://shopify/ProductVariant/11';
const newVariant = 'gid://shopify/ProductVariant/12';
const foreignVariant = 'gid://shopify/ProductVariant/13';
const differentColor = 'gid://shopify/ProductVariant/14';
const lineId = 'gid://shopify/LineItem/20';
const secondLineId = 'gid://shopify/LineItem/21';
const price = (amount = '540.00') => ({
  presentmentMoney: { amount, currencyCode: 'EGP' },
});
const oldOption = {
  id: oldVariant,
  title: 'Medium / Olive',
  price: '270.00',
  inventoryQuantity: 15 as number | null,
  inventoryPolicy: 'DENY',
  availableForSale: true,
  selectedOptions: [
    { name: 'Size', value: 'Medium' },
    { name: 'Color', value: 'Olive' },
    { name: 'Fabric', value: 'Cotton' },
  ],
};
const newOption = {
  ...oldOption,
  id: newVariant,
  title: 'Large / Olive',
  selectedOptions: [
    { name: 'Size', value: 'Large' },
    { name: 'Color', value: 'Olive' },
    { name: 'Fabric', value: 'Cotton' },
  ],
};
const colorOption = {
  ...oldOption,
  id: differentColor,
  title: 'Medium / Sand',
  selectedOptions: oldOption.selectedOptions.map((option) =>
    option.name === 'Color' ? { ...option, value: 'Sand' } : option,
  ),
};
const order = {
  id,
  name: '#1001',
  updatedAt: '2026-12-10T12:00:00Z',
  cancelledAt: null,
  closed: false,
  merchantEditable: true,
  displayFinancialStatus: 'PENDING',
  displayFulfillmentStatus: 'UNFULFILLED',
  paymentGatewayNames: ['Cash on Delivery'],
  currentTotalPriceSet: price(),
  totalOutstandingSet: price(),
  lineItems: {
    nodes: [
      {
        id: lineId,
        title: 'T-shirt',
        variantTitle: oldOption.title,
        currentQuantity: 2,
        variant: { ...oldOption, product: { id: productId } },
      },
    ],
    pageInfo: { hasNextPage: false },
  },
};

function setup(
  overrides: {
    stock?: number;
    stagedTotal?: string;
    stagedOutstanding?: string;
    stagedQuantity?: number;
    refuseCommit?: boolean;
    version?: string;
    gateway?: string;
    secondLine?: boolean;
    candidate?: Partial<typeof newOption>;
    sizeName?: string;
    failOrder?: boolean;
  } = {},
) {
  const rename = <T>(value: T): T =>
    overrides.sizeName
      ? (JSON.parse(
          JSON.stringify(value).replaceAll(
            '"name":"Size"',
            `"name":${JSON.stringify(overrides.sizeName)}`,
          ),
        ) as T)
      : value;
  let committed = false;
  let addedVariant = newOption;
  let addedQuantity = 0;
  const sessionId = 'gid://shopify/CalculatedOrder/6';
  const calculation = (
    quantity: number,
    amount?: string,
    outstanding?: string,
  ) => ({
    userErrors: [],
    calculatedOrder: {
      id: sessionId,
      subtotalLineItemsQuantity: quantity,
      totalPriceSet: price(amount),
      totalOutstandingSet: price(outstanding ?? amount),
    },
  });
  const graphql = jest.fn(
    (...[, query, variables]: [unknown, string, Record<string, unknown>]) =>
      rename(respond(query, variables)),
  );
  function respond(query: string, variables: Record<string, unknown>) {
    if (overrides.failOrder && query.includes('query CustomerOrderEditorOrder'))
      throw new ShopifyOrderEditGraphqlError('CustomerOrderEditorOrder', [
        'ACCESS_DENIED',
      ]);
    if (query.includes('query CustomerOrderEditorOrder'))
      return {
        order: committed
          ? {
              ...order,
              lineItems: {
                ...order.lineItems,
                nodes: [
                  {
                    ...order.lineItems.nodes[0],
                    currentQuantity: addedQuantity,
                    variant: { ...addedVariant, product: { id: productId } },
                  },
                ],
              },
            }
          : {
              ...order,
              paymentGatewayNames: overrides.gateway
                ? [overrides.gateway]
                : order.paymentGatewayNames,
              lineItems: overrides.secondLine
                ? {
                    ...order.lineItems,
                    nodes: [
                      ...order.lineItems.nodes,
                      {
                        ...order.lineItems.nodes[0],
                        id: secondLineId,
                        variant: {
                          ...colorOption,
                          product: { id: productId },
                        },
                      },
                    ],
                  }
                : order.lineItems,
            },
      };
    if (query.includes('query CustomerOrderEditorVariants'))
      return {
        product: {
          variants: {
            nodes: [
              oldOption,
              {
                ...newOption,
                inventoryQuantity: overrides.stock ?? 15,
                ...overrides.candidate,
              },
              colorOption,
              {
                ...newOption,
                id: foreignVariant,
                selectedOptions: [
                  { name: 'Size', value: 'Large' },
                  { name: 'Color', value: 'Olive' },
                  { name: 'Fabric', value: 'Wool' },
                ],
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    if (query.includes('orderEditBegin'))
      return {
        orderEditBegin: {
          ...calculation(2),
          calculatedOrder: {
            ...calculation(2).calculatedOrder,
            lineItems: {
              nodes: [
                {
                  id: 'gid://shopify/CalculatedLineItem/20',
                  quantity: 2,
                  variant: { id: oldVariant },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      };
    if (query.includes('orderEditSetQuantity'))
      return { orderEditSetQuantity: calculation(0) };
    if (query.includes('orderEditAddVariant')) {
      addedVariant =
        variables.variant === differentColor ? colorOption : newOption;
      addedQuantity = variables.quantity as number;
      return {
        orderEditAddVariant: calculation(
          overrides.stagedQuantity ?? addedQuantity,
          overrides.stagedTotal,
          overrides.stagedOutstanding,
        ),
      };
    }
    if (query.includes('orderEditCommit')) {
      if (overrides.refuseCommit)
        return {
          orderEditCommit: {
            order: null,
            userErrors: [{ message: 'refused' }],
          },
        };
      committed = true;
      return { orderEditCommit: { order: { id }, userErrors: [] } };
    }
    throw new Error('Unexpected test query');
  }
  const api = {
    customerOrderEditGraphql: graphql,
  } as unknown as ShopifyApiService;
  return {
    adapter: new ShopifyOrderEditorAdapter(
      api,
      new ConfigService({ SHOPIFY_API_VERSION: overrides.version }),
    ),
    graphql,
    sessionId,
  };
}

describe('Shopify customer order editor', () => {
  it.each([undefined, '2026-01', '2026-04', '2026-07', '2026-10'])(
    'allows the supported Admin API version %s',
    (version) => expect(setup({ version }).adapter.available()).toBe(true),
  );

  it.each(['unstable', '2027-01'])('does not allow the %s API', (version) =>
    expect(setup({ version }).adapter.available()).toBe(false),
  );

  it.each([newVariant, differentColor])(
    'stages one swap for %s before one verified commit',
    async (variantId) => {
      const { adapter, graphql, sessionId } = setup({ gateway: 'manual' });
      const current = (await adapter.load(source))!;
      expect(current.lines[0].options.map((option) => option.id)).toEqual([
        newVariant,
        differentColor,
      ]);
      const prepared = (await adapter.prepare(source, {
        revision: current.revision,
        variants: [{ lineId, variantId }],
      }))!;
      expect(prepared.sessionId).toBe(sessionId);
      expect(await adapter.verify(source, prepared.target)).toBe(false);
      const staged = graphql.mock.calls.filter(([, query]) =>
        query.includes('mutation CustomerOrderEditorStage'),
      );
      expect(staged.map((call) => call[2].id)).toEqual([sessionId, sessionId]);
      expect(staged[0][2]).toMatchObject({ quantity: 0 });
      expect(staged.at(-1)?.[2]).toEqual({
        id: sessionId,
        variant: variantId,
        quantity: 2,
      });
      expect(
        graphql.mock.calls.map(([, query]) => query).join('\n'),
      ).not.toMatch(/address|phone/i);
      expect(await adapter.commit(source, sessionId)).toBe('accepted');
      expect(await adapter.verify(source, prepared.target)).toBe(true);
      expect(
        graphql.mock.calls.filter(([, query]) =>
          query.includes('orderEditCommit'),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([
    { stock: 1 },
    { stagedTotal: '600.00' },
    { stagedOutstanding: '600.00' },
    { stagedQuantity: 1 },
  ])(
    'rejects insufficient inventory or changes in quantity or price %j',
    async (overrides) => {
      const { adapter, graphql } = setup(overrides);
      const current = (await adapter.load(source))!;
      const prepare = adapter.prepare(source, {
        revision: current.revision,
        variants: [{ lineId, variantId: newVariant }],
      });
      if ('stock' in overrides)
        await expect(prepare).rejects.toBeInstanceOf(
          OrderEditVariantUnavailableError,
        );
      else await expect(prepare).resolves.toBeNull();
      expect(
        graphql.mock.calls.some(([, query]) =>
          query.includes('orderEditCommit'),
        ),
      ).toBe(false);
    },
  );

  it('rejects stale revisions and options that change an unrelated attribute before staging', async () => {
    const { adapter, graphql } = setup();
    const current = (await adapter.load(source))!;
    await expect(
      adapter.prepare(source, {
        revision: 'stale',
        variants: [{ lineId, variantId: newVariant }],
      }),
    ).rejects.toBeInstanceOf(OrderEditStaleError);
    await expect(
      adapter.prepare(source, {
        revision: current.revision,
        variants: [{ lineId, variantId: foreignVariant }],
      }),
    ).resolves.toBeNull();
    expect(
      graphql.mock.calls.some(([, query]) => query.includes('orderEditBegin')),
    ).toBe(false);
  });

  it('checks combined demand when multiple lines select the same variant', async () => {
    const { adapter, graphql } = setup({ stock: 3, secondLine: true });
    const current = (await adapter.load(source))!;
    expect(current.lines).toHaveLength(2);
    for (const line of current.lines)
      expect(line.options).toContainEqual(
        expect.objectContaining({ id: newVariant, available: true }),
      );
    await expect(
      adapter.prepare(source, {
        revision: current.revision,
        variants: current.lines.map(({ id }) => ({
          lineId: id,
          variantId: newVariant,
        })),
      }),
    ).rejects.toBeInstanceOf(OrderEditVariantUnavailableError);
    expect(
      graphql.mock.calls.some(([, query]) => query.includes('orderEditBegin')),
    ).toBe(false);
  });

  it('verifies an unchanged order without opening an edit session', async () => {
    const { adapter, graphql } = setup();
    const current = (await adapter.load(source))!;
    const prepared = (await adapter.prepare(source, {
      revision: current.revision,
      variants: [],
    }))!;
    expect(prepared.sessionId).toBe('');
    expect(await adapter.commit(source, prepared.sessionId)).toBe('accepted');
    expect(await adapter.verify(source, prepared.target)).toBe(true);
    expect(
      graphql.mock.calls.some(([, query]) => query.startsWith('mutation')),
    ).toBe(false);
  });

  it('keeps a Shopify refusal distinct from a verified write', async () => {
    const { adapter, sessionId } = setup({ refuseCommit: true });
    expect(await adapter.commit(source, sessionId)).toBe('rejected');
  });

  describe('variant eligibility', () => {
    const offered = async (overrides: Parameters<typeof setup>[0]) => {
      const { adapter } = setup(overrides);
      return (await adapter.load(source))!.lines[0].options;
    };

    it('describes the current variant by its size and color only', async () => {
      const { adapter } = setup();
      const [line] = (await adapter.load(source))!.lines;
      // The wool variant is not offered, so its values are not listed.
      expect(line.attributes).toEqual([
        { name: 'Size', value: 'Medium', values: ['Medium', 'Large'] },
        { name: 'Color', value: 'Olive', values: ['Olive', 'Sand'] },
      ]);
    });

    it('offers a variant that changes both size and color', async () => {
      const both = {
        id: newVariant,
        title: 'Large / Sand',
        selectedOptions: [
          { name: 'Size', value: 'Large' },
          { name: 'Color', value: 'Sand' },
          { name: 'Fabric', value: 'Cotton' },
        ],
      };
      expect(await offered({ candidate: both })).toContainEqual({
        id: newVariant,
        title: 'Large / Sand',
        available: true,
        attributes: [
          { name: 'Size', value: 'Large' },
          { name: 'Color', value: 'Sand' },
        ],
      });
    });

    it.each([
      'Size (EU)',
      'Sizes',
      'Age',
      'المقاس',
      'العمر',
      'Beden',
      'Taille',
    ])('recognises the %s option name', async (sizeName) =>
      expect((await offered({ sizeName })).map(({ id }) => id)).toContain(
        newVariant,
      ),
    );

    it.each(['Title', 'Style', 'Pack Size'])(
      'keeps the %s option fixed',
      async (sizeName) =>
        expect((await offered({ sizeName })).map(({ id }) => id)).not.toContain(
          newVariant,
        ),
    );

    it('hides a variant with a different price and refuses it at submit', async () => {
      const { adapter, graphql } = setup({ candidate: { price: '300.00' } });
      const current = (await adapter.load(source))!;
      expect(current.lines[0].options.map(({ id }) => id)).toEqual([
        differentColor,
      ]);
      await expect(
        adapter.prepare(source, {
          revision: current.revision,
          variants: [{ lineId, variantId: newVariant }],
        }),
      ).resolves.toBeNull();
      expect(
        graphql.mock.calls.some(([, query]) =>
          query.includes('orderEditBegin'),
        ),
      ).toBe(false);
    });

    it.each([
      [
        'untracked stock',
        { inventoryQuantity: 0, availableForSale: true },
        true,
      ],
      [
        'continue selling when out of stock',
        {
          inventoryQuantity: -3,
          inventoryPolicy: 'CONTINUE',
          availableForSale: true,
        },
        true,
      ],
      [
        'tracked stock sold out',
        { inventoryQuantity: 0, availableForSale: false },
        false,
      ],
      [
        'tracked stock below the ordered quantity',
        { inventoryQuantity: 1, availableForSale: true },
        false,
      ],
    ])('treats %s by Shopify policy', async (_label, candidate, sellable) => {
      const { adapter } = setup({ candidate });
      const current = (await adapter.load(source))!;
      expect(
        current.lines[0].options.find(({ id }) => id === newVariant)?.available,
      ).toBe(sellable);
      const prepare = adapter.prepare(source, {
        revision: current.revision,
        variants: [{ lineId, variantId: newVariant }],
      });
      if (sellable)
        await expect(prepare).resolves.toMatchObject({
          target: { quantities: { [newVariant]: 2 } },
        });
      else
        await expect(prepare).rejects.toBeInstanceOf(
          OrderEditVariantUnavailableError,
        );
    });

    it('returns no options for a single-variant product', async () => {
      const { adapter, graphql } = setup();
      graphql.mockImplementation((_connection, query: string) =>
        query.includes('query CustomerOrderEditorVariants')
          ? {
              product: {
                variants: {
                  nodes: [oldOption],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            }
          : { order },
      );
      expect((await adapter.load(source))!.lines[0].options).toEqual([]);
    });

    it('refuses a variant from another product or one never offered', async () => {
      const { adapter } = setup();
      const current = (await adapter.load(source))!;
      for (const variantId of [
        'gid://shopify/ProductVariant/999',
        foreignVariant,
        oldVariant,
      ])
        await expect(
          adapter.prepare(source, {
            revision: current.revision,
            variants: [{ lineId, variantId }],
          }),
        ).resolves.toBeNull();
    });
  });

  describe('diagnostic logs', () => {
    let logs: string[];
    beforeEach(() => {
      logs = [];
      const capture = (line: unknown) => {
        logs.push(String(line));
      };
      jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
    });
    afterEach(() => jest.restoreAllMocks());

    it('records variant counts, option names and exclusion reasons', async () => {
      const { adapter } = setup({ candidate: { price: '300.00' } });
      await adapter.load(source);
      const entry = JSON.parse(
        logs.find((line) => line.includes('customer-order-edit-load'))!,
      ) as Record<string, unknown>;
      expect(entry).toMatchObject({
        action: 'customer-order-edit-load',
        outcome: 'success',
        orgId: 'organization',
        shopifyOrderId: '1001',
        lines: [
          {
            productId,
            optionNames: ['Size', 'Color', 'Fabric'],
            retrieved: 4,
            eligible: 1,
            available: 1,
            excluded: { price_differs: 1, non_swappable_option_changed: 1 },
          },
        ],
      });
    });

    it('logs the failed Shopify operation and codes and rethrows', async () => {
      const { adapter } = setup({ failOrder: true });
      await expect(adapter.load(source)).rejects.toBeInstanceOf(
        ShopifyOrderEditGraphqlError,
      );
      const entry = JSON.parse(logs[0]) as Record<string, unknown>;
      expect(entry).toMatchObject({
        action: 'customer-order-edit-shopify-graphql',
        outcome: 'failure',
        operation: 'CustomerOrderEditorOrder',
        graphqlErrorCodes: ['ACCESS_DENIED'],
      });
      expect(logs.join('\n')).not.toMatch(/token|phone|order-edit#/i);
    });
  });
});
