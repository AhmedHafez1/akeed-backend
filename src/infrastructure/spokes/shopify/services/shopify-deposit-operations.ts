import { createHash } from 'node:crypto';
import { resolveCodEligibility } from '../../../../modules/verification-core/cod-eligibility';
import { isShopifyManualUnpaidCod } from './shopify-payment-signals';
import type {
  DepositCommerceOperation,
  DepositCommerceResult,
  DepositOrderSnapshot,
} from '../../../../shared/commerce/deposit-commerce-outcome';
import type { DepositStoreTag } from '../../../../shared/deposits/deposit.types';
import {
  fromMinorUnits,
  toMinorUnits,
} from '../../../../modules/deposits/deposit-amount.policy';
import { ShopifyGraphqlError, toOrderGid } from './shopify-api.service.helpers';

const STATUS_TAGS: Record<DepositStoreTag, string> = {
  waiting_for_deposit: 'Akeed: Waiting for deposit',
  receipt_to_review: 'Akeed: Receipt to review',
  deposit_not_paid: 'Akeed: Deposit Not Paid',
  deposit_received: 'Akeed: Deposit Received',
};
const VERIFIED_TAG = 'Akeed: Verified';
const MONEY =
  'shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }';
const CALCULATED_TOTALS =
  'totalPriceSet { ' + MONEY + ' } totalOutstandingSet { ' + MONEY + ' }';
interface MoneyBag {
  shopMoney: { amount: string; currencyCode: string };
  presentmentMoney: { amount: string; currencyCode: string };
}
interface Calculated {
  id: string;
  totalPriceSet: MoneyBag;
  totalOutstandingSet: MoneyBag;
  lineItems?: {
    nodes: {
      id: string;
      editableQuantity: number;
      editableSubtotalSet: MoneyBag;
      calculatedDiscountAllocations?: {
        discountApplication: { id: string; description: string | null };
      }[];
    }[];
    pageInfo: { hasNextPage: boolean };
  };
}
interface ShopifyDepositOrder {
  id: string;
  cancelledAt: string | null;
  displayFinancialStatus: string;
  paymentGatewayNames: string[];
  displayFulfillmentStatus: string;
  currentTotalPriceSet: MoneyBag;
  totalOutstandingSet: MoneyBag;
  currentTotalTaxSet: MoneyBag;
  totalShippingPriceSet: MoneyBag;
  lineItems: {
    nodes: {
      id: string;
      currentQuantity: number;
      discountedTotalSet: MoneyBag;
    }[];
    pageInfo: { hasNextPage: boolean };
  };
  discountApplications: {
    nodes: { description?: string; title?: string }[];
    pageInfo: { hasNextPage: boolean };
  };
  tags: string[];
  metafield: { value: string; compareDigest: string } | null;
}
type Graphql = <T>(
  query: string,
  variables: Record<string, unknown>,
) => Promise<T>;

function minor(bag: MoneyBag, currency: string): number | null {
  if (
    bag.shopMoney.currencyCode !== currency ||
    bag.presentmentMoney.currencyCode !== currency
  )
    return null;
  const shop = toMinorUnits(bag.shopMoney.amount, currency);
  const presentment = toMinorUnits(bag.presentmentMoney.amount, currency);
  return shop === presentment ? shop : null;
}

async function readOrder(graphql: Graphql, id: string) {
  const { order } = await graphql<{ order: ShopifyDepositOrder | null }>(
    `
    query DepositOrder($id: ID!) {
      order(id: $id) {
        id tags cancelledAt displayFinancialStatus paymentGatewayNames displayFulfillmentStatus
        currentTotalPriceSet { ${MONEY} } totalOutstandingSet { ${MONEY} }
        currentTotalTaxSet { ${MONEY} } totalShippingPriceSet { ${MONEY} }
        lineItems(first: 100) {
          nodes { id currentQuantity discountedTotalSet { ${MONEY} } } pageInfo { hasNextPage }
        }
        discountApplications(first: 100) {
          nodes { ...on ManualDiscountApplication { description title } } pageInfo { hasNextPage }
        }
        metafield(namespace:"akeed", key:"cod_deposit") { value compareDigest }
      }
    }`,
    { id },
  );
  return order;
}

function snapshot(
  order: ShopifyDepositOrder,
  marker: string,
): DepositOrderSnapshot | null {
  const currency = order.currentTotalPriceSet.shopMoney.currencyCode;
  const total = minor(order.currentTotalPriceSet, currency);
  const outstanding = minor(order.totalOutstandingSet, currency);
  if (
    total === null ||
    outstanding === null ||
    order.lineItems.pageInfo.hasNextPage ||
    order.discountApplications.pageInfo.hasNextPage
  )
    return null;
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        order.currentTotalPriceSet,
        order.totalOutstandingSet,
        order.currentTotalTaxSet,
        order.totalShippingPriceSet,
        order.displayFinancialStatus,
        order.paymentGatewayNames,
        order.lineItems.nodes,
        order.discountApplications.nodes,
      ]),
    )
    .digest('hex');
  const gatewayNames = order.paymentGatewayNames ?? [];
  const cod =
    resolveCodEligibility(gatewayNames).eligible ||
    isShopifyManualUnpaidCod({
      payment_gateway_names: gatewayNames,
      financial_status: order.displayFinancialStatus,
    });
  return {
    revision,
    currency,
    totalMinor: total,
    outstandingMinor: outstanding,
    paid: order.displayFinancialStatus === 'PAID',
    unpaid:
      cod &&
      order.displayFinancialStatus === 'PENDING' &&
      total === outstanding,
    canceled: Boolean(order.cancelledAt),
    unshipped: !['FULFILLED', 'PARTIALLY_FULFILLED'].includes(
      order.displayFulfillmentStatus,
    ),
    hasDepositDiscount: order.discountApplications.nodes.some(
      (discount) =>
        discount.description === marker || discount.title === marker,
    ),
  };
}

export async function executeShopifyDeposit(
  request: Graphql,
  externalId: string,
  operation: DepositCommerceOperation,
): Promise<DepositCommerceResult> {
  const id = toOrderGid(externalId);
  const deadline = Date.now() + 60_000;
  const graphql: Graphql = <T>(
    query: string,
    variables: Record<string, unknown>,
  ) => {
    if (Date.now() >= deadline)
      throw new Error('Shopify deposit operation timed out');
    return request<T>(query, variables);
  };
  try {
    const order = await readOrder(graphql, id);
    if (!order)
      return operation.kind === 'inspect'
        ? { outcome: 'inspected', order: null }
        : { outcome: 'rejected' };
    if (operation.kind === 'inspect') {
      const current = snapshot(order, operation.marker);
      if (!current) return { outcome: 'rejected' };
      if (
        operation.reprice &&
        current.hasDepositDiscount &&
        current.unpaid &&
        !current.canceled
      ) {
        const total = await beforeDepositAdjustment(
          graphql,
          id,
          current,
          operation.marker,
        );
        const refreshed = await readOrder(graphql, id);
        if (
          !refreshed ||
          snapshot(refreshed, operation.marker)?.revision !== current.revision
        )
          return { outcome: 'unavailable' };
        if (total !== null) current.preAdjustmentTotalMinor = total;
      }
      return { outcome: 'inspected', order: current };
    }
    if (operation.kind === 'tags') {
      if (operation.readyBalance) {
        const { orderRevision, ...balance } = operation.readyBalance;
        if (
          order.cancelledAt ||
          snapshot(order, '')?.revision !== orderRevision ||
          !samePublishedBalance(order.metafield?.value, balance)
        )
          return { outcome: 'rejected' };
      }
      const tag = operation.tag ? STATUS_TAGS[operation.tag] : null;
      const add = [
        tag,
        operation.verified && !order.cancelledAt ? VERIFIED_TAG : null,
      ].filter(
        (value): value is string =>
          value !== null && !order.tags.includes(value),
      );
      const remove = [...Object.values(STATUS_TAGS), VERIFIED_TAG].filter(
        (value) =>
          order.tags.includes(value) &&
          value !== tag &&
          (value !== VERIFIED_TAG || !operation.verified || order.cancelledAt),
      );
      if (remove.length) await tags(graphql, 'tagsRemove', id, remove);
      if (add.length) await tags(graphql, 'tagsAdd', id, add);
      return { outcome: 'applied' };
    }
    if (operation.kind === 'publish') {
      if (!operation.balance) {
        if (order.metafield)
          await graphql(
            `
              mutation DepositClear($id: ID!) {
                metafieldsDelete(
                  metafields: [
                    { ownerId: $id, namespace: "akeed", key: "cod_deposit" }
                  ]
                ) {
                  userErrors {
                    message
                  }
                }
              }
            `,
            { id },
          );
        return { outcome: 'applied' };
      }
      const { orderRevision, ...balance } = operation.balance;
      if (order.cancelledAt || snapshot(order, '')?.revision !== orderRevision)
        return { outcome: 'rejected' };
      const value = JSON.stringify(balance);
      if (!samePublishedBalance(order.metafield?.value, balance))
        await graphql(
          `
            mutation DepositPublish($fields: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $fields) {
                metafields {
                  id
                }
                userErrors {
                  message
                }
              }
            }
          `,
          {
            fields: [
              {
                ownerId: id,
                namespace: 'akeed',
                key: 'cod_deposit',
                type: 'json',
                value,
                compareDigest: order.metafield?.compareDigest ?? null,
              },
            ],
          },
        );
      return { outcome: 'applied' };
    }

    const marker =
      operation.kind === 'stage'
        ? operation.marker
        : operation.attempt.discountMarker;
    const current = snapshot(order, marker);
    const balance = operation.balance;
    if (!current || !current.unpaid || current.canceled || !current.unshipped)
      return { outcome: 'rejected' };
    if (operation.kind === 'commit' && current.hasDepositDiscount)
      return current.totalMinor === balance.codToCollectMinor &&
        current.outstandingMinor === balance.codToCollectMinor
        ? { outcome: 'applied' }
        : { outcome: 'rejected' };
    if (
      current.hasDepositDiscount ||
      current.revision !== balance.orderRevision
    )
      return { outcome: 'rejected' };
    if (operation.kind === 'commit') {
      await graphql(
        `
          mutation DepositCommit($id: ID!) {
            orderEditCommit(
              id: $id
              notifyCustomer: false
              staffNote: "Akeed deposit"
            ) {
              order {
                id
              }
              userErrors {
                message
              }
            }
          }
        `,
        { id: operation.attempt.sessionId },
      );
      const after = await readOrder(graphql, id);
      const updated = after && snapshot(after, marker);
      return updated?.hasDepositDiscount &&
        updated.unpaid &&
        updated.totalMinor === balance.codToCollectMinor &&
        updated.outstandingMinor === balance.codToCollectMinor
        ? { outcome: 'applied' }
        : { outcome: 'rejected' };
    }
    const attempt = await stage(
      graphql,
      id,
      marker,
      balance.currency,
      balance.orderTotalMinor,
      balance.codToCollectMinor,
    );
    return attempt
      ? {
          outcome: 'staged',
          attempt: {
            sessionId: attempt,
            discountMarker: marker,
            orderRevision: current.revision,
          },
        }
      : { outcome: 'rejected' };
  } catch (error) {
    return {
      outcome:
        error instanceof ShopifyGraphqlError && error.kind === 'user'
          ? 'rejected'
          : 'unavailable',
    };
  }
}

function samePublishedBalance(
  value: string | undefined,
  balance: Omit<
    import('../../../../shared/deposits/deposit-handoff').DepositBalance,
    'orderRevision'
  >,
) {
  if (!value) return false;
  try {
    const written = JSON.parse(value) as Partial<typeof balance>;
    return (
      written.orderTotalMinor === balance.orderTotalMinor &&
      written.depositReceivedMinor === balance.depositReceivedMinor &&
      written.codToCollectMinor === balance.codToCollectMinor &&
      written.currency === balance.currency
    );
  } catch {
    return false;
  }
}

async function tags(
  graphql: Graphql,
  mutation: 'tagsAdd' | 'tagsRemove',
  id: string,
  values: string[],
) {
  await graphql(
    `mutation DepositTags($id: ID!, $tags: [String!]!) {
    ${mutation}(id:$id,tags:$tags) { node { id } userErrors { message } }
  }`,
    { id, tags: values },
  );
}

async function beforeDepositAdjustment(
  graphql: Graphql,
  id: string,
  current: DepositOrderSnapshot,
  marker: string,
) {
  const { orderEditBegin } = await graphql<{
    orderEditBegin: { calculatedOrder: Calculated };
  }>(
    `
    mutation DepositBaselineBegin($id: ID!) { orderEditBegin(id:$id) {
      calculatedOrder { id ${CALCULATED_TOTALS} lineItems(first:100) {
        nodes { calculatedDiscountAllocations { discountApplication { id description } } }
        pageInfo { hasNextPage }
      } } userErrors { message }
    } }`,
    { id },
  );
  let result = orderEditBegin.calculatedOrder;
  if (
    !result?.lineItems ||
    result.lineItems.pageInfo.hasNextPage ||
    minor(result.totalPriceSet, current.currency) !== current.totalMinor ||
    minor(result.totalOutstandingSet, current.currency) !==
      current.outstandingMinor
  )
    return null;
  const applications = new Set(
    result.lineItems.nodes.flatMap((line) =>
      (line.calculatedDiscountAllocations ?? [])
        .filter(
          ({ discountApplication }) =>
            discountApplication.description === marker,
        )
        .map(({ discountApplication }) => discountApplication.id),
    ),
  );
  if (!applications.size) return null;
  // Reprice an uncommitted Shopify session with only Akeed's discount removed.
  for (const discount of applications) {
    const { orderEditRemoveLineItemDiscount } = await graphql<{
      orderEditRemoveLineItemDiscount: { calculatedOrder: Calculated };
    }>(
      `mutation DepositBaselineRemove($id:ID!, $discount:ID!) {
      orderEditRemoveLineItemDiscount(id:$id, discountApplicationId:$discount) {
        calculatedOrder { id ${CALCULATED_TOTALS} } userErrors { message }
      }
    }`,
      { id: result.id, discount },
    );
    result = orderEditRemoveLineItemDiscount.calculatedOrder;
  }
  const total = minor(result.totalPriceSet, current.currency);
  return total !== null &&
    total >= current.totalMinor &&
    minor(result.totalOutstandingSet, current.currency) === total
    ? total
    : null;
}

async function stage(
  graphql: Graphql,
  orderId: string,
  marker: string,
  currency: string,
  total: number,
  target: number,
) {
  let requestedDiscount = total - target;
  // The staged totals come from Shopify's own tax and discount engine.
  // If taxes change the net effect, try a new uncommitted session.
  for (let iteration = 0; iteration < 4; iteration++) {
    const { orderEditBegin } = await graphql<{
      orderEditBegin: { calculatedOrder: Calculated };
    }>(
      `
      mutation DepositBegin($id: ID!) { orderEditBegin(id:$id) {
        calculatedOrder { id ${CALCULATED_TOTALS} lineItems(first:100) {
          nodes { id editableQuantity editableSubtotalSet { ${MONEY} } } pageInfo { hasNextPage }
        } } userErrors { message }
      } }`,
      { id: orderId },
    );
    let result = orderEditBegin.calculatedOrder;
    if (
      !result?.lineItems ||
      result.lineItems.pageInfo.hasNextPage ||
      minor(result.totalPriceSet, currency) !== total ||
      minor(result.totalOutstandingSet, currency) !== total
    )
      return null;
    let remaining = requestedDiscount;
    for (const line of result.lineItems.nodes) {
      const capacity = minor(line.editableSubtotalSet, currency);
      if (line.editableQuantity < 1 || !capacity || remaining <= 0) continue;
      const amount = Math.min(remaining, capacity);
      const { orderEditAddLineItemDiscount } = await graphql<{
        orderEditAddLineItemDiscount: { calculatedOrder: Calculated };
      }>(
        `
        mutation DepositStage($id: ID!, $line: ID!, $discount: OrderEditAppliedDiscountInput!) {
          orderEditAddLineItemDiscount(id:$id,lineItemId:$line,discount:$discount) {
            calculatedOrder { id ${CALCULATED_TOTALS} } userErrors { message }
          }
        }`,
        {
          id: result.id,
          line: line.id,
          discount: {
            description: marker,
            fixedValue: {
              currencyCode: currency,
              amount: fromMinorUnits(amount, currency),
            },
          },
        },
      );
      result = orderEditAddLineItemDiscount.calculatedOrder;
      remaining -= amount;
    }
    const staged = minor(result.totalPriceSet, currency);
    if (
      staged === target &&
      minor(result.totalOutstandingSet, currency) === target
    )
      return result.id;
    if (staged === null || staged >= total || remaining > 0) return null;
    const adjusted = Math.round(
      (requestedDiscount * (total - target)) / (total - staged),
    );
    if (adjusted <= 0 || adjusted > total || adjusted === requestedDiscount)
      return null;
    requestedDiscount = adjusted;
  }
  return null;
}
