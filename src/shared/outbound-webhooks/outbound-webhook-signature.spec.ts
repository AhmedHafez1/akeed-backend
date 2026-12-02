import {
  buildSignatureHeader,
  computeSignature,
  generateEventId,
  generateSigningSecret,
  signingSecretLast4,
} from './outbound-webhook-signature';

describe('outbound webhook signature', () => {
  it('matches the documented algorithm on a fixed vector', () => {
    expect(
      computeSignature('whsec_test_secret', 1796223600, '{"id":"evt_1"}'),
    ).toBe('77cbfd658c86675fc8661cc95bd72ed26e83922d0c0852c4c16d75b482457a41');
  });

  it('signs with every secret, current first', () => {
    const header = buildSignatureHeader(['a', 'b'], 1, '{}');
    const [first, second] = header.split(',');
    expect(first).toBe(`v1=${computeSignature('a', 1, '{}')}`);
    expect(second).toBe(`v1=${computeSignature('b', 1, '{}')}`);
  });

  it('changes with the timestamp and with any byte of the body', () => {
    const base = computeSignature('s', 100, '{"a":1}');
    expect(computeSignature('s', 101, '{"a":1}')).not.toBe(base);
    expect(computeSignature('s', 100, '{"a":2}')).not.toBe(base);
    expect(computeSignature('s', 100, '{"a": 1}')).not.toBe(base);
  });

  it('generates prefixed, high-entropy secrets and event ids', () => {
    const secret = generateSigningSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(generateSigningSecret()).not.toBe(secret);
    expect(signingSecretLast4(secret)).toBe(secret.slice(-4));
    expect(generateEventId()).toMatch(/^evt_[0-9a-f]{32}$/);
  });
});
