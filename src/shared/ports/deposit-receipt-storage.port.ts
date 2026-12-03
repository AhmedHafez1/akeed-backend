export const DEPOSIT_RECEIPT_STORAGE = Symbol('DEPOSIT_RECEIPT_STORAGE');

export interface DepositReceiptStorage {
  put(id: string, bytes: Buffer, contentType: string): Promise<void>;
  sign(id: string, contentType: string, expiresIn: number): Promise<string>;
  remove(id: string): Promise<void>;
}
