import {
  MERCHANT_REPLY_MAX_LENGTH,
  merchantReplyStatus,
  merchantReplyWindow,
  normalizeMerchantReply,
  outgoingMerchantReply,
} from './merchant-reply.policy';

describe('merchant reply policy', () => {
  it('trims a reply and refuses an empty or too long one', () => {
    expect(normalizeMerchantReply('  Hello\r\nthere  ')).toBe('Hello\nthere');
    expect(normalizeMerchantReply('   ')).toBeNull();
    expect(normalizeMerchantReply(42)).toBeNull();
    expect(
      normalizeMerchantReply('a'.repeat(MERCHANT_REPLY_MAX_LENGTH)),
    ).toHaveLength(MERCHANT_REPLY_MAX_LENGTH);
    expect(
      normalizeMerchantReply('a'.repeat(MERCHANT_REPLY_MAX_LENGTH + 1)),
    ).toBeNull();
    // Counted in characters, so an Arabic or emoji reply gets the full limit.
    expect(
      normalizeMerchantReply('😀'.repeat(MERCHANT_REPLY_MAX_LENGTH)),
    ).not.toBeNull();
  });

  it('keeps the window open for 24 hours after the customer last wrote', () => {
    const received = '2026-12-17T10:00:00.000Z';
    expect(
      merchantReplyWindow(received, Date.parse('2026-12-18T09:59:59.000Z')),
    ).toEqual({ open: true, closesAt: '2026-12-18T10:00:00.000Z' });
    expect(
      merchantReplyWindow(received, Date.parse('2026-12-18T10:00:00.000Z')),
    ).toEqual({ open: false, closesAt: '2026-12-18T10:00:00.000Z' });
    expect(merchantReplyWindow(null, Date.now())).toEqual({
      open: false,
      closesAt: null,
    });
  });

  it("names the store on Akeed's shared number only", () => {
    expect(outgoingMerchantReply('Hi', 'akeed_system', ' Elegance ')).toBe(
      'Elegance: Hi',
    );
    expect(outgoingMerchantReply('Hi', 'akeed_system', '')).toBe('Hi');
    expect(outgoingMerchantReply('Hi', 'merchant_own', 'Elegance')).toBe('Hi');
  });

  it('reads the status from the dispatch', () => {
    const base = {
      state: 'accepted',
      deliveredAt: null,
      readAt: null,
      failedAt: null,
    };
    expect(merchantReplyStatus(base)).toBe('sent');
    expect(merchantReplyStatus({ ...base, deliveredAt: 'x' })).toBe(
      'delivered',
    );
    expect(
      merchantReplyStatus({ ...base, deliveredAt: 'x', readAt: 'y' }),
    ).toBe('read');
    expect(merchantReplyStatus({ ...base, failedAt: 'z' })).toBe('failed');
    expect(merchantReplyStatus({ ...base, state: 'rejected' })).toBe('failed');
    expect(merchantReplyStatus({ ...base, state: 'outcome_unknown' })).toBe(
      'unknown',
    );
    expect(merchantReplyStatus({ ...base, state: 'sending' })).toBe('sending');
    expect(merchantReplyStatus({ ...base, state: null })).toBe('sending');
  });
});
