export interface PublicStatsDto {
  /** Distinct real orders a customer confirmed on WhatsApp. */
  confirmed_orders_total: number;
  /** All non-test orders, regardless of outcome. Null if the count failed. */
  processed_orders_total: number | null;
  /** Active integrations, including standalone order sources. */
  active_stores_total: number | null;
  as_of: string;
}
