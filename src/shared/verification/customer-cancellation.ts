export const CUSTOMER_CANCELLATION_MODES = [
  'tag_order',
  'cancel_in_shopify',
] as const;

export type CustomerCancellationMode =
  (typeof CUSTOMER_CANCELLATION_MODES)[number];
export type CustomerCancellationStatus =
  | 'queued'
  | 'submitted'
  | 'verified'
  | 'failed'
  | 'stopped';
