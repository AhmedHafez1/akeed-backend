import sharp from 'sharp';
import { DEPOSIT_RECEIPT_MAX_BYTES } from '../../shared/deposits/deposit-handoff';
import { prepareDepositReceipt } from './deposit-receipt-content';

describe('receipt content', () => {
  it.each(['jpeg', 'png', 'webp'] as const)(
    're-encodes %s and strips metadata',
    async (format) => {
      const original = await sharp({
        create: { width: 2, height: 2, channels: 3, background: 'white' },
      })
        .withMetadata({ orientation: 2 })
        .toFormat(format)
        .toBuffer();
      const receipt = await prepareDepositReceipt(original);
      const metadata = await sharp(receipt.bytes).metadata();
      expect(receipt.type).toBe('image/' + format);
      expect(metadata.exif).toBeUndefined();
      expect(metadata.orientation).toBeUndefined();
    },
  );

  it('refuses oversized content and non-receipt formats', async () => {
    await expect(
      prepareDepositReceipt(Buffer.alloc(DEPOSIT_RECEIPT_MAX_BYTES + 1)),
    ).rejects.toMatchObject({ code: 'receipt_too_large' });
    await expect(
      prepareDepositReceipt(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
        ),
      ),
    ).rejects.toMatchObject({ code: 'receipt_invalid_type' });
    await expect(
      prepareDepositReceipt(Buffer.from('%PDF-1.7\ntruncated')),
    ).rejects.toMatchObject({ code: 'receipt_invalid_type' });
  });
});
