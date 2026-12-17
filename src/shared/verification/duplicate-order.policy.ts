/**
 * Possible duplicate orders: an earlier order of the same store with the same
 * customer phone and the same total, created within this window, makes a new
 * order wait for the merchant before Akeed messages the customer.
 */
export const DUPLICATE_ORDER_WINDOW_HOURS = 24;

export interface DuplicateCheckInput {
  /** The merchant asked for this order to be sent (an explicit send). */
  explicitlyRequested: boolean;
  /** A synthetic test order. */
  isTestOrder: boolean;
  /** The channel already reviewed this order for duplicates with the merchant. */
  duplicateReviewed: boolean;
  customerPhone: string | null | undefined;
  totalPrice: string | null | undefined;
}

/**
 * Whether a new order is looked up against the store's recent orders. An
 * order the merchant sent or reviewed is theirs to decide, and an order with
 * no phone or no total cannot match.
 */
export function shouldCheckForDuplicate(input: DuplicateCheckInput): boolean {
  if (input.explicitlyRequested || input.isTestOrder) return false;
  if (input.duplicateReviewed) return false;
  return Boolean(input.customerPhone?.trim() && input.totalPrice?.trim());
}
