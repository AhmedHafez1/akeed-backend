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
  options: { id: string; title: string; available: boolean }[];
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

export interface OrderEditTarget {
  quantities: Record<string, number>;
  total: OrderEditMoney;
}

export interface PreparedCustomerOrderEdit {
  sessionId: string;
  target: OrderEditTarget;
}

export class OrderEditStaleError extends Error {}
export class OrderEditVariantUnavailableError extends Error {}

export interface CustomerOrderEditorPort {
  available(): boolean;
  load(source: OrderEditSource): Promise<EditableOrder | null>;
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
