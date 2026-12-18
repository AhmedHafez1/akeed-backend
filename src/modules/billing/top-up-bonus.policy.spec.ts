import {
  TOP_UP_BONUS_TIERS,
  bonusCreditsFor,
  bonusPercentFor,
  bonusShareFor,
} from './top-up-bonus.policy';

/** Stored credits at the default price: one credit is EGP 1 (100 piastres). */
const egp = (pounds: number) => pounds * 100;

describe('top-up bonus policy', () => {
  it('keeps the tiers ascending', () => {
    const minimums = TOP_UP_BONUS_TIERS.map((tier) => tier.minTotalMinor);
    expect([...minimums].sort((a, b) => a - b)).toEqual(minimums);
  });

  it.each([
    [100, 0],
    [450, 0],
    [500, 4],
    [950, 4],
    [1000, 8],
    [1950, 8],
    [2000, 10],
    [4950, 10],
    [5000, 12],
  ])('a EGP %i top-up earns %i%%', (pounds, percent) => {
    expect(bonusPercentFor(egp(pounds))).toBe(percent);
  });

  it.each([
    [100, 0],
    [450, 0],
    [500, 20],
    [550, 22],
    [1000, 80],
    [1050, 84],
    [2000, 200],
    [5000, 600],
  ])('EGP %i buys %i bonus credits', (pounds, bonus) => {
    expect(bonusCreditsFor(pounds, egp(pounds))).toBe(bonus);
  });

  it('rounds the bonus down', () => {
    // 4% of 525 is 21.
    expect(bonusCreditsFor(525, egp(525))).toBe(21);
    // 4% of 512 is 20.48.
    expect(bonusCreditsFor(512, egp(512))).toBe(20);
  });

  it('follows the money, not the credit count, when the price changes', () => {
    // At EGP 2 per credit, 250 credits cost EGP 500 and earn the first tier.
    expect(bonusCreditsFor(250, egp(500))).toBe(10);
  });

  it('never grants a bonus for an invalid quantity', () => {
    expect(bonusCreditsFor(0, egp(5000))).toBe(0);
    expect(bonusCreditsFor(-10, egp(5000))).toBe(0);
    expect(bonusCreditsFor(1.5, egp(5000))).toBe(0);
  });

  describe('refund share', () => {
    it('is the whole bonus on a full refund', () => {
      expect(bonusShareFor(80, egp(1000), egp(1000))).toBe(80);
    });

    it('is proportional and rounded down on a partial refund', () => {
      expect(bonusShareFor(80, egp(250), egp(1000))).toBe(20);
      expect(bonusShareFor(80, egp(1), egp(1000))).toBe(0);
    });

    it('is zero without a bonus or a refund', () => {
      expect(bonusShareFor(0, egp(1000), egp(1000))).toBe(0);
      expect(bonusShareFor(80, 0, egp(1000))).toBe(0);
    });
  });
});
