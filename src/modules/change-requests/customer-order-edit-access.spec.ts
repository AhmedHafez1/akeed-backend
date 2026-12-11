import { randomUUID } from 'node:crypto';
import {
  readOrderEditLink,
  signOrderEditLink,
} from './customer-order-edit-access';
import { customerOrderEditMode } from '../../shared/ports/customer-order-editor.port';

describe('customer order edit link', () => {
  it('authenticates the link id and rejects a cross-order token', () => {
    const orderLink = randomUUID();
    const otherLink = randomUUID();
    const key = 'synthetic-link-key';
    const token = signOrderEditLink(orderLink, key);
    expect(readOrderEditLink(token, key)).toBe(orderLink);
    expect(
      readOrderEditLink(token.replace(orderLink, otherLink), key),
    ).toBeNull();
    expect(readOrderEditLink(token, 'rotated-key')).toBeNull();
    expect(readOrderEditLink(token + 'x', key)).toBeNull();
  });

  it('preserves existing stores when the new setting has its default value', () => {
    expect(customerOrderEditMode({ changeRequestsEnabled: true })).toBe(
      'manual',
    );
    expect(customerOrderEditMode({ changeRequestsEnabled: false })).toBe('off');
    expect(
      customerOrderEditMode({
        changeRequestsEnabled: true,
        automaticOrderEditsEnabled: true,
      }),
    ).toBe('automatic');
  });
});
