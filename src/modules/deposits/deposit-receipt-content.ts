import sharp from 'sharp';
import { DEPOSIT_RECEIPT_MAX_BYTES } from '../../shared/deposits/deposit-handoff';
import { DepositMediaError } from '../../shared/ports/messaging.port';

export async function prepareDepositReceipt(bytes: Buffer) {
  if (bytes.length > DEPOSIT_RECEIPT_MAX_BYTES)
    throw new DepositMediaError('receipt_too_large', false);
  if (
    /^%PDF-[12]\.[0-9](?:\r|\n)/.test(bytes.subarray(0, 16).toString('latin1'))
  ) {
    const footer = bytes.subarray(-1024).toString('latin1');
    const reference = /startxref\s+([0-9]+)\s+%%EOF\s*$/.exec(footer);
    const offset = Number(reference?.[1]);
    if (
      Number.isSafeInteger(offset) &&
      offset >= 8 &&
      offset < bytes.length &&
      /^(xref\b|\d+\s+\d+\s+obj\b)/.test(
        bytes.subarray(offset, offset + 48).toString('latin1'),
      )
    )
      return { bytes, type: 'application/pdf' };
    throw new DepositMediaError('receipt_invalid_type', false);
  }

  try {
    const image = sharp(bytes, {
      limitInputPixels: 20_000_000,
      failOn: 'warning',
    });
    const { format, pages } = await image.metadata();
    if (
      (format !== 'jpeg' && format !== 'png' && format !== 'webp') ||
      (pages ?? 1) > 1
    )
      throw new DepositMediaError('receipt_invalid_type', false);
    const clean = await image.rotate().toFormat(format).toBuffer();
    if (clean.length > DEPOSIT_RECEIPT_MAX_BYTES)
      throw new DepositMediaError('receipt_too_large', false);
    return { bytes: clean, type: 'image/' + format };
  } catch (error) {
    if (error instanceof DepositMediaError) throw error;
    throw new DepositMediaError('receipt_invalid_type', false);
  }
}
