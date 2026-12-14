/**
 * Which Shopify variants a customer may swap to in the automatic order editor.
 * Only size-like and color-like options may change; every other option, the
 * option set and the unit price must stay the same, so a swap cannot change
 * the product, its configuration or the cash-on-delivery total.
 */

export type SwapVariant = {
  id: string;
  title: string;
  price: string | null;
  inventoryQuantity: number | null;
  inventoryPolicy: string | null;
  availableForSale: boolean | null;
  selectedOptions: { name: string; value: string }[];
};

export type SwapExclusion =
  | 'option_mismatch'
  | 'non_swappable_option_changed'
  | 'price_differs';

const QUALIFIERS = new Set([
  'eu',
  'us',
  'uk',
  'fr',
  'it',
  'intl',
  'international',
  'cm',
  'mm',
  'inch',
  'inches',
  'shoe',
  'shoes',
  'ring',
  'kids',
  'kid',
  'child',
  'children',
  'baby',
  'adult',
  'women',
  'womens',
  'men',
  'mens',
  'clothing',
  'group',
  'range',
]);

function normalized(name: string): string {
  return (
    name
      .normalize('NFD')
      // Diacritics, Arabic harakat and hamza marks, then the tatweel.
      .replace(/\p{M}/gu, '')
      .replace(/ـ/g, '')
      .toLowerCase()
      // "Size (EU)", "Size [cm]" and similar qualifiers.
      .replace(/[([{].*?[)\]}]/g, ' ')
      .match(/\p{L}+/gu)
      ?.filter((word) => !QUALIFIERS.has(word))
      .join(' ') ?? ''
  );
}

const SWAPPABLE = new Set(
  [
    // English
    'size',
    'sizes',
    'age',
    'ages',
    'years',
    'color',
    'colors',
    'colour',
    'colours',
    'shade',
    'shades',
    // Arabic
    'مقاس',
    'المقاس',
    'مقاسات',
    'المقاسات',
    'حجم',
    'الحجم',
    'عمر',
    'العمر',
    'سن',
    'السن',
    'لون',
    'اللون',
    'ألوان',
    'الألوان',
    // Urdu
    'سائز',
    'رنگ',
    // Spanish
    'talla',
    'tallas',
    'tamaño',
    'edad',
    'colores',
    // French
    'taille',
    'tailles',
    'pointure',
    'âge',
    'couleur',
    'couleurs',
    // Turkish
    'beden',
    'bedenler',
    'numara',
    'yaş',
    'renk',
    'renkler',
  ].map(normalized),
);

/** True for option names a customer may change, in Akeed's six languages. */
export function isSwappableOptionName(name: string): boolean {
  const value = normalized(name);
  return value !== '' && SWAPPABLE.has(value);
}

function canonicalPrice(value: string | null): string | null {
  return value !== null && /^\d+(\.\d+)?$/.test(value)
    ? value
        .replace(/^0+(?=\d)/, '')
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '')
    : null;
}

/** Why a candidate is not a valid swap, or null when it is one. */
/** The variant's size, age and color options, in Shopify order. */
export function swappableAttributes(
  variant: Pick<SwapVariant, 'selectedOptions'>,
): { name: string; value: string }[] {
  return variant.selectedOptions
    .filter(({ name }) => isSwappableOptionName(name))
    .map(({ name, value }) => ({ name, value }));
}

export function swapExclusion(
  original: SwapVariant,
  candidate: SwapVariant,
  { priceChanges = false }: { priceChanges?: boolean } = {},
): SwapExclusion | null {
  if (original.selectedOptions.length !== candidate.selectedOptions.length)
    return 'option_mismatch';
  for (const { name, value } of original.selectedOptions) {
    const next = candidate.selectedOptions.find(
      (option) => option.name === name,
    );
    if (!next) return 'option_mismatch';
    if (next.value !== value && !isSwappableOptionName(name))
      return 'non_swappable_option_changed';
  }
  if (priceChanges) return null;
  const price = canonicalPrice(original.price);
  if (price === null || price !== canonicalPrice(candidate.price))
    return 'price_differs';
  return null;
}

/**
 * Whether Shopify would sell this quantity: stock is not tracked, the
 * variant keeps selling when out of stock, or tracked stock covers it.
 * Shopify reports an untracked variant as available for sale with no stock.
 */
export function variantSellable(variant: SwapVariant, quantity: number) {
  if (variant.inventoryPolicy === 'CONTINUE') return true;
  const stock = variant.inventoryQuantity;
  if (stock !== null && stock >= quantity) return true;
  return variant.availableForSale === true && (stock ?? 0) <= 0;
}
