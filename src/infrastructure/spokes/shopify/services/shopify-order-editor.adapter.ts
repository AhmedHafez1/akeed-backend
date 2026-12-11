import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { classifyCodStatus } from '../../../../shared/commerce/payment-signals';
import {
  OrderEditStaleError,
  OrderEditVariantUnavailableError,
  type CustomerOrderEditChanges,
  type CustomerOrderEditorPort,
  type EditableOrder,
  type OrderEditMoney,
  type OrderEditSource,
  type OrderEditTarget,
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
const SIZE_OR_COLOR =
  /^(?:size|colou?r|المقاس|مقاس|اللون|لون|talla|color|taille|couleur|beden|renk|سائز|رنگ)$/iu;
type MoneyBag = { presentmentMoney: OrderEditMoney };
type MutationErrors = { userErrors: { field?: string[]; message: string }[] };
type CalculatedLine = {
  id: string;
  quantity: number;
  variant: { id: string } | null;
};
type Staged = MutationErrors & {
  calculatedOrder: {
    id: string;
    lineItems?: { nodes: CalculatedLine[]; pageInfo: { hasNextPage: boolean } };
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
) {
  const quantities: Record<string, number> = {};
  for (const line of order.lineItems.nodes) {
    if (line.currentQuantity <= 0) continue;
    const id = replacements.get(line.id) ?? line.variant?.id ?? line.id;
    quantities[id] = (quantities[id] ?? 0) + line.currentQuantity;
  }
  return quantities;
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
    const order = await this.order(source);
    if (!order) return null;
    const current = await this.snapshot(source, order);
    if (!current) return null;
    if (current.revision !== changes.revision) throw new OrderEditStaleError();
    const replacements = new Map(
      changes.variants.map(({ lineId, variantId }) => [lineId, variantId]),
    );
    if (replacements.size !== changes.variants.length) return null;
    const removals: { variantId: string; quantity: number }[] = [];
    const additions = new Map<
      string,
      { quantity: number; productId: string }
    >();
    for (const [lineId, variantId] of replacements) {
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
    for (const [variantId, { quantity, productId }] of additions) {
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
      quantities: quantitiesOf(order, replacements),
      total: current.total,
    };
    if (!replacements.size) return { sessionId: '', target };
    const { orderEditBegin: begin } = await this.query<{
      orderEditBegin: Staged;
    }>(
      source,
      `mutation CustomerOrderEditorBegin($id: ID!) { orderEditBegin(id:$id) {
        userErrors { field message } calculatedOrder { id lineItems(first:250) {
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
    for (const { variantId, quantity } of removals) {
      const matches = originals.filter(
        (item) => item.variant?.id === variantId,
      );
      if (matches.length !== 1 || matches[0].quantity !== quantity) return null;
      calculated = await this.stage(
        source,
        'orderEditSetQuantity',
        '$line:ID!, $quantity:Int!',
        'lineItemId:$line, quantity:$quantity, restock:true',
        { id, line: matches[0].id, quantity: 0 },
      );
      if (!calculated) return null;
    }
    for (const [variant, { quantity }] of additions) {
      calculated = await this.stage(
        source,
        'orderEditAddVariant',
        '$variant:ID!, $quantity:Int!',
        'variantId:$variant, quantity:$quantity, allowDuplicates:true',
        { id, variant, quantity },
      );
      if (!calculated) return null;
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
  ) {
    const result = await this.query<Record<string, Staged>>(
      source,
      `mutation CustomerOrderEditorStage($id:ID!, ${types}) {
        ${mutation}(id:$id, ${args}) { userErrors { field message }
          calculatedOrder { id subtotalLineItemsQuantity totalPriceSet ${MONEY} totalOutstandingSet ${MONEY} }
        }
      }`,
      variables,
    );
    return result[mutation].userErrors.length
      ? null
      : result[mutation].calculatedOrder;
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
    return Boolean(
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
  }
}
