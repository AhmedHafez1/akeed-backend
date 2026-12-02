import {
  assertRestrictedUrl,
  createRestrictedHttp,
  RestrictedHttpError,
  type PinnedTarget,
  type RestrictedLookup,
} from './restricted-http';

const PUBLIC_V4 = '93.184.216.34';

const dns =
  (table: Record<string, string[]>): RestrictedLookup =>
  (hostname) => {
    const addresses = table[hostname];
    if (!addresses) return Promise.reject(new Error('ENOTFOUND'));
    return Promise.resolve(
      addresses.map((address) => ({
        address,
        family: address.includes(':') ? 6 : 4,
      })),
    );
  };

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RestrictedHttpError) return error.code;
    throw error;
  }
  return 'resolved';
}

describe('assertRestrictedUrl (webhook endpoint check)', () => {
  const lookup = dns({
    'hooks.example.com': [PUBLIC_V4],
    'internal.example.com': ['10.0.0.5'],
    'mixed.example.com': [PUBLIC_V4, '127.0.0.1'],
    'rebind.example.com': ['169.254.169.254'],
    'v6.example.com': ['::ffff:127.0.0.1'],
  });

  it('accepts an HTTPS URL on the default port resolving to public addresses', async () => {
    await expect(
      assertRestrictedUrl('https://hooks.example.com/akeed?x=1', lookup),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['http://hooks.example.com/', 'https_required'],
    ['https://hooks.example.com:8443/', 'invalid_url'],
    ['https://user:pass@hooks.example.com/', 'invalid_url'],
    ['ftp://hooks.example.com/', 'invalid_url'],
    ['not a url', 'invalid_url'],
    ['https://localhost/', 'address_not_public'],
    ['https://127.0.0.1/', 'address_not_public'],
    ['https://[::1]/', 'address_not_public'],
    ['https://169.254.169.254/latest/meta-data', 'address_not_public'],
    ['https://192.168.1.10/', 'address_not_public'],
    ['https://internal.example.com/', 'address_not_public'],
    ['https://mixed.example.com/', 'address_not_public'],
    ['https://rebind.example.com/', 'address_not_public'],
    ['https://v6.example.com/', 'address_not_public'],
    ['https://unknown.example.com/', 'address_not_public'],
  ])('refuses %s (%s)', async (url, code) => {
    expect(await codeOf(assertRestrictedUrl(url, lookup))).toBe(code);
  });
});

describe('restricted http akeedHeaders', () => {
  function harness() {
    const targets: PinnedTarget[] = [];
    const http = createRestrictedHttp({
      lookup: dns({ 'hooks.example.com': [PUBLIC_V4] }),
      transport: (target) => {
        targets.push(target);
        return Promise.resolve({
          status: 204,
          headers: {},
          body: Buffer.alloc(0),
        });
      },
    });
    return { http, targets };
  }

  it('adds X-Akeed-* headers after the fixed ones', async () => {
    const { http, targets } = harness();
    await http({
      url: 'https://hooks.example.com/in',
      method: 'POST',
      contentType: 'application/json',
      body: '{}',
      akeedHeaders: {
        'X-Akeed-Event-Id': 'evt_1',
        'X-Akeed-Signature': 'v1=ab',
      },
    });
    expect(targets[0].headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Akeed-Event-Id': 'evt_1',
      'X-Akeed-Signature': 'v1=ab',
    });
    expect(targets[0].address).toBe(PUBLIC_V4);
  });

  it.each([
    [{ Authorization: 'Bearer x' }],
    [{ 'Content-Type': 'text/plain' }],
    [{ 'X-Akeed-Event-Id': 'evt\r\nX-Evil: 1' }],
  ])('refuses a header outside the rule %#', async (headers) => {
    const { http, targets } = harness();
    expect(
      await codeOf(
        http({
          url: 'https://hooks.example.com/in',
          method: 'POST',
          body: '{}',
          akeedHeaders: headers as Record<string, string>,
        }),
      ),
    ).toBe('invalid_url');
    expect(targets).toHaveLength(0);
  });
});
