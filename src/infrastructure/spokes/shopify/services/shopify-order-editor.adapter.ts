import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { classifyCodStatus } from '../../../../shared/commerce/payment-signals';
import {
  OrderEditStaleError,
  OrderEditShippingUnverifiedError,
  OrderEditVariantUnavailableError,
  type CustomerOrderEditChanges,
  type CustomerOrderEditorPort,
  type EditableOrder,
  type OrderEditMoney,
  type OrderEditSource,
  type OrderEditTarget,
  type ProductOrderEditDraft,
  type PreparedProductOrderEdit,
  type PreparedCustomerOrderEdit,
} from '../../../../shared/ports/customer-order-editor.port';
import {
  buildBackendLog,
  normalizeError,
} from '../../../../shared/logging/backend-log.util';
import {
  ShopifyOrderEditGraphqlError,
  graphqlOperationName,
  toOrderGid,
} from './shopify-api.service.helpers';
import { ShopifyApiService } from './shopify-api.service';
import { isShopifyManualUnpaidCod } from './shopify-payment-signals';
import {
  swapExclusion,
  swappableAttributes,
  variantSellable,
  type SwapExclusion,
  type SwapVariant,
} from './shopify-order-edit-variants.policy';

const STABLE_ORDER_EDIT_VERSIONS = new Set([
  '2026-01',
  '2026-04',
  '2026-07',
  '2026-10',
]);
const MONEY = '{ presentmentMoney { amount currencyCode } }';
const VARIANT_FIELDS =
  'id title price inventoryQuantity inventoryPolicy availableForSale selectedOptions { name value }';
const CATALOG_VARIANT_FIELDS = `${VARIANT_FIELDS} product { id title status onlineStoreUrl }`;
const STAGED_LINE_FIELDS = `nodes { id quantity variant { id } discountedUnitPriceSet ${MONEY} } pageInfo { hasNextPage }`;
const STAGED_PRODUCT_FIELDS = `
  lineItems(first:100) { ${STAGED_LINE_FIELDS} }
  addedLineItems(first:12) { ${STAGED_LINE_FIELDS} }
  shippingLines { title price ${MONEY} stagedStatus }
  subtotalPriceSet ${MONEY}
`;
type MoneyBag = { presentmentMoney: OrderEditMoney };
type MutationErrors = { userErrors: { field?: string[]; message: string }[] };
type CalculatedLine = {
  id: string;
  quantity: number;
  variant: { id: string } | null;
  discountedUnitPriceSet?: MoneyBag;
};
type CalculatedLines = {
  nodes: CalculatedLine[];
  pageInfo: { hasNextPage: boolean };
};
type Staged = MutationErrors & {
  calculatedOrder: {
    id: string;
    lineItems?: CalculatedLines;
    addedLineItems?: CalculatedLines;
    shippingLines?: {
      title: string;
      price: MoneyBag;
      stagedStatus: string;
    }[];
    subtotalPriceSet?: MoneyBag | null;
    subtotalLineItemsQuantity: number;
    totalPriceSet: MoneyBag;
    totalOutstandingSet: MoneyBag;
  } | null;
};
type Variant = SwapVariant;
type LineExclusion =
  | 'no_variant'
  | 'duplicate_variant_line'
  | 'product_missing';
type LineDiagnostics = {
  productId: string | null;
  optionNames: string[];
  retrieved: number;
  eligible: number;
  available: number;
  excluded: Partial<Record<SwapExclusion | LineExclusion, number>>;
};
type CatalogVariant = Variant & {
  product: {
    id: string;
    title: string;
    status: string;
    onlineStoreUrl: string | null;
  };
};
type ShippingLine = {
  title: string;
  isRemoved: boolean;
  originalPriceSet: MoneyBag;
  currentDiscountedPriceSet: MoneyBag;
};
type OrderShipping = {
  id: string;
  updatedAt: string;
  shippingLines: { nodes: ShippingLine[]; pageInfo: { hasNextPage: boolean } };
};
type KeptShipping = { title: string; price: OrderEditMoney }[];
const SHIPPING = `query CustomerOrderEditorShipping($id: ID!) {
  order(id:$id) {
    id updatedAt
    shippingLines(first:10) {
      pageInfo { hasNextPage }
      nodes { title isRemoved originalPriceSet ${MONEY} currentDiscountedPriceSet ${MONEY} }
    }
  }
}`;
type ShopifyLine = {
  id: string;
  title: string;
  variantTitle: string | null;
  currentQuantity: number;
  variant: (Variant & { product: { id: string } }) | null;
};
type ShopifyOrder = {
  id: string;
  name: string;
  updatedAt: string;
  cancelledAt: string | null;
  closed: boolean;
  merchantEditable: boolean;
  displayFinancialStatus: string;
  displayFulfillmentStatus: string;
  paymentGatewayNames: string[];
  currentTotalPriceSet: MoneyBag;
  totalOutstandingSet: MoneyBag;
  lineItems: { nodes: ShopifyLine[]; pageInfo: { hasNextPage: boolean } };
};
const ORDER = `query CustomerOrderEditorOrder($id: ID!) {
  order(id:$id) {
    id name updatedAt cancelledAt closed merchantEditable displayFinancialStatus displayFulfillmentStatus
    paymentGatewayNames currentTotalPriceSet ${MONEY} totalOutstandingSet ${MONEY}
    lineItems(first:250) {
      pageInfo { hasNextPage }
      nodes { id title variantTitle currentQuantity variant { ${VARIANT_FIELDS} product { id } } }
    }
  }
}`;
const VARIANTS = `query CustomerOrderEditorVariants($id: ID!, $after: String) {
  product(id:$id) { variants(first:100, after:$after) {
    nodes { ${VARIANT_FIELDS} }
    pageInfo { hasNextPage endCursor }
  } }
}`;

function canonicalAmount(value: string) {
  return /^\d+(\.\d+)?$/.test(value)
    ? value
        .replace(/^0+(?=\d)/, '')
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '')
    : null;
}

export function sameOrderEditMoney(
  left: OrderEditMoney,
  right: OrderEditMoney,
) {
  const amount = canonicalAmount(left.amount);
  return (
    amount !== null &&
    left.currencyCode === right.currencyCode &&
    amount === canonicalAmount(right.amount)
  );
}

function quantitiesOf(
  order: ShopifyOrder,
  replacements: ReadonlyMap<string, string> = new Map(),
  removals: ReadonlySet<string> = new Set(),
) {
  const quantities: Record<string, number> = {};
  for (const line of order.lineItems.nodes) {
    if (line.currentQuantity <= 0 || removals.has(line.id)) continue;
    const id = replacements.get(line.id) ?? line.variant?.id ?? line.id;
    quantities[id] = (quantities[id] ?? 0) + line.currentQuantity;
  }
  return quantities;
}

/**
 * Free-text words for Shopify search, the last one as a prefix so a partly
 * typed name still matches. Search-syntax characters are dropped.
 */
function catalogSearchTerms(search: string): string {
  const words = search
    .normalize('NFKC')
    .replace(/[\\"'():*!<>=~^{}[\]-]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !/^(and|or|not)$/i.test(word))
    .slice(0, 8);
  if (words.length) words[words.length - 1] += '*';
  return words.join(' ');
}

/** Each size, age or color of the line, with the values on offer in store order. */
function lineAttributes(
  current: Variant,
  variants: Variant[],
  offered: Set<string>,
) {
  const shown = variants.filter(
    ({ id }) => id === current.id || offered.has(id),
  );
  if (!shown.some(({ id }) => id === current.id)) shown.unshift(current);
  return swappableAttributes(current).map(({ name, value }) => ({
    name,
    value,
    values: [
      ...new Set(
        shown.flatMap((variant) =>
          variant.selectedOptions
            .filter((option) => option.name === name)
            .map((option) => option.value),
        ),
      ),
    ],
  }));
}

function catalogAvailable(variant: CatalogVariant): boolean {
  return (
    variant.product.status === 'ACTIVE' &&
    Boolean(variant.product.onlineStoreUrl) &&
    variantSellable(variant, 1)
  );
}

function sameShipping(left: KeptShipping, right: KeptShipping) {
  const key = (lines: KeptShipping) =>
    lines
      .map(({ title, price }) =>
        JSON.stringify([title, price.currencyCode, Number(price.amount)]),
      )
      .sort();
  const [a, b] = [key(left), key(right)];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameQuantities(
  left: Record<string, number>,
  right: Record<string, number>,
) {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([id, quantity]) => right[id] === quantity)
  );
}

@Injectable()
export class ShopifyOrderEditorAdapter implements CustomerOrderEditorPort {
  private readonly logger = new Logger(ShopifyOrderEditorAdapter.name);

  constructor(
    private readonly api: ShopifyApiService,
    private readonly config: ConfigService,
  ) {}

  available(): boolean {
    return STABLE_ORDER_EDIT_VERSIONS.has(
      this.config.get<string>('SHOPIFY_API_VERSION') ?? '2026-01',
    );
  }

  private async query<T>(
    source: OrderEditSource,
    query: string,
    variables: Record<string, unknown>,
  ) {
    try {
      return await this.api.customerOrderEditGraphql<T>(
        source.connection,
        query,
        variables,
      );
    } catch (error) {
      this.logger.warn(
        buildBackendLog(ShopifyOrderEditorAdapter.name, {
          action: 'customer-order-edit-shopify-graphql',
          outcome: 'failure',
          orgId: source.connection.orgId,
          shopifyOrderId: source.externalOrderId,
          operation: graphqlOperationName(query),
          ...(error instanceof ShopifyOrderEditGraphqlError
            ? { graphqlErrorCodes: error.codes }
            : normalizeError(error)),
        }),
      );
      throw error;
    }
  }

  private refused(source: OrderEditSource, reason: string) {
    this.logger.log(
      buildBackendLog(ShopifyOrderEditorAdapter.name, {
        action: 'customer-order-edit-prepare',
        outcome: 'skipped',
        orgId: source.connection.orgId,
        shopifyOrderId: source.externalOrderId,
        reason,
      }),
    );
    return null;
  }

  private async order(source: OrderEditSource) {
    const id = toOrderGid(source.externalOrderId);
    const { order } = await this.query<{ order: ShopifyOrder | null }>(
      source,
      ORDER,
      { id },
    );
    return order?.id === id && !order.lineItems.pageInfo.hasNextPage
      ? order
      : null;
  }

  /** Stores in SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS, or every store with `*`. */
  productEditsAvailable(source: OrderEditSource): Promise<boolean> {
    const pilot = (
      this.config.get<string>('SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS') ?? ''
    )
      .split(',')
      .map((id) => id.trim().toLowerCase());
    return Promise.resolve(
      pilot.includes('*') ||
        pilot.includes(source.connection.orgId.toLowerCase()),
    );
  }

  /**
   * Searches products, not variants: on productVariants Shopify's `title`
   * filter matches the variant title ("Red"), never the product name.
   */
  async catalog(source: OrderEditSource, search: string, after?: string) {
    type CatalogProduct = CatalogVariant['product'] & {
      variants: { nodes: Variant[] };
    };
    const { products } = await this.query<{
      products: {
        nodes: CatalogProduct[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    }>(
      source,
      `query CustomerOrderEditorCatalog($query:String!, $after:String) {
        products(first:12, after:$after, query:$query, sortKey:RELEVANCE) {
          nodes { id title status onlineStoreUrl variants(first:50) { nodes { ${VARIANT_FIELDS} } } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      {
        query: [
          'status:active published_status:published',
          catalogSearchTerms(search),
        ]
          .filter(Boolean)
          .join(' '),
        after,
      },
    );
    return {
      items: products.nodes
        .flatMap(({ variants, ...product }) =>
          variants.nodes.map((variant) => ({ ...variant, product })),
        )
        .filter(catalogAvailable)
        .map((variant) => ({
          variantId: variant.id,
          title: variant.product.title,
          variantTitle: variant.title,
        })),
      nextCursor: products.pageInfo.hasNextPage
        ? products.pageInfo.endCursor
        : null,
    };
  }

  private async variants(source: OrderEditSource, id: string) {
    type Page = {
      nodes: Variant[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
    const variants: Variant[] = [];
    let after: string | null = null;
    do {
      const { product }: { product: { variants: Page } | null } =
        await this.query(source, VARIANTS, { id, after });
      if (!product) return [];
      variants.push(...product.variants.nodes);
      after = product.variants.pageInfo.hasNextPage
        ? product.variants.pageInfo.endCursor
        : null;
    } while (after);
    return variants;
  }

  private async snapshot(
    source: OrderEditSource,
    order: ShopifyOrder,
    priceChanges = false,
  ): Promise<EditableOrder | null> {
    const total = order.currentTotalPriceSet.presentmentMoney;
    const cod =
      classifyCodStatus(order.paymentGatewayNames) === 'cod' ||
      isShopifyManualUnpaidCod({
        financial_status: order.displayFinancialStatus,
        payment_gateway_names: order.paymentGatewayNames,
      });
    if (
      order.cancelledAt ||
      order.closed ||
      !order.merchantEditable ||
      order.displayFinancialStatus !== 'PENDING' ||
      order.displayFulfillmentStatus !== 'UNFULFILLED' ||
      !cod ||
      !sameOrderEditMoney(total, order.totalOutstandingSet.presentmentMoney)
    )
      return null;
    const available = new Map<string, Promise<Variant[]>>();
    const liveLines = order.lineItems.nodes.filter(
      (line) => line.currentQuantity > 0,
    );
    // A variant identifies a calculated line only when it occurs once.
    const variantOccurrences = new Map<string, number>();
    for (const { variant } of liveLines) {
      if (variant)
        variantOccurrences.set(
          variant.id,
          (variantOccurrences.get(variant.id) ?? 0) + 1,
        );
    }
    const diagnostics: LineDiagnostics[] = [];
    const lines = await Promise.all(
      liveLines.map(async (line) => {
        const current = line.variant;
        const productId = current?.product.id ?? null;
        const editable =
          current !== null && variantOccurrences.get(current.id) === 1;
        if (editable && productId && !available.has(productId))
          available.set(productId, this.variants(source, productId));
        const variants =
          editable && productId ? ((await available.get(productId)) ?? []) : [];
        const diagnostic: LineDiagnostics = {
          productId,
          optionNames: current?.selectedOptions.map(({ name }) => name) ?? [],
          retrieved: variants.length,
          eligible: 0,
          available: 0,
          excluded: {},
        };
        const exclude = (reason: SwapExclusion | LineExclusion) => {
          diagnostic.excluded[reason] = (diagnostic.excluded[reason] ?? 0) + 1;
        };
        if (!current) exclude('no_variant');
        else if (!editable) exclude('duplicate_variant_line');
        else if (!variants.length) exclude('product_missing');
        const options = current
          ? variants.flatMap((candidate) => {
              if (candidate.id === current.id) return [];
              const reason = swapExclusion(current, candidate, {
                priceChanges,
              });
              if (reason) {
                exclude(reason);
                return [];
              }
              const sellable = variantSellable(candidate, line.currentQuantity);
              diagnostic.eligible += 1;
              if (sellable) diagnostic.available += 1;
              return [
                {
                  id: candidate.id,
                  title: candidate.title,
                  available: sellable,
                  attributes: swappableAttributes(candidate),
                },
              ];
            })
          : [];
        diagnostics.push(diagnostic);
        return {
          id: line.id,
          productId,
          variantId: current?.id ?? null,
          title: line.title,
          variantTitle: line.variantTitle ?? '',
          quantity: line.currentQuantity,
          removable: editable,
          attributes: current
            ? lineAttributes(
                current,
                variants,
                new Set(options.map(({ id }) => id)),
              )
            : [],
          options,
        };
      }),
    );
    this.logger.log(
      buildBackendLog(ShopifyOrderEditorAdapter.name, {
        action: 'customer-order-edit-load',
        outcome: lines.some(({ options }) => options.length)
          ? 'success'
          : 'skipped',
        orgId: source.connection.orgId,
        shopifyOrderId: source.externalOrderId,
        lineCount: lines.length,
        lines: diagnostics,
      }),
    );
    const revision = createHash('sha256')
      .update(JSON.stringify([order.updatedAt, quantitiesOf(order), total]))
      .digest('hex');
    return { number: order.name, revision, lines, total };
  }

  async load(
    source: OrderEditSource,
    { priceChanges = false }: { priceChanges?: boolean } = {},
  ) {
    const order = await this.order(source);
    if (!order) return this.refusedLoad(source, 'order_unavailable');
    return (
      (await this.snapshot(source, order, priceChanges)) ??
      this.refusedLoad(source, 'order_ineligible', {
        financialStatus: order.displayFinancialStatus,
        fulfillmentStatus: order.displayFulfillmentStatus,
        cancelled: order.cancelledAt !== null,
        closed: order.closed,
        merchantEditable: order.merchantEditable,
      })
    );
  }

  private refusedLoad(
    source: OrderEditSource,
    reason: string,
    details: Record<string, unknown> = {},
  ) {
    this.logger.log(
      buildBackendLog(ShopifyOrderEditorAdapter.name, {
        action: 'customer-order-edit-load',
        outcome: 'skipped',
        orgId: source.connection.orgId,
        shopifyOrderId: source.externalOrderId,
        reason,
        ...details,
      }),
    );
    return null;
  }

  async prepare(
    source: OrderEditSource,
    changes: CustomerOrderEditChanges,
  ): Promise<PreparedCustomerOrderEdit | null> {
    return this.prepareChanges(source, changes);
  }

  async prepareProductEdit(
    source: OrderEditSource,
    draft: ProductOrderEditDraft,
  ): Promise<PreparedProductOrderEdit | null> {
    const prepared = await this.prepareChanges(source, draft, draft);
    return prepared?.originalTotal
      ? { ...prepared, originalTotal: prepared.originalTotal }
      : null;
  }

  private async prepareChanges(
    source: OrderEditSource,
    changes: CustomerOrderEditChanges,
    draft?: ProductOrderEditDraft,
  ): Promise<
    (PreparedCustomerOrderEdit & { originalTotal?: OrderEditMoney }) | null
  > {
    if (
      draft &&
      draft.variants.length + draft.removals.length + draft.additions.length >
        12
    )
      return null;
    const order = await this.order(source);
    if (!order) return this.refused(source, 'order_unavailable');
    const current = await this.snapshot(source, order, Boolean(draft));
    if (!current) return this.refused(source, 'order_ineligible');
    if (current.revision !== changes.revision) throw new OrderEditStaleError();
    const replacements = new Map(
      changes.variants.map(({ lineId, variantId }) => [lineId, variantId]),
    );
    if (replacements.size !== changes.variants.length)
      return this.refused(source, 'duplicate_line');
    const removed = new Set(draft?.removals);
    if (removed.size !== (draft?.removals.length ?? 0))
      return this.refused(source, 'duplicate_removal');
    const removals: { variantId: string; quantity: number }[] = [];
    const additions = new Map<
      string,
      { quantity: number; productId: string }
    >();
    for (const [lineId, variantId] of replacements) {
      if (removed.has(lineId)) return null;
      const line = current.lines.find(({ id }) => id === lineId);
      const option = line?.options.find(
        (candidate) => candidate.id === variantId,
      );
      if (!line?.variantId || !line.productId || !option)
        return this.refused(source, 'variant_not_offered');
      if (!option.available) throw new OrderEditVariantUnavailableError();
      removals.push({ variantId: line.variantId, quantity: line.quantity });
      additions.set(variantId, {
        productId: line.productId,
        quantity: (additions.get(variantId)?.quantity ?? 0) + line.quantity,
      });
    }
    for (const lineId of removed) {
      const line = current.lines.find((candidate) => candidate.id === lineId);
      if (!line?.variantId || !line.removable) return null;
      removals.push({ variantId: line.variantId, quantity: line.quantity });
    }
    const catalogIds = new Set(
      draft?.additions.map(({ variantId }) => variantId),
    );
    if (catalogIds.size !== (draft?.additions.length ?? 0)) return null;
    if (catalogIds.size) {
      const { nodes } = await this.query<{ nodes: (CatalogVariant | null)[] }>(
        source,
        `query CustomerOrderEditorAddedVariants($ids:[ID!]!) {
          nodes(ids:$ids) { ... on ProductVariant { ${CATALOG_VARIANT_FIELDS} } }
        }`,
        { ids: [...catalogIds] },
      );
      for (const { variantId, quantity } of draft?.additions ?? []) {
        const variant = nodes.find((item) => item?.id === variantId);
        const requested = (additions.get(variantId)?.quantity ?? 0) + quantity;
        if (
          !variant ||
          !catalogAvailable(variant) ||
          !variantSellable(variant, requested)
        )
          throw new OrderEditVariantUnavailableError();
        additions.set(variantId, {
          quantity: requested,
          productId: variant.product.id,
        });
      }
    }
    for (const [variantId, { quantity, productId }] of additions) {
      if (catalogIds.has(variantId)) continue;
      const candidate = (await this.variants(source, productId)).find(
        (variant) => variant.id === variantId,
      );
      if (!candidate || !variantSellable(candidate, quantity))
        throw new OrderEditVariantUnavailableError();
    }
    const target: OrderEditTarget = {
      quantities: quantitiesOf(order, replacements, removed),
      total: current.total,
    };
    for (const { variantId, quantity } of draft?.additions ?? []) {
      target.quantities[variantId] =
        (target.quantities[variantId] ?? 0) + quantity;
    }
    if (!Object.keys(target.quantities).length) return null;
    if (!removals.length && !additions.size) {
      return {
        sessionId: '',
        target,
        ...(draft && { originalTotal: current.total }),
      };
    }
    const { orderEditBegin: begin } = await this.query<{
      orderEditBegin: Staged;
    }>(
      source,
      `mutation CustomerOrderEditorBegin($id: ID!) { orderEditBegin(id:$id) {
        userErrors { field message } calculatedOrder { id lineItems(first:${draft ? 100 : 250}) {
          pageInfo { hasNextPage } nodes { id quantity variant { id } }
        } subtotalLineItemsQuantity totalPriceSet ${MONEY} totalOutstandingSet ${MONEY} }
      } }`,
      { id: order.id },
    );
    let calculated = begin.calculatedOrder;
    if (
      begin.userErrors.length ||
      !calculated ||
      calculated.lineItems?.pageInfo.hasNextPage
    )
      return this.refused(source, 'begin_rejected');
    const id = calculated.id;
    const originals = calculated.lineItems?.nodes ?? [];
    const initialQuantity = calculated.subtotalLineItemsQuantity;
    let remainingStages = removals.length + additions.size;
    for (const { variantId, quantity } of removals) {
      const matches = originals.filter(
        (item) => item.variant?.id === variantId,
      );
      if (matches.length !== 1 || matches[0].quantity !== quantity)
        return this.refused(source, 'line_match_ambiguous');
      remainingStages -= 1;
      calculated = await this.stage(
        source,
        'orderEditSetQuantity',
        '$line:ID!, $quantity:Int!',
        'lineItemId:$line, quantity:$quantity, restock:true',
        { id, line: matches[0].id, quantity: 0 },
        Boolean(draft && remainingStages === 0),
      );
      if (!calculated) return this.refused(source, 'stage_rejected');
    }
    for (const [variant, { quantity }] of additions) {
      remainingStages -= 1;
      calculated = await this.stage(
        source,
        'orderEditAddVariant',
        '$variant:ID!, $quantity:Int!',
        'variantId:$variant, quantity:$quantity, allowDuplicates:true',
        { id, variant, quantity },
        Boolean(draft && remainingStages === 0),
      );
      if (!calculated) return this.refused(source, 'stage_rejected');
    }
    if (draft) {
      const total = calculated.totalOutstandingSet.presentmentMoney;
      if (!sameOrderEditMoney(total, calculated.totalPriceSet.presentmentMoney))
        return null;
      const shipping = await this.verifyKeptShipping(
        source,
        order,
        calculated,
        target,
      );
      return {
        sessionId: id,
        target: { ...target, total, shipping },
        originalTotal: current.total,
      };
    }
    if (
      calculated.subtotalLineItemsQuantity !== initialQuantity ||
      !sameOrderEditMoney(
        current.total,
        calculated.totalPriceSet.presentmentMoney,
      ) ||
      !sameOrderEditMoney(
        current.total,
        calculated.totalOutstandingSet.presentmentMoney,
      )
    )
      return this.refused(source, 'staged_total_changed');
    return { sessionId: id, target };
  }

  private async stage(
    source: OrderEditSource,
    mutation: string,
    types: string,
    args: string,
    variables: Record<string, unknown>,
    includeProductDetails: boolean,
  ) {
    const result = await this.query<Record<string, Staged>>(
      source,
      `mutation CustomerOrderEditorStage($id:ID!, ${types}) {
        ${mutation}(id:$id, ${args}) { userErrors { field message }
          calculatedOrder { id subtotalLineItemsQuantity totalPriceSet ${MONEY} totalOutstandingSet ${MONEY}
            ${includeProductDetails ? STAGED_PRODUCT_FIELDS : ''}
          }
        }
      }`,
      variables,
    );
    return result[mutation].userErrors.length
      ? null
      : result[mutation].calculatedOrder;
  }

  private async shipping(source: OrderEditSource) {
    const id = toOrderGid(source.externalOrderId);
    const { order } = await this.query<{ order: OrderShipping | null }>(
      source,
      SHIPPING,
      { id },
    );
    if (order?.id !== id || order.shippingLines.pageInfo.hasNextPage)
      return null;
    const lines: KeptShipping = [];
    for (const line of order.shippingLines.nodes) {
      if (line.isRemoved) continue;
      // A discounted shipping line could be repriced by the edit.
      if (
        !sameOrderEditMoney(
          line.originalPriceSet.presentmentMoney,
          line.currentDiscountedPriceSet.presentmentMoney,
        )
      )
        return null;
      lines.push({
        title: line.title,
        price: line.originalPriceSet.presentmentMoney,
      });
    }
    return { updatedAt: order.updatedAt, lines };
  }

  /**
   * Product edits keep the order's original shipping charge: Shopify's
   * staged edit must leave every shipping line unchanged.
   */
  private async verifyKeptShipping(
    source: OrderEditSource,
    liveOrder: ShopifyOrder,
    calculated: NonNullable<Staged['calculatedOrder']>,
    target: OrderEditTarget,
  ): Promise<KeptShipping> {
    const original = await this.shipping(source);
    if (original && original.updatedAt !== liveOrder.updatedAt)
      throw new OrderEditStaleError();
    const staged = calculated.shippingLines ?? [];
    if (
      !original ||
      !calculated.lineItems ||
      !calculated.addedLineItems ||
      calculated.lineItems.pageInfo.hasNextPage ||
      calculated.addedLineItems.pageInfo.hasNextPage ||
      !sameShipping(
        original.lines,
        staged.map((line) => {
          if (line.stagedStatus !== 'NONE')
            throw new OrderEditShippingUnverifiedError();
          return { title: line.title, price: line.price.presentmentMoney };
        }),
      ) ||
      original.lines.some(
        ({ price }) => price.currencyCode !== target.total.currencyCode,
      )
    )
      throw new OrderEditShippingUnverifiedError();
    const quantities: Record<string, number> = {};
    for (const line of [
      ...calculated.lineItems.nodes,
      ...calculated.addedLineItems.nodes,
    ]) {
      if (!line.quantity) continue;
      if (!line.variant) throw new OrderEditShippingUnverifiedError();
      quantities[line.variant.id] =
        (quantities[line.variant.id] ?? 0) + line.quantity;
    }
    if (!sameQuantities(quantities, target.quantities))
      throw new OrderEditShippingUnverifiedError();
    return original.lines;
  }

  async commit(
    source: OrderEditSource,
    sessionId: string,
  ): Promise<'accepted' | 'rejected'> {
    if (!sessionId) return 'accepted';
    const { orderEditCommit } = await this.query<{
      orderEditCommit: MutationErrors & { order: { id: string } | null };
    }>(
      source,
      `mutation CustomerOrderEditorCommit($id:ID!) {
        orderEditCommit(id:$id, notifyCustomer:false) { order { id } userErrors { field message } }
      }`,
      { id: sessionId },
    );
    if (orderEditCommit.userErrors.length && !orderEditCommit.order)
      return 'rejected';
    if (orderEditCommit.order?.id !== toOrderGid(source.externalOrderId))
      throw new Error('Shopify commit result unknown');
    return 'accepted';
  }

  async verify(source: OrderEditSource, target: OrderEditTarget) {
    const order = await this.order(source);
    const matches = Boolean(
      order &&
      !order.cancelledAt &&
      !order.closed &&
      sameOrderEditMoney(
        target.total,
        order.currentTotalPriceSet.presentmentMoney,
      ) &&
      sameOrderEditMoney(
        target.total,
        order.totalOutstandingSet.presentmentMoney,
      ) &&
      sameQuantities(quantitiesOf(order), target.quantities),
    );
    if (!matches || !target.shipping) return matches;
    const shipping = await this.shipping(source);
    return Boolean(
      shipping &&
      shipping.updatedAt === order?.updatedAt &&
      sameShipping(shipping.lines, target.shipping),
    );
  }
}
