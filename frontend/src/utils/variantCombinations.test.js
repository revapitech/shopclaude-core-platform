import { describe, it, expect } from 'vitest';
import {
  cartesian, comboKey, combinationCount, generateCombinations,
  suggestSku, validateVariantGroups, isDuplicateValue, MAX_VARIANT_COMBINATIONS,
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
