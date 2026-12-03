export type VerificationStatus =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'confirmed'
  | 'canceled'
  | 'expired'
  | 'failed'
  | 'no_reply'
  | 'no_whatsapp'
  | 'blocked'
  /**
   * The customer confirmed an order that asks for a deposit. Only the deposit
   * flow moves it on, to `confirmed` once the merchant accepts or waives the
   * deposit, or to `canceled`.
   */
  | 'awaiting_deposit';
