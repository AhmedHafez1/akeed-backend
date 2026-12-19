export interface CustomerHistory {
  confirmed: number;
  refused: number;
  no_reply: number;
  other_stores: number;
}

export const CROSS_STORE_HISTORY_MIN_ORDERS = 2;

/** Fewer contributing stores than this and the store count stays hidden. */
export const CROSS_STORE_HISTORY_MIN_STORES = 2;

/**
 * A single eligible outcome at other stores must stay private. Two or more
 * count, but the number of stores shows only when at least two contributed,
 * so a lone other store is never pointed at.
 */
export function addOtherStores(
  own: Omit<CustomerHistory, 'other_stores'>,
  other: CustomerHistory,
): CustomerHistory {
  if (
    other.confirmed + other.refused + other.no_reply <
    CROSS_STORE_HISTORY_MIN_ORDERS
  )
    return { ...own, other_stores: 0 };
  return {
    confirmed: own.confirmed + other.confirmed,
    refused: own.refused + other.refused,
    no_reply: own.no_reply + other.no_reply,
    other_stores:
      other.other_stores >= CROSS_STORE_HISTORY_MIN_STORES
        ? other.other_stores
        : 0,
  };
}

export type RiskLevel = 'reliable' | 'risky';

// Same boundary as resolveCustomerRecord in the dashboard (trusted = reliable).
export function customerRiskLevel(history: CustomerHistory): RiskLevel | null {
  const bad = history.refused + history.no_reply;
  const total = history.confirmed + bad;
  if (!Number.isFinite(total) || total < 2) return null;
  return bad * 3 >= total ? 'risky' : 'reliable';
}
