import {
  isSwappableOptionName,
  swapExclusion,
  variantSellable,
  type SwapVariant,
} from './shopify-order-edit-variants.policy';

const variant = (overrides: Partial<SwapVariant> = {}): SwapVariant => ({
  id: 'gid://shopify/ProductVariant/1',
  title: 'M / Red',
  price: '100.00',
  inventoryQuantity: 5,
  inventoryPolicy: 'DENY',
  availableForSale: true,
  selectedOptions: [
    { name: 'Size', value: 'M' },
    { name: 'Color', value: 'Red' },
  ],
  ...overrides,
});

describe('order edit variant policy', () => {
  it.each([
    'Size',
    'size',
    ' SIZES ',
    'Size (EU)',
    'Shoe Size',
    'Kids Size',
    'Age',
    'Age Group',
    'Years',
    'Color',
    'Colour',
    'Colors',
    'Shade',
    'المقاس',
    'مقاس',
    'المقاسات',
    'العمر',
    'اللون',
    'الألوان',
    'الـمقاس',
    'سائز',
    'رنگ',
    'Talla',
    'Tamaño',
    'Edad',
    'Taille',
    'Pointure',
    'Âge',
    'Couleur',
    'Beden',
    'Numara',
    'Yaş',
    'Renk',
  ])('treats %s as swappable', (name) =>
    expect(isSwappableOptionName(name)).toBe(true),
  );

  it.each([
    'Title',
    'Style',
    'Material',
    'Fabric',
    'Pack Size',
    'Bundle',
    'Flavor',
    '',
    '(EU)',
  ])('keeps %s fixed', (name) =>
    expect(isSwappableOptionName(name)).toBe(false),
  );

  it('accepts a same-price size and color change', () =>
    expect(
      swapExclusion(
        variant(),
        variant({
          selectedOptions: [
            { name: 'Size', value: 'L' },
            { name: 'Color', value: 'Blue' },
          ],
          price: '100',
        }),
      ),
    ).toBeNull());

  it('names why a candidate is excluded', () => {
    expect(
      swapExclusion(
        variant(),
        variant({ selectedOptions: [{ name: 'Size', value: 'L' }] }),
      ),
    ).toBe('option_mismatch');
    expect(
      swapExclusion(
        variant({
          selectedOptions: [
            { name: 'Size', value: 'M' },
            { name: 'Material', value: 'Cotton' },
          ],
        }),
        variant({
          selectedOptions: [
            { name: 'Size', value: 'M' },
            { name: 'Material', value: 'Wool' },
          ],
        }),
      ),
    ).toBe('non_swappable_option_changed');
    expect(swapExclusion(variant(), variant({ price: '120.00' }))).toBe(
      'price_differs',
    );
    expect(swapExclusion(variant({ price: null }), variant())).toBe(
      'price_differs',
    );
  });

  it('follows Shopify inventory policy', () => {
    expect(variantSellable(variant({ inventoryQuantity: 2 }), 2)).toBe(true);
    expect(variantSellable(variant({ inventoryQuantity: 1 }), 2)).toBe(false);
    expect(
      variantSellable(
        variant({ inventoryQuantity: 0, availableForSale: false }),
        1,
      ),
    ).toBe(false);
    expect(variantSellable(variant({ inventoryQuantity: 0 }), 3)).toBe(true);
    expect(
      variantSellable(
        variant({
          inventoryQuantity: -4,
          inventoryPolicy: 'CONTINUE',
          availableForSale: true,
        }),
        3,
      ),
    ).toBe(true);
    expect(
      variantSellable(
        variant({ inventoryQuantity: null, availableForSale: null }),
        1,
      ),
    ).toBe(false);
  });
});
