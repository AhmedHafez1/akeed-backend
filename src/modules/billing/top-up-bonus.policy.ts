/**
 * Bonus credits for larger prepaid top-ups.
 *
 * Tiers are keyed on the amount paid, not on credits, so a change to the
 * credit price never silently moves a merchant into another tier. The bonus
 * is rounded down and snapshotted on the purchase when the checkout starts;
 * a later change to this table never alters a checkout already created.
 *
 * Margin check behind the percentages: at the top tier a store sending only
 * to Saudi Arabia (Meta utility $0.0107) still keeps about a third of the
 * net price after Paymob's fee.
 */
export interface TopUpBonusTier {
  /** Smallest payment, in minor units (piastres), that earns this tier. */
  minTotalMinor: number;
  /** Whole percent of the purchased credits added as bonus. */
  percent: number;
}

/** Ascending by `minTotalMinor`. */
export const TOP_UP_BONUS_TIERS: readonly TopUpBonusTier[] = [
  { minTotalMinor: 50_000, percent: 4 },
  { minTotalMinor: 100_000, percent: 8 },
  { minTotalMinor: 200_000, percent: 10 },
  { minTotalMinor: 500_000, percent: 12 },
];

/** The percent a payment of `totalMinor` earns; 0 below the first tier. */
export function bonusPercentFor(
  totalMinor: number,
  tiers: readonly TopUpBonusTier[] = TOP_UP_BONUS_TIERS,
): number {
  let percent = 0;
  for (const tier of tiers) {
    if (totalMinor >= tier.minTotalMinor) percent = tier.percent;
  }
  return percent;
}

/** Bonus stored credits for a purchase of `quantity` stored credits. */
export function bonusCreditsFor(
  quantity: number,
  totalMinor: number,
  tiers: readonly TopUpBonusTier[] = TOP_UP_BONUS_TIERS,
): number {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return 0;
  return Math.floor((quantity * bonusPercentFor(totalMinor, tiers)) / 100);
}

/**
 * Bonus credits a refund takes back, in proportion to the money returned.
 *
 * A full refund takes the whole bonus. A partial one takes the bonus share of
 * the refunded money, rounded down so a partial refund never removes more
 * than the money returned would justify; the final full refund takes the
 * remainder.
 */
export function bonusShareFor(
  bonusQuantity: number,
  refundedMinor: number,
  totalMinor: number,
): number {
  if (bonusQuantity <= 0 || totalMinor <= 0 || refundedMinor <= 0) return 0;
  if (refundedMinor >= totalMinor) return bonusQuantity;
  return Math.floor((bonusQuantity * refundedMinor) / totalMinor);
}
