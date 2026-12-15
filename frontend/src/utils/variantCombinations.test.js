import { describe, it, expect } from 'vitest';
import {
  cartesian, comboKey, combinationCount, generateCombinations,
  suggestSku, validateVariantGroups, isDuplicateValue, MAX_VARIANT_COMBINATIONS,
  COLOUR_NAME_RE, SIZE_NAME_RE, findAttrValue, attrsOfProduct,
  findMatchingVariant, availableValuesForGroup, attributeGroupsOfFamily,
  baseSkuOf, familyOf,
} from './variantCombinations.js';

describe('cartesian', () => {
  it('computes the cartesian product of n arrays', () => {
    expect(cartesian([[1, 2], [3, 4]])).toEqual([[1, 3], [1, 4], [2, 3], [2, 4]]);
  });
  it('returns a single empty combination for zero arrays', () => {
    expect(cartesian([])).toEqual([[]]);
  });
});

describe('comboKey', () => {
  it('is order-independent', () => {
    expect(comboKey({ Size: 'A4', Pages: '172' })).toBe(comboKey({ Pages: '172', Size: 'A4' }));
  });
  it('is case/whitespace-insensitive', () => {
    expect(comboKey({ Colour: ' Red ' })).toBe(comboKey({ colour: 'red' }));
  });
  it('ignores blank values', () => {
    expect(comboKey({ Size: 'M', Material: '' })).toBe(comboKey({ Size: 'M' }));
  });
  it('differs for different attribute values', () => {
    expect(comboKey({ Size: 'M' })).not.toBe(comboKey({ Size: 'L' }));
  });
});

describe('generateCombinations — business-type scenarios', () => {
  it('Stationery: Size x Pages = 9 combinations', () => {
    const groups = [
      { name: 'Size', values: ['A4', 'A5', 'Long'] },
      { name: 'Pages', values: ['172', '240', '300'] },
    ];
    const { combinations, total, exceeded } = generateCombinations(groups);
    expect(exceeded).toBe(false);
    expect(total).toBe(9);
    expect(combinations).toHaveLength(9);
    expect(combinations.map(c => c.attrs)).toContainEqual({ Size: 'A4', Pages: '172' });
    expect(combinations.map(c => c.attrs)).toContainEqual({ Size: 'Long', Pages: '300' });
    // every combination has a unique key
    expect(new Set(combinations.map(c => c.key)).size).toBe(9);
  });

  it('Clothing: Colour x Size', () => {
    const groups = [
      { name: 'Colour', values: ['Red', 'Blue'] },
      { name: 'Size', values: ['S', 'M', 'L'] },
    ];
    const { total } = generateCombinations(groups);
    expect(total).toBe(6);
  });

  it('Grocery: Weight x Pack', () => {
    const groups = [
      { name: 'Weight', values: ['500g', '1kg'] },
      { name: 'Pack', values: ['Single', 'Pack of 3', 'Pack of 6'] },
    ];
    const { total } = generateCombinations(groups);
    expect(total).toBe(6);
  });

  it('Electronics: Storage x Colour', () => {
    const groups = [
      { name: 'Storage', values: ['128GB', '256GB'] },
      { name: 'Colour', values: ['Black', 'Silver'] },
    ];
    const { total } = generateCombinations(groups);
    expect(total).toBe(4);
  });

  it('product with no variants at all -> zero combinations', () => {
    expect(generateCombinations([])).toEqual({ combinations: [], total: 0, exceeded: false });
    expect(generateCombinations([{ name: 'Size', values: [] }]).total).toBe(0);
  });

  it('product with a single variant option (no second dimension)', () => {
    const { combinations, total } = generateCombinations([{ name: 'Size', values: ['Free Size'] }]);
    expect(total).toBe(1);
    expect(combinations[0].attrs).toEqual({ Size: 'Free Size' });
  });

  it('adding multiple custom values under one group never overwrites earlier ones', () => {
    const groups = [{ name: 'Size', values: ['A4', 'A5', 'Long', 'B5'] }];
    const { combinations, total } = generateCombinations(groups);
    expect(total).toBe(4);
    expect(combinations.map(c => c.attrs.Size)).toEqual(['A4', 'A5', 'Long', 'B5']);
  });

  it('blocks and reports when the combination count exceeds the limit', () => {
    const groups = [
      { name: 'A', values: Array.from({ length: 20 }, (_, i) => `a${i}`) },
      { name: 'B', values: Array.from({ length: 10 }, (_, i) => `b${i}`) },
    ]; // 200 > 150 default limit
    const { combinations, total, exceeded, limit } = generateCombinations(groups);
    expect(exceeded).toBe(true);
    expect(total).toBe(200);
    expect(limit).toBe(MAX_VARIANT_COMBINATIONS);
    expect(combinations).toEqual([]); // never built
  });

  it('respects a custom limit override', () => {
    const groups = [{ name: 'Size', values: ['S', 'M', 'L'] }];
    expect(generateCombinations(groups, { limit: 2 }).exceeded).toBe(true);
    expect(generateCombinations(groups, { limit: 3 }).exceeded).toBe(false);
  });
});

describe('suggestSku', () => {
  it('abbreviates each attribute value to 3 letters, joined with the base SKU', () => {
    expect(suggestSku('RB4', { Colour: 'Royal Blue', Size: 'XL' })).toBe('RB4-ROY-XL');
  });
  it('falls back to the base SKU when there are no attribute values', () => {
    expect(suggestSku('RB4', {})).toBe('RB4');
  });
  it('strips internal whitespace before abbreviating', () => {
    expect(suggestSku('ST1', { Pages: '172 pg' })).toBe('ST1-172');
  });
});

describe('validateVariantGroups', () => {
  it('passes for distinct names and distinct values', () => {
    expect(validateVariantGroups([
      { name: 'Size', values: ['A4', 'A5'] },
      { name: 'Pages', values: ['172', '240'] },
    ])).toEqual([]);
  });
  it('rejects duplicate group names (case-insensitive)', () => {
    const errors = validateVariantGroups([
      { name: 'Size', values: ['A4'] },
      { name: 'size', values: ['A5'] },
    ]);
    expect(errors.length).toBeGreaterThan(0);
  });
  it('rejects duplicate values within the same group', () => {
    const errors = validateVariantGroups([{ name: 'Size', values: ['A4', 'a4 '] }]);
    expect(errors.length).toBeGreaterThan(0);
  });
  it('rejects a blank group name that has values', () => {
    expect(validateVariantGroups([{ name: '  ', values: ['Red'] }]).length).toBeGreaterThan(0);
  });
});

describe('isDuplicateValue', () => {
  it('detects a case/whitespace-insensitive duplicate', () => {
    expect(isDuplicateValue(['A4', 'A5'], ' a4 ')).toBe(true);
  });
  it('allows a genuinely new value', () => {
    expect(isDuplicateValue(['A4', 'A5'], 'Long')).toBe(false);
  });
});

describe('combinationCount', () => {
  it('matches generateCombinations total without building the array', () => {
    const groups = [{ name: 'Size', values: ['A4', 'A5', 'Long'] }, { name: 'Pages', values: ['172', '240', '300'] }];
    expect(combinationCount(groups)).toBe(9);
  });
});

describe('COLOUR_NAME_RE / SIZE_NAME_RE', () => {
  it('matches common colour spellings regardless of case/plural', () => {
    ['Colour', 'color', 'Colours', 'COLORS'].forEach(n => expect(COLOUR_NAME_RE.test(n)).toBe(true));
  });
  it('matches common size spellings regardless of case/plural', () => {
    ['Size', 'size', 'SIZES', 'Sizes'].forEach(n => expect(SIZE_NAME_RE.test(n)).toBe(true));
  });
  it('does not match unrelated attribute names', () => {
    expect(COLOUR_NAME_RE.test('Fabric')).toBe(false);
    expect(SIZE_NAME_RE.test('Storage')).toBe(false);
  });
});

describe('findAttrValue', () => {
  it('finds a value regardless of the key\'s exact case — this is the actual bug fix', () => {
    expect(findAttrValue({ size: 'M' }, SIZE_NAME_RE)).toBe('M');
    expect(findAttrValue({ Sizes: 'L' }, SIZE_NAME_RE)).toBe('L');
    expect(findAttrValue({ SIZE: 'S' }, SIZE_NAME_RE)).toBe('S');
  });
  it('returns null when no key matches', () => {
    expect(findAttrValue({ Fabric: 'Cotton' }, SIZE_NAME_RE)).toBeNull();
  });
  it('returns null for a null/undefined attrs map', () => {
    expect(findAttrValue(null, SIZE_NAME_RE)).toBeNull();
    expect(findAttrValue(undefined, COLOUR_NAME_RE)).toBeNull();
  });
});

describe('attrsOfProduct', () => {
  it('prefers variantAttrs JSON when present', () => {
    expect(attrsOfProduct({ variantAttrs: JSON.stringify({ Fabric: 'Silk' }), color: 'Red', size: 'M' }))
      .toEqual({ Fabric: 'Silk' });
  });
  it('falls back to legacy color/size columns for pre-variantAttrs rows', () => {
    expect(attrsOfProduct({ color: 'Red', size: 'M' })).toEqual({ Colour: 'Red', Size: 'M' });
  });
  it('falls back when variantAttrs is present but empty/invalid', () => {
    expect(attrsOfProduct({ variantAttrs: '{}', color: 'Red' })).toEqual({ Colour: 'Red' });
    expect(attrsOfProduct({ variantAttrs: 'not json', size: 'M' })).toEqual({ Size: 'M' });
  });
  it('returns an empty object for a simple product with no attributes', () => {
    expect(attrsOfProduct({})).toEqual({});
  });
});

describe('findMatchingVariant', () => {
  const family = [
    { id: 1, variantAttrs: JSON.stringify({ Colour: 'Red', Size: 'S' }) },
    { id: 2, variantAttrs: JSON.stringify({ Colour: 'Red', Size: 'M' }) },
    { id: 3, variantAttrs: JSON.stringify({ Colour: 'Blue', Size: 'S' }) },
    { id: 4, variantAttrs: JSON.stringify({ Colour: 'Blue', Size: 'M' }) },
  ];
  it('resolves the exact row matching every selected attribute at once', () => {
    expect(findMatchingVariant(family, { Colour: 'Red', Size: 'M' }).id).toBe(2);
    expect(findMatchingVariant(family, { Colour: 'Blue', Size: 'S' }).id).toBe(3);
  });
  it('never resolves using only the first attribute', () => {
    // If matching only used Colour, both Red rows would be ambiguous candidates for id 1 —
    // asserting the full selected set narrows to exactly the Red+M row proves it checks both.
    const match = findMatchingVariant(family, { Colour: 'Red', Size: 'M' });
    expect(match.id).not.toBe(1);
    expect(match.id).toBe(2);
  });
  it('returns the first candidate for a partial selection', () => {
    const match = findMatchingVariant(family, { Colour: 'Red' });
    expect(['1', '2']).toContain(String(match.id));
  });
  it('returns null when no row satisfies the selection', () => {
    expect(findMatchingVariant(family, { Colour: 'Green' })).toBeNull();
  });
  it('is case/whitespace-insensitive on both attribute name and value', () => {
    expect(findMatchingVariant(family, { colour: ' red ', size: ' s ' }).id).toBe(1);
  });
});

describe('availableValuesForGroup', () => {
  const family = [
    { id: 1, variantAttrs: JSON.stringify({ Colour: 'Red', Size: 'S' }) },
    { id: 2, variantAttrs: JSON.stringify({ Colour: 'Red', Size: 'M' }) },
    { id: 3, variantAttrs: JSON.stringify({ Colour: 'Blue', Size: 'S' }) },
  ];
  it('returns every value for a group when nothing else is selected', () => {
    const values = availableValuesForGroup(family, {}, 'Size').map(v => v.value);
    expect(values.sort()).toEqual(['M', 'S']);
  });
  it('narrows to only values achievable given the rest of the current selection', () => {
    const values = availableValuesForGroup(family, { Colour: 'Blue' }, 'Size').map(v => v.value);
    expect(values).toEqual(['S']); // Blue only exists with Size S
  });
  it('ignores the group\'s own current selection when computing its own options', () => {
    const values = availableValuesForGroup(family, { Size: 'M' }, 'Size').map(v => v.value);
    expect(values.sort()).toEqual(['M', 'S']);
  });
});

describe('attributeGroupsOfFamily', () => {
  it('unions attribute names across the family in first-seen order', () => {
    const family = [
      { variantAttrs: JSON.stringify({ Fabric: 'Cotton', Size: 'M' }) },
      { variantAttrs: JSON.stringify({ Fabric: 'Silk', Size: 'L', Pattern: 'Striped' }) },
    ];
    expect(attributeGroupsOfFamily(family)).toEqual(['Fabric', 'Size', 'Pattern']);
  });
  it('sorts a colour-like group first regardless of where it first appears', () => {
    const family = [
      { variantAttrs: JSON.stringify({ Size: 'M', Colour: 'Red' }) },
    ];
    expect(attributeGroupsOfFamily(family)).toEqual(['Colour', 'Size']);
  });
  it('returns an empty array for a family with no attributes (simple products)', () => {
    expect(attributeGroupsOfFamily([{}, {}])).toEqual([]);
  });
  it('works for any custom attribute name, not just colour/size', () => {
    const family = [{ variantAttrs: JSON.stringify({ Weight: '500g', Flavour: 'Mango' }) }];
    expect(attributeGroupsOfFamily(family)).toEqual(['Weight', 'Flavour']);
  });
});

describe('baseSkuOf (legacy fallback only)', () => {
  it('strips a trailing 2-4 letter suffix', () => {
    expect(baseSkuOf('RB4-BLU')).toBe('RB4');
    expect(baseSkuOf('RB4-BLK')).toBe('RB4');
  });
  it('only ever strips the LAST dash segment — this is exactly why it fragments a 2+ attribute product', () => {
    // Same product (Colour+Size), two different colours: these must NOT reduce to the same base,
    // demonstrating the fragmentation bug baseSkuOf has whenever a family has 2+ attributes —
    // which is why familyOf() only falls back to this for legacy (no familyId) rows.
    expect(baseSkuOf('RB4-ROY-XL')).toBe('RB4-ROY');
    expect(baseSkuOf('RB4-BLU-XL')).toBe('RB4-BLU');
    expect(baseSkuOf('RB4-ROY-XL')).not.toBe(baseSkuOf('RB4-BLU-XL'));
  });
  it('returns the SKU unchanged when there is no matching suffix', () => {
    expect(baseSkuOf('RB4')).toBe('RB4');
    expect(baseSkuOf('RB4-021')).toBe('RB4-021'); // numeric suffix never matches
  });
});

describe('familyOf', () => {
  it('groups by familyId regardless of unrelated SKUs — the actual bug fix', () => {
    const products = [
      { id: 1, sku: 'ANY-ONE', familyId: 'fam-1' },
      { id: 2, sku: 'TOTALLY-DIFFERENT', familyId: 'fam-1' },
      { id: 3, sku: 'ANY-ONE-X', familyId: 'fam-2' },
    ];
    const family = familyOf(products, products[0]);
    expect(family.map(p => p.id).sort()).toEqual([1, 2]);
  });
  it('a Colour+Size product groups as ONE family via familyId — the exact case baseSkuOf fragmented', () => {
    const products = [
      { id: 1, sku: 'RB4-ROY-XL', category: 'Clothing', familyId: 'fam-1' },
      { id: 2, sku: 'RB4-ROY-M',  category: 'Clothing', familyId: 'fam-1' },
      { id: 3, sku: 'RB4-BLU-XL', category: 'Clothing', familyId: 'fam-1' },
      { id: 4, sku: 'RB4-BLU-M',  category: 'Clothing', familyId: 'fam-1' },
    ];
    expect(familyOf(products, products[0])).toHaveLength(4);
    expect(familyOf(products, products[2])).toHaveLength(4);
  });
  it('falls back to the legacy category+baseSkuOf heuristic only when familyId is absent', () => {
    const products = [
      { id: 1, sku: 'RB4', category: 'Clothing' },
      { id: 2, sku: 'RB4-BLU', category: 'Clothing' },
      { id: 3, sku: 'RB4-BLK', category: 'Clothing' },
      { id: 4, sku: 'OTHER', category: 'Clothing' },
    ];
    expect(familyOf(products, products[0]).map(p => p.id).sort()).toEqual([1, 2, 3]);
  });
  it('never mixes a familyId row with a legacy no-familyId row even if SKUs would otherwise match', () => {
    const products = [
      { id: 1, sku: 'RB4', category: 'Clothing', familyId: 'fam-1' },
      { id: 2, sku: 'RB4-BLU', category: 'Clothing' }, // legacy, no familyId
    ];
    expect(familyOf(products, products[0])).toHaveLength(1);
    expect(familyOf(products, products[1])).toHaveLength(1);
  });
  it('a standalone simple product (no siblings) is its own family of one', () => {
    const products = [{ id: 1, sku: 'STANDALONE', category: 'Misc' }];
    expect(familyOf(products, products[0])).toEqual(products);
  });
  it('returns an empty array for a null/undefined product', () => {
    expect(familyOf([{ id: 1 }], null)).toEqual([]);
  });
});
