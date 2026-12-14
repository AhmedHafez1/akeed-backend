import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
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
import { toOrderGid } from './shopify-api.service.helpers';
import { ShopifyApiService } from './shopify-api.service';
import { isShopifyManualUnpaidCod } from './shopify-payment-signals';

const STABLE_ORDER_EDIT_VERSIONS = new Set([
  '2026-01',
  '2026-04',
  '2026-07',
  '2026-10',
]);
const MONEY = '{ presentmentMoney { amount currencyCode } }';
const VARIANT_FIELDS =
  'id title inventoryQuantity product { id title status onlineStoreUrl }';
const STAGED_LINE_FIELDS = `nodes { id quantity variant { id } discountedUnitPriceSet ${MONEY} } pageInfo { hasNextPage }`;
const STAGED_PRODUCT_FIELDS = `
  lineItems(first:100) { ${STAGED_LINE_FIELDS} }
  addedLineItems(first:12) { ${STAGED_LINE_FIELDS} }
  shippingLines { title price ${MONEY} stagedStatus }
  subtotalPriceSet ${MONEY}
`;
const SIZE_OR_COLOR =
  /^(?:size|colou?r|المقاس|مقاس|اللون|لون|talla|color|taille|couleur|beden|renk|سائز|رنگ)$/iu;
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
type Variant = {
  id: string;
  title: string;
  inventoryQuantity: number | null;
  selectedOptions: { name: string; value: string }[];
};
type CatalogVariant = Pick<Variant, 'id' | 'title' | 'inventoryQuantity'> & {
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
  custom: boolean;
  shippingRateHandle: string | null;
  originalPriceSet: MoneyBag;
  currentDiscountedPriceSet: MoneyBag;
};
type OrderShipping = {
  id: string;
  updatedAt: string;
  taxesIncluded: boolean;
  customer: { id: string } | null;
  shippingAddress: {
    address1: string | null;
    address2: string | null;
    city: string | null;
    countryCodeV2: string | null;
    provinceCode: string | null;
    zip: string | null;
  } | null;
  shippingLines: { nodes: ShippingLine[]; pageInfo: { hasNextPage: boolean } };
};
const SHIPPING = `query CustomerOrderEditorShipping($id: ID!) {
  order(id:$id) {
    id updatedAt taxesIncluded customer { id }
    shippingAddress { address1 address2 city countryCodeV2 provinceCode zip }
    shippingLines(first:10) {
      pageInfo { hasNextPage }
      nodes { title isRemoved custom shippingRateHandle
        originalPriceSet ${MONEY} currentDiscountedPriceSet ${MONEY} }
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
      nodes { id title variantTitle currentQuantity variant { id title inventoryQuantity selectedOptions { name value } product { id } } }
    }
  }
}`;
const VARIANTS = `query CustomerOrderEditorVariants($id: ID!, $after: String) {
  product(id:$id) { variants(first:100, after:$after) {
    nodes { id title inventoryQuantity selectedOptions { name value } }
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

function canSwap(original: Variant, candidate: Variant): boolean {
  if (
    candidate.id === original.id ||
    original.selectedOptions.length !== candidate.selectedOptions.length
  )
    return false;
  return original.selectedOptions.every(({ name, value }) => {
    const next = candidate.selectedOptions.find(
      (option) => option.name === name,
    );
    return (
      next !== undefined &&
      (next.value === value || SIZE_OR_COLOR.test(name.trim()))
    );
  });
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

function catalogAvailable(variant: CatalogVariant): boolean {
  return (
    variant.product.status === 'ACTIVE' &&
    Boolean(variant.product.onlineStoreUrl) &&
    (variant.inventoryQuantity ?? 0) > 0
  );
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
  constructor(
    private readonly api: ShopifyApiService,
    private readonly config: ConfigService,
  ) {}

  available(): boolean {
    return STABLE_ORDER_EDIT_VERSIONS.has(
      this.config.get<string>('SHOPIFY_API_VERSION') ?? '2026-01',
    );
  }

  private query<T>(
    source: OrderEditSource,
    query: string,
    variables: Record<string, unknown>,
  ) {
    return this.api.customerOrderEditGraphql<T>(
      source.connection,
      query,
      variables,
    );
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

  async productEditsAvailable(source: OrderEditSource): Promise<boolean> {
    const pilot = this.config
      .get<string>('SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS')
      ?.split(',')
      .map((id) => id.trim().toLowerCase());
    if (!pilot?.includes(source.connection.orgId.toLowerCase())) return false;
    const { currentAppInstallation } = await this.query<{
      currentAppInstallation: { accessScopes: { handle: string }[] } | null;
    }>(
      source,
      'query CustomerOrderEditorScopes { currentAppInstallation { accessScopes { handle } } }',
      {},
    );
    return Boolean(
      currentAppInstallation?.accessScopes.some(
        ({ handle }) => handle === 'write_draft_orders',
      ),
    );
  }

  async catalog(source: OrderEditSource, search: string, after?: string) {
    const term = search.replace(/[\\"]/g, '\\$&');
    const { productVariants } = await this.query<{
      productVariants: {
        nodes: CatalogVariant[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    }>(
      source,
      `query CustomerOrderEditorCatalog($query:String!, $after:String) {
        productVariants(first:24, after:$after, query:$query) {
          nodes { ${VARIANT_FIELDS} } pageInfo { hasNextPage endCursor }
        }
      }`,
      {
        query: [
          'status:active published_status:published',
          term && `title:"${term}"`,
        ]
          .filter(Boolean)
          .join(' '),
        after,
      },
    );
    return {
      items: productVariants.nodes.filter(catalogAvailable).map((variant) => ({
        variantId: variant.id,
        title: variant.product.title,
        variantTitle: variant.title,
      })),
      nextCursor: productVariants.pageInfo.hasNextPage
        ? productVariants.pageInfo.endCursor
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
    const lines = await Promise.all(
      liveLines.map(async (line) => {
        const current = line.variant;
        const productId = current?.product.id ?? null;
        const editable =
          current !== null && variantOccurrences.get(current.id) === 1;
        if (editable && productId && !available.has(productId))
          available.set(productId, this.variants(source, productId));
        const variants =
          editable && productId ? await available.get(productId) : [];
        return {
          id: line.id,
          productId,
          variantId: current?.id ?? null,
          title: line.title,
          variantTitle: line.variantTitle ?? '',
          quantity: line.currentQuantity,
          removable: editable,
          options: current
            ? (variants ?? [])
                .filter((candidate) => canSwap(current, candidate))
                .map((candidate) => ({
                  id: candidate.id,
                  title: candidate.title,
                  available:
                    candidate.inventoryQuantity !== null &&
                    candidate.inventoryQuantity >= line.currentQuantity,
                }))
            : [],
        };
      }),
    );
    const revision = createHash('sha256')
      .update(JSON.stringify([order.updatedAt, quantitiesOf(order), total]))
      .digest('hex');
    return { number: order.name, revision, lines, total };
  }

  async load(source: OrderEditSource) {
    const order = await this.order(source);
    return order ? this.snapshot(source, order) : null;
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
    if (!order) return null;
    const current = await this.snapshot(source, order);
    if (!current) return null;
    if (current.revision !== changes.revision) throw new OrderEditStaleError();
    const replacements = new Map(
      changes.variants.map(({ lineId, variantId }) => [lineId, variantId]),
    );
    if (replacements.size !== changes.variants.length) return null;
    const removed = new Set(draft?.removals);
    if (removed.size !== (draft?.removals.length ?? 0)) return null;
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
      if (!line?.variantId || !line.productId || !option) return null;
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
          nodes(ids:$ids) { ... on ProductVariant { ${VARIANT_FIELDS} } }
        }`,
        { ids: [...catalogIds] },
      );
      for (const { variantId, quantity } of draft?.additions ?? []) {
        const variant = nodes.find((item) => item?.id === variantId);
        const requested = (additions.get(variantId)?.quantity ?? 0) + quantity;
        if (
          !variant ||
          !catalogAvailable(variant) ||
          (variant.inventoryQuantity ?? 0) < requested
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
      if (
        candidate?.inventoryQuantity == null ||
        candidate.inventoryQuantity < quantity
      )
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
      return null;
    const id = calculated.id;
    const originals = calculated.lineItems?.nodes ?? [];
    const initialQuantity = calculated.subtotalLineItemsQuantity;
    let remainingStages = removals.length + additions.size;
    for (const { variantId, quantity } of removals) {
      const matches = originals.filter(
        (item) => item.variant?.id === variantId,
      );
      if (matches.length !== 1 || matches[0].quantity !== quantity) return null;
      remainingStages -= 1;
      calculated = await this.stage(
        source,
        'orderEditSetQuantity',
        '$line:ID!, $quantity:Int!',
        'lineItemId:$line, quantity:$quantity, restock:true',
        { id, line: matches[0].id, quantity: 0 },
        Boolean(draft && remainingStages === 0),
      );
      if (!calculated) return null;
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
      if (!calculated) return null;
    }
    if (draft) {
      const total = calculated.totalOutstandingSet.presentmentMoney;
      if (!sameOrderEditMoney(total, calculated.totalPriceSet.presentmentMoney))
        return null;
      const shipping = await this.verifyDraftShipping(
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
      return null;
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
    const active = order.shippingLines.nodes.filter((line) => !line.isRemoved);
    const [line] = active;
    if (
      active.length !== 1 ||
      line.custom ||
      !line.shippingRateHandle ||
      !sameOrderEditMoney(
        line.originalPriceSet.presentmentMoney,
        line.currentDiscountedPriceSet.presentmentMoney,
      )
    )
      return null;
    return {
      order,
      title: line.title,
      rateHandle: line.shippingRateHandle,
      price: line.originalPriceSet.presentmentMoney,
    };
  }

  private async verifyDraftShipping(
    source: OrderEditSource,
    liveOrder: ShopifyOrder,
    calculated: NonNullable<Staged['calculatedOrder']>,
    target: OrderEditTarget,
  ) {
    const original = await this.shipping(source);
    if (original && original.order.updatedAt !== liveOrder.updatedAt)
      throw new OrderEditStaleError();
    const address = original?.order.shippingAddress;
    const currencyCode = target.total.currencyCode;
    const [shipping] = calculated.shippingLines ?? [];
    const subtotal = calculated.subtotalPriceSet?.presentmentMoney;
    if (
      !original?.order.customer ||
      !address?.countryCodeV2 ||
      !address.address1 ||
      original.price.currencyCode !== currencyCode ||
      calculated.shippingLines?.length !== 1 ||
      shipping?.title !== original.title ||
      shipping.stagedStatus !== 'NONE' ||
      !sameOrderEditMoney(original.price, shipping.price.presentmentMoney) ||
      !subtotal ||
      !calculated.lineItems ||
      !calculated.addedLineItems ||
      calculated.lineItems.pageInfo.hasNextPage ||
      calculated.addedLineItems.pageInfo.hasNextPage
    )
      throw new OrderEditShippingUnverifiedError();

    const quantities: Record<string, number> = {};
    const lineItems: {
      variantId: string;
      quantity: number;
      priceOverride: OrderEditMoney;
    }[] = [];
    for (const line of [
      ...calculated.lineItems.nodes,
      ...calculated.addedLineItems.nodes,
    ]) {
      if (!line.quantity) continue;
      const variantId = line.variant?.id;
      const price = line.discountedUnitPriceSet?.presentmentMoney;
      if (
        !variantId ||
        price?.currencyCode !== currencyCode ||
        !sameOrderEditMoney(price, price)
      )
        throw new OrderEditShippingUnverifiedError();
      quantities[variantId] = (quantities[variantId] ?? 0) + line.quantity;
      lineItems.push({
        variantId,
        quantity: line.quantity,
        priceOverride: price,
      });
    }
    if (!sameQuantities(quantities, target.quantities))
      throw new OrderEditShippingUnverifiedError();
    const { countryCodeV2, ...destination } = address;
    const { draftOrderCalculate } = await this.query<{
      draftOrderCalculate: MutationErrors & {
        calculatedDraftOrder: {
          availableShippingRates: { handle: string; price: OrderEditMoney }[];
          subtotalPriceSet: MoneyBag;
          taxesIncluded: boolean;
        } | null;
      };
    }>(
      source,
      `mutation CustomerOrderEditorShippingQuote($input: DraftOrderInput!) {
        draftOrderCalculate(input:$input) { userErrors { field message }
          calculatedDraftOrder { taxesIncluded subtotalPriceSet ${MONEY}
            availableShippingRates { handle price { amount currencyCode } }
          }
        }
      }`,
      {
        input: {
          purchasingEntity: { customerId: original.order.customer.id },
          shippingAddress: { ...destination, countryCode: countryCodeV2 },
          presentmentCurrencyCode: currencyCode,
          acceptAutomaticDiscounts: false,
          lineItems,
        },
      },
    );
    const quote = draftOrderCalculate.calculatedDraftOrder;
    const rates = quote?.availableShippingRates.filter(
      (rate) => rate.handle === original.rateHandle,
    );
    if (
      draftOrderCalculate.userErrors.length ||
      quote?.taxesIncluded !== original.order.taxesIncluded ||
      !sameOrderEditMoney(subtotal, quote.subtotalPriceSet.presentmentMoney) ||
      rates?.length !== 1 ||
      !sameOrderEditMoney(original.price, rates[0].price)
    )
      throw new OrderEditShippingUnverifiedError();
    const latest = await this.order(source);
    if (!latest || latest.updatedAt !== liveOrder.updatedAt)
      throw new OrderEditStaleError();
    return { rateHandle: original.rateHandle, price: original.price };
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
      shipping.order.updatedAt === order?.updatedAt &&
      shipping.rateHandle === target.shipping.rateHandle &&
      sameOrderEditMoney(shipping.price, target.shipping.price),
    );
  }
}
