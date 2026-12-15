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

// Recognizes a variant group as "the Colour concept" / "the Size concept" regardless of
// the literal case/plural the seller typed — this is what keeps the legacy flat color/size
// columns from silently diverging from variantAttrs (the bug: an exact-case `.Size` lookup
// saved null whenever a group was named e.g. "size" or "Sizes").
export const COLOUR_NAME_RE = /^colou?rs?$/i;
export const SIZE_NAME_RE = /^sizes?$/i;

/** Case/synonym-insensitive lookup of a named attribute's value out of an attrs map. */
export function findAttrValue(attrs, nameRe) {
  if (!attrs) return null;
  const entry = Object.entries(attrs).find(([k]) => nameRe.test(k.trim()));
  return entry ? entry[1] : null;
}

/**
 * Canonical attribute map for a Product row: variantAttrs JSON if present, else the
 * legacy flat color/size columns (true pre-variantAttrs legacy data only). This is what
 * the storefront should treat as the single source of truth for what to display/match on.
 */
export function attrsOfProduct(p) {
  if (p?.variantAttrs) {
    try {
      const a = JSON.parse(p.variantAttrs);
      if (a && Object.keys(a).length) return a;
    } catch {}
  }
  const a = {};
  if (p?.color) a.Colour = p.color;
  if (p?.size) a.Size = p.size;
  return a;
}

/**
 * Resolves the family row matching every CURRENTLY selected attribute, comparing all
 * selected attributes at once — never just the first/last one clicked. Returns the first
 * matching row, or null when nothing in the family satisfies every selection yet.
 */
export function findMatchingVariant(familyRows, selected) {
  const selEntries = Object.entries(selected || {}).filter(([, v]) => v != null && v !== '');
  const candidates = (familyRows || []).filter(row => {
    const rowAttrs = attrsOfProduct(row);
    return selEntries.every(([k, v]) => {
      const rv = Object.entries(rowAttrs).find(([rk]) => rk.trim().toLowerCase() === k.trim().toLowerCase());
      return rv && String(rv[1]).trim().toLowerCase() === String(v).trim().toLowerCase();
    });
  });
  return candidates[0] || null;
}

/**
 * Available { value, product } pairs for `groupName`, given everything else currently
 * selected — drives "disable unavailable combinations" without ever assuming a fixed set
 * of attribute names.
 */
export function availableValuesForGroup(familyRows, selected, groupName) {
  const rest = Object.fromEntries(Object.entries(selected || {}).filter(([k]) => k !== groupName));
  const candidates = (familyRows || []).filter(row => {
    const rowAttrs = attrsOfProduct(row);
    return Object.entries(rest).every(([k, v]) => {
      if (v == null || v === '') return true;
      const rv = Object.entries(rowAttrs).find(([rk]) => rk.trim().toLowerCase() === k.trim().toLowerCase());
      return rv && String(rv[1]).trim().toLowerCase() === String(v).trim().toLowerCase();
    });
  });
  const values = [];
  const seen = new Set();
  candidates.forEach(row => {
    const rowAttrs = attrsOfProduct(row);
    const entry = Object.entries(rowAttrs).find(([k]) => k.trim().toLowerCase() === groupName.trim().toLowerCase());
    if (entry && !seen.has(entry[1])) { seen.add(entry[1]); values.push({ value: entry[1], product: row }); }
  });
  return values;
}

/**
 * Union of attribute group names across a variant family, in first-seen order, with the
 * colour-like group (if any) sorted first for familiar UX — everything else is rendered
 * generically regardless of name.
 */
export function attributeGroupsOfFamily(familyRows) {
  const order = [];
  (familyRows || []).forEach(row => {
    Object.keys(attrsOfProduct(row)).forEach(name => {
      if (!order.some(n => n.toLowerCase() === name.toLowerCase())) order.push(name);
    });
  });
  order.sort((a, b) => (COLOUR_NAME_RE.test(a) ? -1 : COLOUR_NAME_RE.test(b) ? 1 : 0));
  return order;
}

/**
 * LEGACY ONLY — a product's parent identity, back when the only way to recognize variant
 * siblings was a shared SKU prefix like "RB4" / "RB4-BLU" / "RB4-BLK" (strips the trailing
 * "-XXX" suffix). Kept solely as a fallback for rows saved before `familyId` existed (see
 * `familyOf` below) — it silently FRAGMENTS a product with 2+ variant attributes into several
 * "families", because it only ever strips the LAST "-XXX" segment: "RB4-ROY-XL" and
 * "RB4-BLU-XL" reduce to different bases ("RB4-ROY" vs "RB4-BLU") even though they're really
 * the same Colour+Size product. Do not use this for new grouping decisions — use `familyOf`.
 */
export function baseSkuOf(sku) {
  const m = (sku || '').match(/^(.+)-([A-Za-z]{2,4})$/);
  return m ? m[1] : (sku || '');
}

/**
 * Resolves every row belonging to the same parent product as `product`, including itself —
 * the single source of truth for variant-family membership across Inventory, Edit Product,
 * and the offline-billing catalog. Prefers the persisted `familyId` (assigned once, shared by
 * every combination generated/edited together) — never a name or SKU pattern match, so a
 * product with any number of attributes (Colour, Size, Fabric, Colour+Size, …) groups
 * correctly. Falls back to the legacy SKU-prefix heuristic ONLY for rows saved before
 * `familyId` existed, so already-existing products keep working without a migration.
 */
export function familyOf(allProducts, product) {
  if (!product) return [];
  const rows = allProducts || [];
  if (product.familyId) {
    return rows.filter(p => p.familyId === product.familyId);
  }
  const base = baseSkuOf(product.sku);
  return rows.filter(p => !p.familyId && p.category === product.category && baseSkuOf(p.sku) === base);
}
