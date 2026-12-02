/**
 * Universal product-variant combination logic.
 *
 * A product's variants are modelled as a flat list of "groups":
 *   [{ name: 'Size', values: ['A4','A5','Long'] }, { name: 'Pages', values: ['172','240','300'] }]
 *
 * Every group can carry any name and any number of values — nothing here is specific to
 * clothing, colour, or any other business type. Combinations are the cartesian product of
 * every group's values; each combination becomes one Product row on the backend, carrying
 * its own SKU/price/stock/barcode, exactly like the existing colour-variant rows already do.
 */

// A reasonable ceiling so a careless attribute combination (e.g. 20 colours x 20 sizes x 20
// materials) can't accidentally generate thousands of rows in one submit. Easy to tune later —
// kept as a single named constant rather than a magic number scattered through the UI.
export const MAX_VARIANT_COMBINATIONS = 150;

/** Cartesian product of an array of arrays: [[1,2],[3,4]] -> [[1,3],[1,4],[2,3],[2,4]]. */
export function cartesian(arrays) {
  return arrays.reduce((acc, arr) => acc.flatMap(x => arr.map(y => [...x, y])), [[]]);
}

/**
 * Canonical, order-independent key for an attribute map, e.g. {Size:'A4',Pages:'172'} and
 * {Pages:'172',Size:'A4'} both produce "pages:172|size:a4". Used to match a saved product's
 * variantAttrs back to the combination it represents, so editing never depends on the order
 * attributes happened to be entered in — the generalized replacement for matching on `color`.
 */
export function comboKey(attrsObj) {
  return Object.entries(attrsObj || {})
    .filter(([, v]) => v != null && String(v).trim() !== '')
    .map(([k, v]) => `${k.trim().toLowerCase()}:${String(v).trim().toLowerCase()}`)
    .sort()
    .join('|');
}

/** Total combination count without building the array — used to guard the limit cheaply. */
export function combinationCount(groups) {
  const active = (groups || []).filter(g => (g.values || []).length > 0);
  if (active.length === 0) return 0;
  return active.reduce((acc, g) => acc * g.values.length, 1);
}

/**
 * Builds every combination across all variant groups.
 * Returns { combinations, total, exceeded } — `combinations` is [] (not partially built)
 * when `exceeded` is true, so an oversized request never gets this far.
 */
export function generateCombinations(groups, { limit = MAX_VARIANT_COMBINATIONS } = {}) {
  const active = (groups || []).filter(g => (g.name || '').trim() && (g.values || []).length > 0);
  const total = combinationCount(active);
  if (total === 0) return { combinations: [], total: 0, exceeded: false };
  if (total > limit) return { combinations: [], total, exceeded: true, limit };

  const names = active.map(g => g.name.trim());
  const combos = cartesian(active.map(g => g.values));
  const combinations = combos.map(combo => {
    const attrs = {};
    names.forEach((name, i) => { attrs[name] = combo[i]; });
    return { attrs, key: comboKey(attrs) };
  });
  return { combinations, total, exceeded: false };
}

/** "RB4" + {Colour:'Royal Blue', Size:'XL'} -> "RB4-ROY-XL" — same abbreviation convention
 * already used by the existing colour/category-attribute combo creation code. */
export function suggestSku(baseSku, attrsObj) {
  const base = (baseSku || '').trim();
  const suffix = Object.values(attrsObj || {})
    .filter(v => v != null && String(v).trim() !== '')
    .map(v => String(v).replace(/\s+/g, '').slice(0, 3).toUpperCase())
    .join('-');
  return suffix ? `${base}-${suffix}` : base;
}

/**
 * Validates a list of variant groups before combinations are generated:
 *   - rejects a blank group name when it has values
 *   - rejects duplicate group names (case-insensitive)
 *   - rejects duplicate values within the same group (case-insensitive, trimmed)
 * Returns an array of human-readable error strings; empty array means valid.
 */
export function validateVariantGroups(groups) {
  const errors = [];
  const seenNames = new Set();
  (groups || []).forEach(g => {
    const name = (g.name || '').trim();
    const values = g.values || [];
    if (!name && values.length > 0) {
      errors.push('Every variant group needs a name.');
      return;
    }
    if (!name) return;
    const lname = name.toLowerCase();
    if (seenNames.has(lname)) {
      errors.push(`Variant name "${name}" is used more than once — merge its values into one group.`);
    }
    seenNames.add(lname);

    const seenValues = new Set();
    values.forEach(v => {
      const val = String(v || '').trim().toLowerCase();
      if (!val) return;
      if (seenValues.has(val)) {
        errors.push(`"${v}" is already added under "${name}".`);
      }
      seenValues.add(val);
    });
  });
  return errors;
}

/** True when a group's trimmed value (case-insensitive) is not already present. */
export function isDuplicateValue(values, candidate) {
  const val = String(candidate || '').trim().toLowerCase();
  if (!val) return false;
  return (values || []).some(v => String(v || '').trim().toLowerCase() === val);
}
