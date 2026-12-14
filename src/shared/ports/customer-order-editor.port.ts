import type { CommerceOutcomeConnection } from '../commerce/commerce-outcome';

export const CUSTOMER_ORDER_EDIT_MODES = [
  'off',
  'manual',
  'automatic',
] as const;
export type CustomerOrderEditMode = (typeof CUSTOMER_ORDER_EDIT_MODES)[number];

export function customerOrderEditMode(integration: {
  changeRequestsEnabled?: boolean | null;
  automaticOrderEditsEnabled?: boolean | null;
}): CustomerOrderEditMode {
  if (!integration.changeRequestsEnabled) return 'off';
  return integration.automaticOrderEditsEnabled ? 'automatic' : 'manual';
}

export const CUSTOMER_ORDER_EDITOR = Symbol('CUSTOMER_ORDER_EDITOR');

export interface OrderEditSource {
  connection: CommerceOutcomeConnection;
  externalOrderId: string;
}

export interface OrderEditMoney {
  amount: string;
  currencyCode: string;
}

export interface OrderEditLine {
  id: string;
  productId: string | null;
  variantId: string | null;
  title: string;
  variantTitle: string;
  quantity: number;
  removable?: boolean;
  /**
   * The current variant's size, age and color, each with every value the
   * offered variants have, in the store's own order.
   */
  attributes: (OrderEditAttribute & { values: string[] })[];
  options: {
    id: string;
    title: string;
    available: boolean;
    attributes: OrderEditAttribute[];
  }[];
}

export interface OrderEditAttribute {
  name: string;
  value: string;
}

export interface EditableOrder {
  revision: string;
  number: string;
  lines: OrderEditLine[];
  total: OrderEditMoney;
}

export interface CustomerOrderEditChanges {
  revision: string;
  variants: { lineId: string; variantId: string }[];
}

export interface ProductOrderEditDraft extends CustomerOrderEditChanges {
  removals: string[];
  additions: { variantId: string; quantity: number }[];
}

export interface OrderEditCatalogPage {
  items: { variantId: string; title: string; variantTitle: string }[];
  nextCursor: string | null;
}

export interface OrderEditTarget {
  quantities: Record<string, number>;
  total: OrderEditMoney;
  shipping?: { title: string; price: OrderEditMoney }[];
}

export interface PreparedCustomerOrderEdit {
  sessionId: string;
  target: OrderEditTarget;
}

export interface PreparedProductOrderEdit extends PreparedCustomerOrderEdit {
  originalTotal: OrderEditMoney;
}

export class OrderEditStaleError extends Error {}
export class OrderEditVariantUnavailableError extends Error {}
export class OrderEditShippingUnverifiedError extends Error {}

export interface CustomerOrderEditorPort {
  available(): boolean;
  productEditsAvailable(source: OrderEditSource): Promise<boolean>;
  catalog(
    source: OrderEditSource,
    search: string,
    after?: string,
  ): Promise<OrderEditCatalogPage>;
  prepareProductEdit(
    source: OrderEditSource,
    draft: ProductOrderEditDraft,
  ): Promise<PreparedProductOrderEdit | null>;
  /** priceChanges offers same-product swaps at a different price. */
  load(
    source: OrderEditSource,
    options?: { priceChanges?: boolean },
  ): Promise<EditableOrder | null>;
  prepare(
    source: OrderEditSource,
    changes: CustomerOrderEditChanges,
  ): Promise<PreparedCustomerOrderEdit | null>;
  commit(
    source: OrderEditSource,
    sessionId: string,
  ): Promise<'accepted' | 'rejected'>;
  verify(source: OrderEditSource, target: OrderEditTarget): Promise<boolean>;
}
