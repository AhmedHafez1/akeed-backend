import { ConfigService } from '@nestjs/config';
import { MetaDepositMediaService } from './meta-deposit-media.service';

const request = {
  mediaId: '11111',
  orgId: 'synthetic-org',
  phoneNumberId: '22222',
  connectionId: null,
  signupGeneration: null,
};
const metadata = () =>
  Response.json({
    url: 'https://lookaside.fbsbx.com/media/token',
    file_size: 3,
  });

describe('Meta deposit media', () => {
  const config = new ConfigService({
    WA_PHONE_NUMBER_ID: request.phoneNumberId,
    WA_ACCESS_TOKEN: 'synthetic-token',
  });
  const media = new MetaDepositMediaService(config, {} as never);
  afterEach(() => jest.restoreAllMocks());

  it('refreshes an expired download URL and keeps the lookup bound to the receiving number', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(metadata())
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(metadata())
      .mockResolvedValueOnce(new Response('abc'));
    await expect(media.download(request)).rejects.toMatchObject({
      code: 'media_unavailable',
      retryable: true,
    });
    await expect(media.download(request)).resolves.toEqual(Buffer.from('abc'));
    expect(fetch).toHaveBeenCalledTimes(4);
    const lookup = fetch.mock.calls[2][0] as URL;
    expect(lookup.searchParams.get('phone_number_id')).toBe(
      request.phoneNumberId,
    );
  });

  it('refuses an unrelated receiving number and a non-Meta download origin', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ url: 'https://example.invalid/media' }),
      );
    await expect(
      media.download({ ...request, phoneNumberId: 'wrong' }),
    ).rejects.toMatchObject({
      code: 'media_unavailable',
      retryable: false,
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(media.download(request)).rejects.toMatchObject({
      code: 'media_url_invalid',
      retryable: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
