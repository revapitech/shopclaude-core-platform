import React, { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import axios from 'axios';
import './style.css';

// Lazy-load LandingPage so storefront/admin visitors don't download its code.
const LandingPage = React.lazy(() => import('./pages/LandingPage'));

const API     = import.meta.env.VITE_API_URL     ?? 'http://localhost:8080/gosuas-core/api';
const BACKEND = import.meta.env.VITE_BACKEND_URL ?? API.replace(/\/api$/, '');

import { getSubdomain, isLoopbackHost } from './utils/getSubdomain.js';
import { planExpiredRedirect } from './utils/subscriptionGuard.js';
import { getToken, setToken, clearToken } from './utils/session.js';
import {
  cartesian, comboKey, combinationCount, generateCombinations,
  suggestSku, validateVariantGroups, isDuplicateValue, MAX_VARIANT_COMBINATIONS,
} from './utils/variantCombinations.js';

function maxPhotosForPlan(plan) {
  return plan === 'PRO' ? 6 : 2; // STARTER (₹999) → 2, PRO (₹1,699) → 6, FREE defaults to 2
}

// ── Shop logo / banner upload validation ────────────────────────────────────
// Mirrors the backend checks in TenantController so users get the same message
// instantly, before a request even goes out.
const IMG_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

const BANNER_ASPECT = 16 / 5;
const BANNER_OUTPUT_W = 1600, BANNER_OUTPUT_H = 500;
const BANNER_MIN_W = 800, BANNER_MIN_H = 250; // half the recommended size — below this it would look blurry
const BANNER_RATIO_MSG = 'Please upload a banner with a 16:5 aspect ratio. Recommended size: 1600 × 500 px. You can crop your image to fit the required dimensions.';
const BANNER_LOWRES_MSG = `This image is too small and would look blurry as a banner. Please upload an image at least ${BANNER_MIN_W} × ${BANNER_MIN_H} px (recommended 1600 × 500 px).`;

const LOGO_ASPECT = 1;
const LOGO_OUTPUT_W = 512, LOGO_OUTPUT_H = 512;
const LOGO_MIN_W = 256, LOGO_MIN_H = 256;
const LOGO_RATIO_MSG = 'Please upload a logo with a 1:1 (square) aspect ratio. Recommended size: 512 × 512 px. You can crop your image to fit the required dimensions.';
const LOGO_LOWRES_MSG = `This image is too small and would look blurry as a logo. Please upload an image at least ${LOGO_MIN_W} × ${LOGO_MIN_H} px (recommended 512 × 512 px).`;

const RASTER_MIME_TYPES = ['image/jpeg', 'image/jpg', 'image/png'];

function readImageDimensions(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read image.')); };
    img.src = url;
  });
}

// Auto-grows a textarea to fit its content (up to maxPx), only scrolling internally beyond that cap.
function autoGrowTextarea(el, maxPx = 240) {
  if (!el) return;
  el.style.height = 'auto';
  const h = Math.min(el.scrollHeight, maxPx);
  el.style.height = h + 'px';
  el.style.overflowY = el.scrollHeight > maxPx ? 'auto' : 'hidden';
}

// Attach JWT to every axios request
axios.interceptors.request.use(config => {
  const token = getToken();
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// On 401, clear token and reload to login screen.
// Guards to prevent false-positive logouts:
//   1. File uploads — errors handled by the calling try/catch for a meaningful toast.
//   2. Auth endpoints (/auth/) — a wrong-password login returns 401 legitimately; that
//      must never clear an already-stored session token.
//   3. Requests sent WITHOUT an Authorization header — if the request was unauthenticated
//      to begin with, a 401 response cannot indicate an expired session.
axios.interceptors.response.use(
  res => res,
  err => {
    if (err.response?.status === 401) {
      const url            = err.config?.url || '';
      const isFileUpload   = url.includes('/upload') || url.includes('/logo') || url.includes('/banner') || (err.config?.data instanceof FormData);
      const isAuthEndpoint = (err.config?.url || '').includes('/auth/');
      const hadAuthHeader  = !!err.config?.headers?.['Authorization'];
      if (!isFileUpload && !isAuthEndpoint && hadAuthHeader) {
        const token = getToken();
        if (token) { clearToken(); window.location.reload(); }
      }
    }
    // 402 PLAN_EXPIRED — keep the session alive, redirect to plan renewal page.
    // planExpiredRedirect() returns '#plan' only for PLAN_EXPIRED; null for all other 402s.
    const subscriptionRedirect = planExpiredRedirect(err);
    if (subscriptionRedirect !== null && window.location.hash !== subscriptionRedirect) {
      window.location.hash = subscriptionRedirect;
    }
    return Promise.reject(err);
  }
);

// Shop admin pages that can be opened directly via the URL hash (/#returns etc.)
const ADMIN_PAGES = ['home', 'reports', 'customers', 'orders', 'rental', 'alerts', 'plan', 'returns', 'damage', 'expenses', 'print-labels', 'pdf-store', 'offers'];

// Order cancellation reason codes -> the exact same labels already shown in the cancel-order
// reason dropdowns, so a cancelled order reads the same way everywhere it's displayed
// (vendor "All Orders" list, customer "My Orders"). Any reason code not in this map (future
// addition, or legacy data) still renders readably via the fallback below instead of raw
// SCREAMING_SNAKE_CASE.
const CANCEL_REASON_LABELS = {
  CHANGE_OF_MIND: 'Change of Mind',
  ORDERED_BY_MISTAKE: 'Ordered by Mistake',
  FOUND_BETTER_PRICE: 'Found a Better Price',
  DELIVERY_DELAYED: 'Delivery Taking Too Long',
  ITEM_NOT_NEEDED: 'Item No Longer Needed',
  OTHER: 'Other',
};
function formatCancelReason(reason) {
  if (!reason) return '—';
  if (CANCEL_REASON_LABELS[reason]) return CANCEL_REASON_LABELS[reason];
  return reason.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

const FIELD_LABELS = {
  name: 'Product Name',
  sku: 'SKU Code',
  purchasePrice: 'Purchase Price (₹)',
  sellingPrice: 'Selling Price (₹)',
  mrp: 'MRP (₹)',
  stockQty: 'Stock Quantity',
  depositAmount: 'Deposit Amount (₹)',
  rentAmount: 'Rental Amount (₹)',
};

// Categories are now fully tenant-customizable — no hardcoded list

const COLOURS = [
  'Black','Blue','Beige','Brown','Cream','Gold','Green',
  'Lavender','Light Blue','Maroon','Multicolor','Orange',
  'Pink','Purple','Rani Pink','Red','Rose Gold','Royal Blue',
  'Silver','Sky Blue','White','Yellow',
];

const COMMON_SIZES = ['Free Size','XS','S','M','L','XL','XXL','2.0','2.1','2.2','2.4','2.6','2.8','2.10','2.12'];
const PRESET_ATTRS = {
  color:   { match: /colou?r/i, options: ['Black','White','Red','Blue','Green','Yellow','Orange','Pink','Purple','Brown','Beige','Cream','Gold','Silver','Maroon','Lavender','Multicolor'] },
  size:    { match: /^size$/i,  options: COMMON_SIZES },
  material:{ match: /material/i,options: ['Gold','Silver','Platinum','Rose Gold','Copper','Brass','Fabric','Leather','Plastic','Stainless Steel'] },
  pattern: { match: /pattern/i, options: ['Solid','Striped','Checked','Printed','Floral','Geometric','Plain'] },
  genre:   { match: /genre/i,   options: ['Fiction','Non-Fiction','Mystery','Sci-Fi','Romance','Biography','Self-Help','History','Children','Comics'] },
};

function variantLabel(p) {
  if (p.variantAttrs) {
    try { return Object.values(JSON.parse(p.variantAttrs)).filter(Boolean).join(' · '); } catch {}
  }
  return [p.color, p.size].filter(Boolean).join(' · ');
}

// A colour variant's own photo is IN ADDITION to the shared/general product photos, not a
// replacement — e.g. Black gets its 1 dedicated photo plus the up-to-2/6 general photos.
function combineImages(colourUrl, generalUrl) {
  const generalUrls = generalUrl ? generalUrl.split(',').filter(Boolean) : [];
  const all = colourUrl ? [colourUrl, ...generalUrls] : generalUrls;
  return all.length ? all.join(',') : null;
}

// Colour-variant siblings share a SKU like "RB4" / "RB4-BLU" / "RB4-BLK" — strip the trailing
// "-XXX" variant suffix to find the family a product belongs to.
function baseSkuOf(sku) {
  const m = (sku || '').match(/^(.+)-([A-Za-z]{2,4})$/);
  return m ? m[1] : (sku || '');
}

const COLOR_ABBR = {
  'Red':'RED','Blue':'BLU','Green':'GRN','Orange':'ORG','Sky Blue':'SKY','Sky blue':'SKY',
  'Yellow':'YLW','Royal Blue':'ROY','Rani Pink':'RNI','Black':'BLK','White':'WHT',
  'Gold':'GLD','Silver':'SLV','Rose Gold':'RSG','Maroon':'MRN','Purple':'PRP',
  'Pink':'PNK','Beige':'BGE','Brown':'BRN','Lavender':'LVD','Cream':'CRM',
  'Multicolor':'MLT','Light Blue':'LBL',
};

const COLOR_CSS = {
  'Black':'#111','Blue':'#1565c0','Beige':'#d7ccc8','Brown':'#5d4037',
  'Cream':'#fce4ec','Gold':'#D4A017','Green':'#2e7d32','Lavender':'#9575cd',
  'Light Blue':'#4fc3f7','Maroon':'#880e4f','Orange':'#e65100','Pink':'#f48fb1',
  'Purple':'#6a1b9a','Rani Pink':'#e91e8c','Red':'#c62828','Rose Gold':'#b76e79',
  'Royal Blue':'#283593','Silver':'#90a4ae','Sky Blue':'#0288d1','Sky blue':'#0288d1',
  'White':'#f5f5f5','Yellow':'#f9a825',
  'Multicolor':'linear-gradient(135deg,#e53935 0%,#f9a825 25%,#43a047 50%,#1565c0 75%,#6a1b9a 100%)',
};

const COLOR_PRESETS = Object.keys(COLOR_CSS);
const SIZE_PRESETS = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'Free Size'];

const STICKER_TYPES = [
  { id: 'butterfly',  label: 'Butterfly',       size: '75 × 24 mm', w: '75mm', h: '24mm' },
  { id: 'two-row',    label: '2-Row Sticker',    size: '38 × 25 mm', w: '38mm', h: '25mm' },
  { id: 'three-row',  label: '3-Row Sticker',    size: '30 × 20 mm', w: '30mm', h: '20mm' },
  { id: 'four-row',   label: '4-Row Sticker',    size: '20 × 15 mm', w: '20mm', h: '15mm' },
  { id: 'single-row', label: 'Single Row',       size: '50 × 15 mm', w: '50mm', h: '15mm' },
];

// CATEGORY_STICKER removed — sticker type defaults to 'two-row'

// Centralized layout config — single source of truth for every sticker format.
// pageW/pageH  : full print-media dimensions sent to @page (all columns combined).
// cellW/cellH  : individual sticker size (grid types only).
// cols         : labels per row (grid types only).
// offsetLeft   : left margin of the row block (physical sheet offset).
// gapH         : horizontal gap between cells in the same row.
// itemGap      : CSS gap between flex children inside one cell.
// barcodeW/H   : barcode image dimensions inside the label.
// padV/padH    : cell content padding (vertical / horizontal).
const LABEL_CONFIG = {
  'butterfly': {
    pageW: '75mm',  pageH: '24mm',  isGrid: false,
    barcodeW: '20mm', barcodeH: '5mm',
    padV: '1.5mm',  padH: '1mm',
  },
  'two-row': {
    pageW: '76mm',  pageH: '25mm',  isGrid: true,
    cols: 2,        cellW: '38mm',  cellH: '25mm',
    offsetLeft: '0mm',  gapH: '0mm',  itemGap: '0.5mm',
    barcodeW: '34mm',   barcodeH: '8mm',
    padV: '1.5mm',  padH: '2mm',
  },
  'three-row': {
    pageW: '90mm',  pageH: '20mm',  isGrid: true,
    cols: 3,        cellW: '27mm',  cellH: '20mm',
    offsetLeft: '7mm',  gapH: '1mm',  itemGap: '0.3mm',
    barcodeW: '25mm',   barcodeH: '8mm',
    padV: '1mm',    padH: '1mm',
  },
  'four-row': {
    pageW: '80mm',  pageH: '15mm',  isGrid: true,
    cols: 4,        cellW: '20mm',  cellH: '15mm',
    offsetLeft: '0mm',  gapH: '0mm',  itemGap: '0.3mm',
    barcodeW: '18mm',   barcodeH: '3.5mm',
    padV: '0.8mm',  padH: '1mm',
  },
  'single-row': {
    pageW: '50mm',  pageH: '15mm',  isGrid: false,
    barcodeW: '28mm', barcodeH: '12mm',
    padV: '1mm',    padH: '1.5mm',
  },
};

function ChipGroup({ label, options, selected, onToggle, onSelectAll, onClear, isColor, duplicateError }) {
  const [customVal, setCustomVal] = useState('');
  const addCustom = () => {
    const v = customVal.trim();
    if (!v) return;
    if (isDuplicateValue(selected, v)) { setCustomVal(''); return; } // never silently drop — just no-op on dup
    onToggle(v);
    setCustomVal('');
  };
  const customSelected = selected.filter(s => !options.includes(s));
  return (
    <div className="chip-section">
      <div className="chip-header">
        <span className="chip-label">{label}</span>
        {onSelectAll && <button type="button" className="chip-action" onClick={onSelectAll}>All</button>}
        {onClear && <button type="button" className="chip-action chip-clear" onClick={onClear}>Clear</button>}
      </div>
      <div className="chip-group">
        {options.map(o => (
          <button key={o} type="button"
            className={`chip ${selected.includes(o) ? 'chip-on' : ''}`}
            onClick={() => onToggle(o)}>
            {isColor && COLOR_CSS[o] && <span className="csf-swatch" style={{background: COLOR_CSS[o]}} />}
            {o}
          </button>
        ))}
        {customSelected.map(o => (
          <button key={o} type="button" className="chip chip-on chip-custom"
            onClick={() => onToggle(o)}>
            {isColor && COLOR_CSS[o] && <span className="csf-swatch" style={{background: COLOR_CSS[o]}} />}
            {o} ×
          </button>
        ))}
      </div>
      <div className="chip-custom-row">
        <input className="chip-custom-inp" placeholder={`Add custom ${label.toLowerCase()}… (Enter to add)`}
          value={customVal} onChange={e => setCustomVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }} />
        <button type="button" className="chip-custom-add" onClick={addCustom}>+ Add</button>
      </div>
      {duplicateError && <div className="variant-error-text">{duplicateError}</div>}
    </div>
  );
}

/**
 * Universal product-variant builder, shared by Add Product and Edit Product.
 * Works for any business type — nothing here is specific to a particular attribute name.
 *
 *   groups:       [{ name, values: [...], suggestions: [...] }]
 *   combinations: [{ key, attrs, sku, purchasePrice, sellingPrice, mrp, stockQty,
 *                     active, trackStock, enabled, imageSlot, existing }]
 *     `existing` (Edit mode only) is the matched sibling Product row for this combination,
 *     or null when it's a brand-new combination that doesn't exist yet.
 *   quickAdds:    [{ label, name, suggestions }] — buttons that add a pre-named group
 *                 (always offers "Colour"; also one per tenant-defined category attribute).
 *   basePricing:  { purchasePrice, sellingPrice, mrp, stockQty, active } defaults for new rows.
 */
function VariantGroupsBuilder({ groups, setGroups, combinations, setCombinations, baseSku, basePricing, quickAdds }) {
  const groupErrors = validateVariantGroups(groups);
  const total = combinationCount(groups);
  const exceeded = total > MAX_VARIANT_COMBINATIONS;
  // Colour-only is a special, simplified case: just chips + an optional photo per colour.
  // No separate SKU/Purchase/Selling/MRP/Stock editing per colour — those stay shared from
  // the main form, exactly like the original (pre-matrix) Colour variant workflow. The moment
  // a second dimension (Size, Material, …) is added, it becomes a real multi-attribute matrix
  // and needs the full combination table below (distinct stock per combination is required then).
  const isColourOnly = groups.length === 1 && /^colou?rs?$/i.test(groups[0].name.trim());

  const updateGroupName = (idx, name) => setGroups(gs => gs.map((g, i) => i === idx ? { ...g, name } : g));
  const toggleGroupValue = (idx, val) => setGroups(gs => gs.map((g, i) => {
    if (i !== idx) return g;
    const on = g.values.includes(val);
    return { ...g, values: on ? g.values.filter(v => v !== val) : [...g.values, val] };
  }));
  const clearGroupValues = (idx) => setGroups(gs => gs.map((g, i) => i === idx ? { ...g, values: [] } : g));
  const selectAllGroupValues = (idx) => setGroups(gs => gs.map((g, i) =>
    i === idx ? { ...g, values: [...new Set([...g.values, ...(g.suggestions || [])])] } : g));
  const removeGroup = (idx) => setGroups(gs => gs.filter((_, i) => i !== idx));
  const addGroup = (name = '', suggestions = []) => {
    if (name && groups.some(g => g.name.trim().toLowerCase() === name.trim().toLowerCase())) return;
    setGroups(gs => [...gs, { name, values: [], suggestions }]);
  };

  // Colour-only: combinations are kept in sync automatically (no explicit Generate step) —
  // picking/removing a colour immediately reflects in what will be submitted. Price/purchase/
  // MRP are left blank so the save logic (already in createProduct/performEditSave) inherits
  // them uniformly from the main form fields. Stock and images, by contrast, ARE independent
  // per colour (stockQty defaults to the main form's stock as a starting point, editable below;
  // imageSlots is a plural array so a colour can carry more than one photo).
  useEffect(() => {
    if (!isColourOnly) return;
    const result = generateCombinations(groups);
    if (result.exceeded) return;
    const byKey = Object.fromEntries((combinations || []).map(c => [c.key, c]));
    setCombinations(result.combinations.map(c => {
      const prev = byKey[c.key];
      if (prev) return { ...prev, attrs: c.attrs };
      return {
        key: c.key, attrs: c.attrs, sku: suggestSku(baseSku, c.attrs),
        purchasePrice: '', sellingPrice: '', mrp: '', stockQty: basePricing.stockQty ?? '',
        active: basePricing.active !== false, trackStock: true, enabled: true,
        imageSlot: null, imageSlots: [], existing: null,
      };
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isColourOnly, JSON.stringify(groups.map(g => g.values))]);

  const generate = () => {
    const result = generateCombinations(groups);
    if (result.exceeded) return;
    // Merge by key so edits already made to a generated row (price/SKU/stock/image) survive
    // regenerating after adding one more value — only genuinely new combinations start blank.
    const byKey = Object.fromEntries((combinations || []).map(c => [c.key, c]));
    setCombinations(result.combinations.map(c => {
      const prev = byKey[c.key];
      if (prev) return { ...prev, attrs: c.attrs };
      return {
        key: c.key, attrs: c.attrs,
        sku: suggestSku(baseSku, c.attrs),
        purchasePrice: basePricing.purchasePrice ?? '',
        sellingPrice: basePricing.sellingPrice ?? '',
        mrp: basePricing.mrp ?? '',
        stockQty: basePricing.stockQty ?? '',
        active: basePricing.active !== false,
        trackStock: true, enabled: true, imageSlot: null, existing: null,
      };
    }));
  };

  const updateCombo = (key, patch) => setCombinations(cs => cs.map(c => c.key === key ? { ...c, ...patch } : c));
  const applyToAll = (field) => {
    if (!combinations.length) return;
    const value = combinations[0][field];
    setCombinations(cs => cs.map(c => ({ ...c, [field]: value })));
  };

  const addRemoveRow = (
    <div className="variant-add-row">
      {quickAdds.filter(q => !groups.some(g => g.name.trim().toLowerCase() === q.name.toLowerCase())).map(q => (
        <button key={q.label} type="button" className="chip-action" onClick={() => addGroup(q.name, q.suggestions)}>+ {q.label}</button>
      ))}
      <button type="button" className="chip-action" onClick={() => addGroup('', [])}>+ Custom Variant</button>
    </div>
  );

  if (isColourOnly) {
    const colourGroup = groups[0];
    return (
      <div className="variants-section">
        <div className="modal-label">Variants <span style={{ fontWeight: 400, color: '#9ca3af', textTransform: 'none', letterSpacing: 0 }}>(optional — Colour, Size, or add your own)</span></div>
        <div className="variant-block">
          <div className="variant-block-head">
            <span style={{ flex: 1, fontSize: 13, fontWeight: 600 }}>Colour</span>
            <button type="button" className="variant-remove-btn" title="Remove colour variant" onClick={() => removeGroup(0)}>✕</button>
          </div>
          <ChipGroup label="Colour" options={colourGroup.suggestions?.length ? colourGroup.suggestions : COLOR_PRESETS} selected={colourGroup.values}
            isColor
            onToggle={val => toggleGroupValue(0, val)}
            onSelectAll={() => selectAllGroupValues(0)}
            onClear={colourGroup.values.length ? () => clearGroupValues(0) : null} />
          {colourGroup.values.length > 0 && (
            <div className="colour-photo-row">
              <div className="modal-label" style={{ marginTop: 8 }}>
                Stock &amp; Photos per colour <span style={{ fontWeight: 400, color: '#9ca3af', textTransform: 'none', letterSpacing: 0 }}>
                  (images optional — falls back to the Product Images above if skipped; price/MRP/SKU stay shared from the main form above)
                </span>
              </div>
              <div className="colour-stock-list">
                {colourGroup.values.map(c => {
                  const key = comboKey({ Colour: c });
                  const combo = combinations.find(x => x.key === key);
                  const slots = combo?.imageSlots || [];
                  return (
                    <div key={c} className="colour-stock-item" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className="colour-stock-name">
                        {COLOR_CSS[c] && <span className="csf-swatch" style={{ background: COLOR_CSS[c] }} />}
                        {c}
                      </span>
                      <input type="number" min="0" className="colour-stock-input" placeholder="Stock"
                        value={combo?.stockQty ?? ''}
                        onChange={e => updateCombo(key, { stockQty: e.target.value })} />
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {slots.map((slot, i) => (
                          <div key={i} className="variant-img-preview" style={{ width: 44, height: 44 }}>
                            <img src={slot.preview} alt={c} style={{ width: 44, height: 44 }} />
                            <button type="button" className="variant-img-remove"
                              onClick={() => updateCombo(key, { imageSlots: slots.filter((_, si) => si !== i) })}>✕</button>
                          </div>
                        ))}
                        <label className="variant-img-upload" style={{ width: 44, height: 44, fontSize: 16 }}>＋
                          <input type="file" accept="image/*" multiple style={{ display: 'none' }}
                            onChange={e => {
                              const files = Array.from(e.target.files || []);
                              if (!files.length) return;
                              const newSlots = files.map(f => ({ file: f, preview: URL.createObjectURL(f) }));
                              updateCombo(key, { imageSlots: [...slots, ...newSlots] });
                            }} />
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {addRemoveRow}
      </div>
    );
  }

  return (
    <div className="variants-section">
      <div className="modal-label">
        Variants <span style={{ fontWeight: 400, color: '#9ca3af', textTransform: 'none', letterSpacing: 0 }}>
          (optional — any attribute: Colour, Size, Material, Pages, Weight, Storage…)
        </span>
      </div>

      {groups.map((g, idx) => (
        <div key={idx} className="variant-block">
          <div className="variant-block-head">
            <input className="variant-name-inp" placeholder="Variant name e.g. Pages, Material, Weight"
              value={g.name} onChange={e => updateGroupName(idx, e.target.value)} />
            <button type="button" className="variant-remove-btn" title="Delete this variant group"
              onClick={() => removeGroup(idx)}>✕</button>
          </div>
          <ChipGroup label={g.name || 'Values'} options={g.suggestions || []} selected={g.values}
            isColor={/colou?r/i.test(g.name || '')}
            onToggle={val => toggleGroupValue(idx, val)}
            onSelectAll={(g.suggestions || []).length ? () => selectAllGroupValues(idx) : null}
            onClear={g.values.length ? () => clearGroupValues(idx) : null} />
        </div>
      ))}

      {addRemoveRow}

      {groupErrors.map((e, i) => <div key={i} className="variant-error-text">{e}</div>)}

      {total > 0 && !exceeded && (
        <p className="combo-info">
          Will create <strong>{total}</strong> product{total > 1 ? 's' : ''}
          <button type="button" className="chip-action" disabled={groupErrors.length > 0} onClick={generate}>
            {combinations.length ? 'Regenerate' : 'Generate'} Variants
          </button>
        </p>
      )}
      {exceeded && (
        <div className="variant-error-text">
          Too many combinations ({total}). Please keep it to {MAX_VARIANT_COMBINATIONS} or fewer —
          remove some values, or split this into separate products.
        </div>
      )}

      {combinations.length > 0 && (
        <div className="combo-table">
          <div className="combo-table-head">
            <span>Variant</span><span>SKU</span><span>Purchase ₹</span><span>Selling ₹</span>
            <span>MRP ₹</span><span>Stock</span><span>Active</span><span>Track Stock</span><span>Image</span><span></span>
          </div>
          {combinations.map(c => (
            <div key={c.key} className={`combo-row${c.enabled ? '' : ' combo-row-disabled'}`}>
              <div className="combo-field">
                <span className="combo-field-label">Variant</span>
                <span className="combo-row-label">
                  {Object.values(c.attrs).join(' · ')}
                  {c.existing && <span className="combo-row-existing-badge">Existing</span>}
                </span>
              </div>
              <div className="combo-field">
                <span className="combo-field-label">SKU</span>
                <input type="text" value={c.sku} onChange={e => updateCombo(c.key, { sku: e.target.value })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Purchase ₹</span>
                <input type="number" min="0" value={c.purchasePrice} onChange={e => updateCombo(c.key, { purchasePrice: e.target.value })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Selling ₹</span>
                <input type="number" min="0" value={c.sellingPrice} onChange={e => updateCombo(c.key, { sellingPrice: e.target.value })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">MRP ₹</span>
                <input type="number" min="0" value={c.mrp} onChange={e => updateCombo(c.key, { mrp: e.target.value })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Stock</span>
                <input type="number" min="0" value={c.stockQty} onChange={e => updateCombo(c.key, { stockQty: e.target.value })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Active</span>
                <input type="checkbox" checked={c.active} onChange={e => updateCombo(c.key, { active: e.target.checked })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Track Stock</span>
                <input type="checkbox" checked={c.trackStock} onChange={e => updateCombo(c.key, { trackStock: e.target.checked })} />
              </div>
              <div className="combo-field">
                <span className="combo-field-label">Image</span>
                {c.imageSlot?.preview ? (
                  <div className="variant-img-preview" style={{ width: 36, height: 36 }}>
                    <img src={c.imageSlot.preview} alt="" style={{ width: 36, height: 36 }} />
                    <button type="button" className="variant-img-remove" onClick={() => updateCombo(c.key, { imageSlot: null })}>✕</button>
                  </div>
                ) : (
                  <label className="variant-img-upload" style={{ width: 36, height: 36, fontSize: 16 }}>＋
                    <input type="file" accept="image/*" style={{ display: 'none' }}
                      onChange={e => { const f = e.target.files?.[0]; if (f) updateCombo(c.key, { imageSlot: { file: f, preview: URL.createObjectURL(f) } }); }} />
                  </label>
                )}
              </div>
              <div className="combo-field">
                <span className="combo-field-label">{c.enabled ? 'Disable' : 'Enable'}</span>
                <button type="button" className="variant-remove-btn"
                  title={c.enabled ? 'Exclude this combination from being saved' : 'Include this combination'}
                  onClick={() => updateCombo(c.key, { enabled: !c.enabled })}>{c.enabled ? '✕' : '↺'}</button>
              </div>
            </div>
          ))}
          <div className="combo-table-bulk">
            <span>Apply first row's value to all:</span>
            <button type="button" className="chip-action" onClick={() => applyToAll('purchasePrice')}>Purchase price</button>
            <button type="button" className="chip-action" onClick={() => applyToAll('sellingPrice')}>Selling price</button>
            <button type="button" className="chip-action" onClick={() => applyToAll('mrp')}>MRP</button>
            <button type="button" className="chip-action" onClick={() => applyToAll('stockQty')}>Stock</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Shared animated login slider ── */
function LoginSlider({ slides }) {
  const [active, setActive] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setActive(i => (i + 1) % slides.length), 3400);
    return () => clearInterval(t);
  }, [slides.length]);
  const s = slides[active];
  return (
    <div style={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',textAlign:'center',padding:'0 40px',gap:0}}>
      <div key={active} style={{animation:'lsSlideIn 0.5s ease forwards'}}>
        {s.art}
        <div style={{fontSize:22,fontWeight:800,color:'#fff',letterSpacing:'-0.4px',margin:'22px 0 10px'}}>{s.title}</div>
        <div style={{fontSize:14,color:'rgba(255,255,255,0.55)',lineHeight:1.65,maxWidth:300,margin:'0 auto'}}>{s.sub}</div>
      </div>
      <div style={{display:'flex',gap:8,marginTop:28}}>
        {slides.map((_,i) => (
          <button key={i} onClick={() => setActive(i)}
            style={{width:i===active?24:8,height:8,borderRadius:4,background:i===active?'#F5971E':'rgba(255,255,255,0.22)',border:'none',cursor:'pointer',transition:'all 0.35s',padding:0}} />
        ))}
      </div>
      <style>{`@keyframes lsSlideIn{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
      @keyframes lsCardIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
      @keyframes lsGlow{0%,100%{opacity:0.85}50%{opacity:1}}`}</style>
    </div>
  );
}

/* Slide illustration sets */
const SHOP_SLIDES = [
  {
    title: 'Instant POS Billing',
    sub: 'Generate professional invoices in seconds, accept cash, UPI & card.',
    art: (
      <svg viewBox="0 0 240 196" width="276" height="225">
        <rect x="60" y="8" width="120" height="178" rx="8" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.1)" strokeWidth="1"/>
        <rect x="60" y="8" width="120" height="36" rx="8" fill="#F5971E" opacity="0.88"/>
        <text x="120" y="31" textAnchor="middle" fill="#fff" fontSize="11" fontWeight="700" fontFamily="Arial">INVOICE #1042</text>
        {[['Kurti (2×)','₹2,598'],['Sandals (1×)','₹1,299'],['Dupatta (3×)','₹2,097']].map(([item,amt],i)=>(
          <g key={i}>
            <text x="72" y={60+i*20} fill="rgba(255,255,255,0.65)" fontSize="9" fontFamily="Arial">{item}</text>
            <text x="168" y={60+i*20} textAnchor="end" fill="rgba(255,255,255,0.65)" fontSize="9" fontFamily="Arial">{amt}</text>
            <line x1="72" y1={64+i*20} x2="168" y2={64+i*20} stroke="rgba(255,255,255,0.07)" strokeWidth="0.5"/>
          </g>
        ))}
        <line x1="64" y1="122" x2="176" y2="122" stroke="rgba(255,255,255,0.18)" strokeWidth="0.6" strokeDasharray="4,3"/>
        <text x="72" y="138" fill="rgba(255,255,255,0.45)" fontSize="9" fontFamily="Arial">Total</text>
        <text x="168" y="138" textAnchor="end" fill="#F5971E" fontSize="14" fontWeight="800" fontFamily="Arial">₹5,994</text>
        <rect x="78" y="150" width="84" height="26" rx="5" fill="rgba(34,197,94,0.12)" stroke="rgba(34,197,94,0.4)" strokeWidth="1.5"/>
        <text x="120" y="167" textAnchor="middle" fill="#22c55e" fontSize="11" fontWeight="700" fontFamily="Arial">✓ PAID</text>
      </svg>
    ),
  },
  {
    title: 'Smart Inventory',
    sub: 'Track every product in real time. Get alerts before you run out of stock.',
    art: (
      <svg viewBox="0 0 240 188" width="276" height="216">
        {[['👟',32],['👗',15],['💍',8],['📱',24],['🎒',41],['👠',6]].map(([em,stock],i)=>{
          const x=20+(i%3)*74, y=6+Math.floor(i/2)*88, low=stock<10;
          return (
            <g key={i}>
              <rect x={x} y={y} width="64" height="76" rx="7" fill="rgba(255,255,255,0.05)" stroke={low?'rgba(239,68,68,0.45)':'rgba(255,255,255,0.1)'} strokeWidth="1"/>
              <text x={x+32} y={y+30} textAnchor="middle" fontSize="20">{em}</text>
              <text x={x+32} y={y+48} textAnchor="middle" fill="rgba(255,255,255,0.6)" fontSize="8.5" fontFamily="Arial">Qty: {stock}</text>
              {low
                ? <><rect x={x+10} y={y+56} width="44" height="12" rx="3" fill="rgba(239,68,68,0.18)"/><text x={x+32} y={y+65} textAnchor="middle" fill="#f87171" fontSize="7.5" fontWeight="700" fontFamily="Arial">Low Stock!</text></>
                : <><rect x={x+10} y={y+58} width={(stock/45)*44} height="6" rx="3" fill="rgba(34,197,94,0.5)"/><rect x={x+10} y={y+58} width="44" height="6" rx="3" fill="rgba(255,255,255,0.06)"/></>
              }
            </g>
          );
        })}
      </svg>
    ),
  },
  {
    title: 'Your Online Store',
    sub: 'Launch your storefront online. Customers shop 24/7 from anywhere in India.',
    art: (
      <svg viewBox="0 0 240 196" width="276" height="225">
        <rect x="68" y="4" width="104" height="186" rx="16" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.14)" strokeWidth="1.5"/>
        <rect x="100" y="4" width="40" height="7" rx="3.5" fill="rgba(255,255,255,0.1)"/>
        <rect x="68" y="16" width="104" height="30" fill="#F5971E" opacity="0.85" style={{animation:'lsGlow 2.4s ease-in-out infinite'}}/>
        <text x="120" y="35" textAnchor="middle" fill="#fff" fontSize="10" fontWeight="700" fontFamily="Arial">🏪 My Store</text>
        {[['👟','₹2,499'],['👗','₹1,299'],['💍','₹4,999'],['🎒','₹1,999']].map(([em,pr],i)=>{
          const lx=i%2===0?72:126, ly=54+Math.floor(i/2)*66;
          return (
            <g key={i} style={{animation:'lsCardIn 0.5s ease both', animationDelay:`${0.15+i*0.1}s`}}>
              <rect x={lx} y={ly} width="42" height="56" rx="6" fill="rgba(255,255,255,0.04)" stroke="rgba(255,255,255,0.09)" strokeWidth="1"/>
              <text x={lx+21} y={ly+24} textAnchor="middle" fontSize="16">{em}</text>
              <text x={lx+21} y={ly+38} textAnchor="middle" fill="#F5971E" fontSize="8" fontWeight="700" fontFamily="Arial">{pr}</text>
              <rect x={lx+5} y={ly+42} width="32" height="9" rx="3" fill="rgba(245,151,30,0.7)"/>
              <text x={lx+21} y={ly+49.5} textAnchor="middle" fill="#fff" fontSize="6" fontWeight="700" fontFamily="Arial">Add to Cart</text>
            </g>
          );
        })}
      </svg>
    ),
  },
  {
    title: 'Sales Analytics',
    sub: 'See what\'s selling, track revenue and grow your business with data.',
    art: (
      <svg viewBox="0 0 240 196" width="276" height="225">
        <text x="20" y="24" fill="rgba(255,255,255,0.45)" fontSize="10" fontFamily="Arial">Monthly Revenue</text>
        <text x="20" y="50" fill="#fff" fontSize="24" fontWeight="900" fontFamily="Arial">₹1,24,500</text>
        <text x="148" y="50" fill="#22c55e" fontSize="12" fontWeight="700" fontFamily="Arial">↑ 23%</text>
        {[35,55,42,78,60,90,85].map((h,i)=>(
          <g key={i}>
            <rect x={18+i*31} y={162-h} width="22" height={h} rx="3" fill={i===6?'#F5971E':'rgba(245,151,30,0.32)'}/>
            <text x={29+i*31} y="178" textAnchor="middle" fill="rgba(255,255,255,0.35)" fontSize="8" fontFamily="Arial">{['J','F','M','A','M','J','J'][i]}</text>
          </g>
        ))}
        <line x1="14" y1="162" x2="226" y2="162" stroke="rgba(255,255,255,0.08)" strokeWidth="0.6"/>
      </svg>
    ),
  },
];

const ADMIN_SLIDES = [
  {
    title: 'All Tenants, One View',
    sub: 'Monitor every store across the platform — subscriptions, status and activity.',
    art: (
      <svg viewBox="0 0 240 196" width="240" height="196">
        {[['Kakli Sandal store','PRO','#16a34a'],['Priya Jewels','STARTER','#d97706'],['TechMart','TRIAL','#6366f1']].map(([name,plan,col],i)=>(
          <g key={i}>
            <rect x="14" y={10+i*60} width="212" height="50" rx="9" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.09)" strokeWidth="1"/>
            <circle cx="42" cy={35+i*60} r="15" fill={col+'22'} stroke={col} strokeWidth="1.5"/>
            <text x="42" y={40+i*60} textAnchor="middle" fontSize="13">🏪</text>
            <text x="66" y={31+i*60} fill="#fff" fontSize="11" fontWeight="700" fontFamily="Arial">{name}</text>
            <text x="66" y={47+i*60} fill="rgba(255,255,255,0.4)" fontSize="8.5" fontFamily="Arial">ACTIVE · theshopclaude.com</text>
            <rect x="174" y={27+i*60} width="40" height="16" rx="8" fill={col+'28'}/>
            <text x="194" y={38+i*60} textAnchor="middle" fill={col} fontSize="8" fontWeight="700" fontFamily="Arial">{plan}</text>
          </g>
        ))}
      </svg>
    ),
  },
  {
    title: 'Revenue Analytics',
    sub: 'Track subscription revenue, new signups and platform growth at a glance.',
    art: (
      <svg viewBox="0 0 240 196" width="240" height="196">
        <text x="20" y="24" fill="rgba(255,255,255,0.45)" fontSize="10" fontFamily="Arial">Platform Revenue</text>
        <text x="20" y="50" fill="#fff" fontSize="24" fontWeight="900" fontFamily="Arial">₹74,970</text>
        <text x="160" y="50" fill="#22c55e" fontSize="12" fontWeight="700" fontFamily="Arial">↑ 18%</text>
        {[20,38,30,55,42,68,62].map((h,i)=>(
          <g key={i}>
            <rect x={18+i*31} y={162-h} width="22" height={h} rx="3" fill={i===6?'#F5971E':'rgba(245,151,30,0.32)'}/>
            <text x={29+i*31} y="178" textAnchor="middle" fill="rgba(255,255,255,0.35)" fontSize="8" fontFamily="Arial">{['J','F','M','A','M','J','J'][i]}</text>
          </g>
        ))}
        <line x1="14" y1="162" x2="226" y2="162" stroke="rgba(255,255,255,0.08)" strokeWidth="0.6"/>
      </svg>
    ),
  },
  {
    title: 'Platform at a Glance',
    sub: 'Real-time stats across all stores — uptime, billing and store health.',
    art: (
      <svg viewBox="0 0 240 196" width="240" height="196">
        {[['50+','Active Stores','#F5971E'],['₹1Cr+','Monthly Revenue','#22c55e'],['10K+','Bills Generated','#6366f1'],['99.9%','Uptime SLA','#F5971E']].map(([v,l,col],i)=>{
          const x=i%2===0?14:128, y=6+Math.floor(i/2)*92;
          return (
            <g key={i}>
              <rect x={x} y={y} width="98" height="78" rx="10" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.09)" strokeWidth="1"/>
              <text x={x+49} y={y+44} textAnchor="middle" fill={col} fontSize="24" fontWeight="900" fontFamily="Arial">{v}</text>
              <text x={x+49} y={y+62} textAnchor="middle" fill="rgba(255,255,255,0.45)" fontSize="9" fontFamily="Arial">{l}</text>
            </g>
          );
        })}
      </svg>
    ),
  },
];

function Login({ onLogin }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [shopInfo, setShopInfo] = useState({ name: '', logoUrl: null });

  useEffect(() => {
    const sub = getSubdomain();
    fetch(`${API}/public/shop-info?subdomain=${sub}`)
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d) setShopInfo(d); })
      .catch(() => {});
  }, []);

  const displayName = shopInfo.name || getSubdomain().replace(/[-_]/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
  const logoSrc = shopInfo.logoUrl ? `${BACKEND}${shopInfo.logoUrl}` : '/logo.png';

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, subdomain: getSubdomain() })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status >= 500) {
          setError('Server error. Please try again in a moment.');
        } else {
          setError(data.error || 'Invalid email or password');
        }
        return;
      }
      onLogin(data.token);
    } catch {
      setError('Could not reach the server. Check your connection, or that the backend is running.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{minHeight:'100vh',display:'flex',margin:0,padding:0,fontFamily:'Inter,system-ui,sans-serif'}}>
      {/* ── Left: animated slider panel ── */}
      <div style={{flex:1,background:'linear-gradient(145deg,#1A0610 0%,#2D0B1A 55%,#3D0F22 100%)',display:'flex',flexDirection:'column',position:'relative',overflow:'hidden'}}>
        {/* Orbs */}
        <div style={{position:'absolute',width:480,height:480,borderRadius:'50%',background:'rgba(245,151,30,0.12)',filter:'blur(100px)',top:-140,right:-80,pointerEvents:'none'}} />
        <div style={{position:'absolute',width:280,height:280,borderRadius:'50%',background:'rgba(99,102,241,0.13)',filter:'blur(80px)',bottom:-70,left:-50,pointerEvents:'none'}} />
        {/* Grid decoration */}
        <svg style={{position:'absolute',bottom:0,right:0,opacity:0.05,pointerEvents:'none'}} width="300" height="300" viewBox="0 0 300 300">
          {[0,1,2,3,4,5,6,7].map(i=><g key={i}><line x1={i*40} y1="0" x2={i*40} y2="300" stroke="#fff" strokeWidth="1"/><line x1="0" y1={i*40} x2="300" y2={i*40} stroke="#fff" strokeWidth="1"/></g>)}
        </svg>

        {/* Brand header */}
        <div style={{display:'flex',alignItems:'center',gap:12,padding:'28px 36px',position:'relative',zIndex:1}}>
          {shopInfo.logoUrl
            ? <img src={logoSrc} alt="logo"
                style={{width:38,height:38,objectFit:'contain',borderRadius:9,background:'rgba(255,255,255,0.1)',padding:4,border:'1px solid rgba(255,255,255,0.15)'}}
                onError={e=>{e.currentTarget.onerror=null;e.currentTarget.style.display='none';}} />
            : <div style={{width:38,height:38,borderRadius:9,background:'rgba(245,151,30,0.18)',border:'1.5px solid rgba(245,151,30,0.35)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:18}}>🏪</div>
          }
          <span style={{fontSize:16,fontWeight:800,color:'#fff',letterSpacing:'-0.3px'}}>{displayName}</span>
        </div>

        {/* Slider */}
        <div style={{flex:1,position:'relative',zIndex:1}}>
          <LoginSlider slides={SHOP_SLIDES} />
        </div>
      </div>

      {/* ── Right: login form ── */}
      <div style={{width:460,background:'#fff',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'60px 52px'}}>
        <div style={{width:'100%',maxWidth:340}}>
          <div style={{marginBottom:32}}>
            <div style={{fontSize:26,fontWeight:800,color:'#0f172a',letterSpacing:'-0.5px',marginBottom:8}}>Welcome back</div>
            <div style={{fontSize:14,color:'#6b7280'}}>Sign in to manage your store</div>
          </div>
          <form onSubmit={handleSubmit}>
            <div style={{marginBottom:16}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:6}}>Email</label>
              <input type="email" placeholder="your@email.com" value={email}
                onChange={e=>{setEmail(e.target.value);setError('');}} autoFocus
                style={{display:'block',width:'100%',padding:'12px 14px',border:'1.5px solid #e5e7eb',borderRadius:10,fontSize:14,boxSizing:'border-box',outline:'none',color:'#111'}}
                onFocus={e=>e.target.style.borderColor='#F5971E'} onBlur={e=>e.target.style.borderColor='#e5e7eb'} />
            </div>
            <div style={{marginBottom:24}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:6}}>Password</label>
              <div style={{position:'relative'}}>
                <input type={showPw?'text':'password'} placeholder="••••••••" value={password}
                  onChange={e=>{setPassword(e.target.value);setError('');}}
                  style={{display:'block',width:'100%',padding:'12px 44px 12px 14px',border:'1.5px solid #e5e7eb',borderRadius:10,fontSize:14,boxSizing:'border-box',outline:'none',color:'#111'}}
                  onFocus={e=>e.target.style.borderColor='#F5971E'} onBlur={e=>e.target.style.borderColor='#e5e7eb'} />
                <button type="button" onClick={()=>setShowPw(p=>!p)}
                  style={{position:'absolute',right:12,top:'50%',transform:'translateY(-50%)',background:'none',border:'none',cursor:'pointer',fontSize:18,color:'#9ca3af',lineHeight:1,padding:0}}>
                  {showPw?'🙈':'👁️'}
                </button>
              </div>
            </div>
            {error && <div style={{marginBottom:16,padding:'10px 14px',background:'#fef2f2',border:'1px solid #fecaca',borderRadius:8,fontSize:13,color:'#dc2626',fontWeight:600}}>{error}</div>}
            <button type="submit" disabled={loading}
              style={{width:'100%',padding:'13px',background:'#F5971E',color:'#fff',border:'none',borderRadius:10,fontSize:15,fontWeight:700,cursor:loading?'not-allowed':'pointer',opacity:loading?0.7:1,letterSpacing:'0.2px'}}>
              {loading ? 'Signing in…' : 'Login →'}
            </button>
          </form>
          <div style={{marginTop:28,textAlign:'center',fontSize:12,color:'#9ca3af'}}>
            Powered by <span style={{color:'var(--burgundy)',fontWeight:700}}>theshopclaude</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// Password-style input with a show/hide control (used for the Razorpay key secret).
function SecretInput({ value, onChange, placeholder }) {
  const [show, setShow] = useState(false);
  return (
    <div className="ss-secret">
      <input type={show ? 'text' : 'password'} value={value} onChange={e => onChange(e.target.value)}
        placeholder={placeholder} autoComplete="new-password" spellCheck={false} />
      <button type="button" onClick={() => setShow(v => !v)} aria-label={show ? 'Hide key secret' : 'Show key secret'}>
        {show ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}

// Dependency-free crop modal: drag to reposition, slider to zoom, locked aspect ratio.
// The visible frame is rendered at a fixed size that always matches the target aspect
// ratio, so it doubles as an exact live preview of what gets exported on confirm.
function ImageCropModal({ url, aspect, outputW, outputH, outputMime, ratioMsg, kind, onCancel, onConfirm }) {
  // Size the frame to fit the current viewport (matches .icm-box's max-width:94vw,
  // minus its padding) so drag/zoom math always lines up with what's rendered —
  // computed once at mount rather than tracked live, since resizing mid-crop is rare.
  const [{ frameW, frameH }] = useState(() => {
    const capW = kind === 'logo' ? 320 : 460;
    const available = Math.min(window.innerWidth * 0.94, 520) - 48;
    const w = Math.max(180, Math.min(capW, available));
    return { frameW: w, frameH: w / aspect };
  });
  const [natural, setNatural] = useState(null); // { w, h }
  const [scale, setScale] = useState(1);
  const [minScale, setMinScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const dragRef = useRef(null);

  const clampPos = (p, s, nat) => {
    if (!nat) return p;
    const dw = nat.w * s, dh = nat.h * s;
    const minX = Math.min(0, frameW - dw), minY = Math.min(0, frameH - dh);
    return { x: Math.min(0, Math.max(minX, p.x)), y: Math.min(0, Math.max(minY, p.y)) };
  };

  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const nat = { w: img.naturalWidth, h: img.naturalHeight };
      const cover = Math.max(frameW / nat.w, frameH / nat.h);
      setNatural(nat);
      setMinScale(cover);
      setScale(cover);
      setPos({ x: (frameW - nat.w * cover) / 2, y: (frameH - nat.h * cover) / 2 });
    };
    img.src = url;
    return () => { cancelled = true; };
  }, [url, frameW, frameH]);

  const onPointerDown = (e) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = { startX: e.clientX, startY: e.clientY, origin: pos };
  };
  const onPointerMove = (e) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPos(clampPos({ x: dragRef.current.origin.x + dx, y: dragRef.current.origin.y + dy }, scale, natural));
  };
  const endDrag = (e) => {
    dragRef.current = null;
    setDragging(false);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  };

  const onZoom = (e) => {
    const next = Number(e.target.value);
    setScale(next);
    setPos(p => clampPos(p, next, natural));
  };

  const confirm = () => {
    if (!natural) return;
    setExporting(true);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = outputW;
      canvas.height = outputH;
      const ctx = canvas.getContext('2d');
      const sx = -pos.x / scale, sy = -pos.y / scale;
      const sw = frameW / scale, sh = frameH / scale;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outputW, outputH);
      canvas.toBlob(blob => {
        setExporting(false);
        if (blob) onConfirm(blob);
      }, outputMime, 0.92);
    };
    img.src = url;
  };

  const dw = natural ? natural.w * scale : 0;
  const dh = natural ? natural.h * scale : 0;

  return (
    <div className="modal-overlay icm-overlay" onClick={onCancel}>
      <div className="modal-box icm-box" onClick={e => e.stopPropagation()}>
        <h3>{kind === 'banner' ? 'Crop your banner' : 'Crop your logo'}</h3>
        <p className="ss-hint icm-msg">{ratioMsg}</p>
        {natural ? (
          <>
            <div className={`icm-frame${dragging ? ' icm-dragging' : ''}`} style={{ width: frameW, height: frameH }}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerLeave={endDrag}>
              <img src={url} draggable={false} alt=""
                style={{ position: 'absolute', left: pos.x, top: pos.y, width: dw, height: dh, maxWidth: 'none' }} />
            </div>
            <div className="icm-zoom-row">
              <span aria-hidden="true">－</span>
              <input type="range" aria-label="Zoom" min={minScale} max={minScale * 4}
                step={Math.max((minScale * 4 - minScale) / 100, 0.0001)} value={scale} onChange={onZoom} />
              <span aria-hidden="true">＋</span>
            </div>
            <p className="icm-caption">Drag to reposition — the frame above is an exact live preview of what will be saved.</p>
          </>
        ) : (
          <div className="icm-loading">Loading image…</div>
        )}
        <div className="icm-foot">
          <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn-primary" onClick={confirm} disabled={!natural || exporting}>
            {exporting ? 'Processing…' : 'Apply crop'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Small outline icons used beside Shop Settings section headings.
function SSIcon({ name }) {
  const p = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
  switch (name) {
    case 'branding':
      return (<svg {...p}><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></svg>);
    case 'details':
      return (<svg {...p}><path d="M3 9l1.2-5h15.6L21 9" /><path d="M4 9v10h16V9" /><path d="M9 19v-5h6v5" /></svg>);
    case 'bank':
      return (<svg {...p}><path d="M3 10l9-6 9 6" /><path d="M5 10v9M9 10v9M15 10v9M19 10v9" /><path d="M3 21h18" /></svg>);
    case 'gst':
      return (<svg {...p}><path d="M6 2h12v20l-3-2-3 2-3-2-3 2z" /><circle cx="9.5" cy="9" r="1.2" /><circle cx="14.5" cy="14" r="1.2" /><path d="M9 15l6-6" /></svg>);
    case 'razorpay':
      return (<svg {...p}><rect x="2" y="5" width="20" height="14" rx="2.5" /><path d="M2 10h20" /><path d="M6 15h4" /></svg>);
    case 'orders':
      return (<svg {...p}><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></svg>);
    default:
      return null;
  }
}

// Small outline icons used inside row action menus (edit / print / delete / chevron).
function RowIcon({ name }) {
  const p = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' };
  switch (name) {
    case 'edit':
      return (<svg {...p}><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>);
    case 'print':
      return (<svg {...p}><path d="M6 9V3h12v6" /><rect x="4" y="9" width="16" height="7" rx="1" /><path d="M6 20h12v-5H6z" /></svg>);
    case 'trash':
      return (<svg {...p}><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v5M14 11v5" /></svg>);
    case 'cancel':
      return (<svg {...p}><circle cx="12" cy="12" r="10" /><line x1="8" y1="8" x2="16" y2="16" /></svg>);
    case 'kebab':
      return (<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" /></svg>);
    case 'chevron':
      return (<svg {...p}><polyline points="9 6 15 12 9 18" /></svg>);
    default:
      return null;
  }
}

// Compact "⋮" action menu used on Inventory rows — renders via a portal so it's never
// clipped by the table's horizontal-scroll wrapper. Flips above the button when there
// isn't enough room below, re-measuring on scroll/resize so it never drifts off target.
const ROW_MENU_WIDTH = 200;
const ROW_MENU_GAP = 6;

function RowActionMenu({ id, openId, setOpenId, items }) {
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const [pos, setPos] = useState(null);
  const isOpen = openId === id;

  const computePos = () => {
    if (!btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const menuH = menuRef.current?.offsetHeight ?? (items.length * 46 + 16);
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const placement = (spaceBelow < menuH + ROW_MENU_GAP && spaceAbove > spaceBelow) ? 'up' : 'down';
    const top = placement === 'up'
      ? Math.max(8, r.top - menuH - ROW_MENU_GAP)
      : r.bottom + ROW_MENU_GAP;
    const left = Math.max(8, Math.min(r.right - ROW_MENU_WIDTH, window.innerWidth - ROW_MENU_WIDTH - 8));
    setPos({ top, left, placement });
  };

  const toggle = (e) => {
    e.stopPropagation();
    if (isOpen) { setOpenId(null); return; }
    computePos();
    setOpenId(id);
  };

  // Re-measure once the menu has actually mounted (real height, not the estimate),
  // then keep it pinned to the button through scrolling/resizing, and support Escape.
  useLayoutEffect(() => {
    if (isOpen) computePos();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const reposition = () => computePos();
    const onKeyDown = (e) => { if (e.key === 'Escape') setOpenId(null); };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen]);

  return (
    <>
      <button type="button" ref={btnRef} className="inv-action-btn" onClick={toggle}
        aria-label="Row actions" aria-haspopup="menu" aria-expanded={isOpen}>
        <RowIcon name="kebab" />
      </button>
      {isOpen && pos && createPortal(
        <div ref={menuRef} className={`inv-action-menu inv-action-menu-${pos.placement}`}
          style={{ top: pos.top, left: pos.left, width: ROW_MENU_WIDTH }} onClick={e => e.stopPropagation()}>
          {items.map((it, i) => (
            <button key={i} type="button" className={`inv-action-item inv-action-item--${it.icon}`}
              onClick={() => { setOpenId(null); it.onClick(); }}>
              <RowIcon name={it.icon} />{it.label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}

function fmt(val) {
  const n = Number(val);
  return isNaN(n) ? '0.00' : n.toFixed(2);
}

// Every store in this app operates in Indian time, and bill timestamps are stored/transmitted
// as UTC — so "today" must be resolved in Asia/Kolkata, not the browser's local timezone or raw
// UTC (new Date().toISOString() flips to the previous day for the first ~5.5 hours of each IST
// day). en-CA happens to format as YYYY-MM-DD, which sorts/compares the same as an ISO date.
function istDateStr(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
function billDateObj(rawDate) {
  return rawDate ? new Date(rawDate.endsWith('Z') ? rawDate : rawDate + 'Z') : null;
}

// Exports rows to a CSV file (opens directly in Excel/Sheets — no extra library needed).
// columns: [{ label, key }] where key is a field name or a (row) => value function.
function exportToCsv(filename, rows, columns) {
  const escape = (val) => {
    const s = val === null || val === undefined ? '' : String(val);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.map(c => escape(c.label)).join(',');
  const lines = rows.map((row, i) => columns.map(c => escape(typeof c.key === 'function' ? c.key(row, i) : row[c.key])).join(','));
  const csv = [header, ...lines].join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function printBillReceipt(bill, shopName = 'GOSUAS', shopInfo = {}) {
  // Use hidden iframe (same origin) so Chrome remembers the last printer selection
  let iframe = document.getElementById('__receipt_print_frame__');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = '__receipt_print_frame__';
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;top:0;left:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);
  }

  const rawDate = bill.billDate;
  const billDateObj = rawDate
    ? new Date(rawDate.endsWith('Z') ? rawDate : rawDate + 'Z')
    : new Date();
  const date = billDateObj.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
  const itemRows = (bill.items || []).map(item => `
    <tr>
      <td>${item.productName || '-'}</td>
      <td style="text-align:center">${item.quantity || 0}</td>
      <td style="text-align:right">₹${fmt(item.unitPrice)}</td>
      <td style="text-align:right">₹${fmt(item.lineTotal)}</td>
    </tr>`).join('');

  const doc = iframe.contentDocument || iframe.contentWindow.document;
  doc.open();
  doc.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Receipt - ${bill.billNo || 'N/A'}</title>
  <style>
    @page { size: 80mm auto; margin: 4mm 4mm 8mm 4mm; }
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family: 'Courier New', monospace; font-size: 13px; font-weight: bold; width: 72mm; color: #000; }
    h2 { text-align:center; font-size:22px; letter-spacing:3px; font-weight:900; margin-bottom:1mm; }
    .shop-phone { text-align:center; font-size:14px; font-weight:bold; margin:1mm 0 0.5mm; }
    .shop-addr  { text-align:center; font-size:12px; font-weight:bold; margin-bottom:2mm; }
    .sub { text-align:center; font-size:12px; font-weight:bold; margin-bottom:2mm; }
    .dash { border:none; border-top:1px dashed #000; margin:2mm 0; }
    .info-row { display:flex; justify-content:space-between; margin:1.5mm 0; font-size:12px; font-weight:bold; }
    .info-row span:first-child { flex-shrink:0; margin-right:2mm; }
    .info-row span:last-child { text-align:right; }
    table { width:100%; border-collapse:collapse; margin:1mm 0; font-size:12px; font-weight:bold; }
    th { border-bottom:1px solid #000; padding:1.5mm 0; text-align:left; font-size:12px; font-weight:900; }
    th:nth-child(2),th:nth-child(3),th:nth-child(4) { text-align:right; }
    td { padding:1.5mm 0; vertical-align:top; word-break:break-word; font-weight:bold; }
    td:nth-child(2),td:nth-child(3),td:nth-child(4) { text-align:right; white-space:nowrap; }
    td:first-child { padding-right:2mm; }
    .total-row { display:flex; justify-content:space-between; font-size:13px; font-weight:bold; padding:1mm 0; }
    .grand { display:flex; justify-content:space-between; font-weight:900; font-size:16px; border-top:2px solid #000; padding-top:2mm; margin-top:1mm; }
    .status { text-align:center; font-size:14px; font-weight:900; letter-spacing:2px; margin:2mm 0; }
    .footer { text-align:center; font-size:12px; font-weight:bold; margin-top:3mm; line-height:2; }
  </style>
</head>
<body>
  <h2>${shopName}</h2>
  ${shopInfo.phone ? `<p class="shop-phone">📞 ${shopInfo.phone}</p>` : ''}
  ${shopInfo.address ? `<p class="shop-addr">${shopInfo.address.replace(/\n/g,'<br>')}</p>` : ''}
  <p class="sub">Tax Invoice / Receipt</p>
  <div class="dash"></div>
  <div class="info-row"><span>Bill No:</span><span>${bill.billNo || 'N/A'}</span></div>
  <div class="info-row"><span>Date:</span><span>${date}</span></div>
  <div class="info-row"><span>Customer:</span><span>${bill.customerName || 'Walk-in'}</span></div>
  ${bill.paymentMode === 'SPLIT' && bill.payments && bill.payments.length > 0
    ? `<div class="info-row"><span>Payment:</span><span>Split</span></div>` +
      bill.payments.map(p => `<div class="info-row" style="font-size:11px;padding-left:10px"><span>${p.method}</span><span>₹${fmt(p.amount)}</span></div>`).join('')
    : `<div class="info-row"><span>Payment:</span><span>${bill.paymentMode || 'CASH'}</span></div>`}
  <div class="dash"></div>
  <table>
    <thead>
      <tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amt</th></tr>
    </thead>
    <tbody>
      ${itemRows || '<tr><td colspan="4" style="text-align:center;padding:2mm 0;">No items</td></tr>'}
    </tbody>
  </table>
  <div class="dash"></div>
  <div class="total-row"><span>Sub Total</span><span>₹${fmt(bill.subTotal)}</span></div>
  ${Number(bill.discountAmount) > 0 ? `<div class="total-row"><span>Discount</span><span>- ₹${fmt(bill.discountAmount)}</span></div>` : ''}
  ${Number(bill.totalGst) > 0 ? `
  <div class="total-row" style="font-size:11px;color:#555"><span>Taxable Value</span><span>₹${fmt(bill.taxableAmount)}</span></div>
  ${Number(bill.cgst) > 0 ? `<div class="total-row" style="font-size:11px;color:#555"><span>CGST</span><span>₹${fmt(bill.cgst)}</span></div>` : ''}
  ${Number(bill.sgst) > 0 ? `<div class="total-row" style="font-size:11px;color:#555"><span>SGST</span><span>₹${fmt(bill.sgst)}</span></div>` : ''}
  ${Number(bill.igst) > 0 ? `<div class="total-row" style="font-size:11px;color:#555"><span>IGST</span><span>₹${fmt(bill.igst)}</span></div>` : ''}
  <div class="total-row" style="font-size:11px;color:#555"><span>Total GST</span><span>₹${fmt(bill.totalGst)}</span></div>` : ''}
  <div class="grand"><span>TOTAL</span><span>₹${fmt(bill.grandTotal)}</span></div>
  <div class="dash"></div>
  <p class="status">★ ${bill.paymentStatus || 'PAID'} ★</p>
  <p class="footer">Thank you for shopping!<br>Visit us again 🙏</p>
</body>
</html>`);
  doc.close();

  // Print from same-origin iframe — Chrome will remember the last printer
  setTimeout(() => { iframe.contentWindow.print(); }, 400);
}

function printRentalReceipt(rental, shopName = 'GOSUAS') {
  let iframe = document.getElementById('__rental_receipt_print_frame__');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = '__rental_receipt_print_frame__';
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;top:0;left:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);
  }

  const rawDate = rental.rentedAt;
  const dateObj = rawDate ? new Date(rawDate.endsWith('Z') ? rawDate : rawDate + 'Z') : new Date();
  const date = dateObj.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
  const bookingWindow = rental.bookingDate
    ? (rental.bookingEndDate && rental.bookingEndDate !== rental.bookingDate
        ? `${rental.bookingDate} to ${rental.bookingEndDate}` : rental.bookingDate)
    : '-';
  const advance = Number(rental.advanceAmount || 0);
  const deposit = Number(rental.depositAmount || 0);
  const rent = Number(rental.rentAmount || 0);
  const total = Number(rental.totalAmount != null ? rental.totalAmount : advance + deposit + rent);

  const doc = iframe.contentDocument || iframe.contentWindow.document;
  doc.open();
  doc.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Rental Receipt - ${rental.rentalNo || 'N/A'}</title>
  <style>
    @page { size: 80mm auto; margin: 4mm 4mm 8mm 4mm; }
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family: 'Courier New', monospace; font-size: 13px; font-weight: bold; width: 72mm; color: #000; }
    h2 { text-align:center; font-size:22px; letter-spacing:3px; font-weight:900; margin-bottom:1mm; }
    .sub { text-align:center; font-size:12px; font-weight:bold; margin-bottom:2mm; }
    .dash { border:none; border-top:1px dashed #000; margin:2mm 0; }
    .info-row { display:flex; justify-content:space-between; margin:1.5mm 0; font-size:12px; font-weight:bold; }
    .info-row span:first-child { flex-shrink:0; margin-right:2mm; }
    .info-row span:last-child { text-align:right; }
    .total-row { display:flex; justify-content:space-between; font-size:13px; font-weight:bold; padding:1mm 0; }
    .grand { display:flex; justify-content:space-between; font-weight:900; font-size:16px; border-top:2px solid #000; padding-top:2mm; margin-top:1mm; }
    .status { text-align:center; font-size:14px; font-weight:900; letter-spacing:2px; margin:2mm 0; }
    .footer { text-align:center; font-size:12px; font-weight:bold; margin-top:3mm; line-height:2; }
  </style>
</head>
<body>
  <h2>${shopName}</h2>
  <p class="sub">Rental Receipt</p>
  <div class="dash"></div>
  <div class="info-row"><span>Rental No:</span><span>${rental.rentalNo || 'N/A'}</span></div>
  <div class="info-row"><span>Date:</span><span>${date}</span></div>
  <div class="info-row"><span>Customer:</span><span>${rental.customerName || 'Walk-in'}</span></div>
  ${rental.customerMobile ? `<div class="info-row"><span>Mobile:</span><span>${rental.customerMobile}</span></div>` : ''}
  <div class="dash"></div>
  <div class="info-row"><span>Product:</span><span>${rental.productName || '-'}</span></div>
  <div class="info-row"><span>Qty:</span><span>${rental.quantity || 1}</span></div>
  <div class="info-row"><span>Booking:</span><span>${bookingWindow}</span></div>
  <div class="dash"></div>
  ${advance > 0 ? `<div class="total-row"><span>Advance</span><span>₹${fmt(advance)}</span></div>` : ''}
  <div class="total-row"><span>Deposit Amount</span><span>₹${fmt(deposit)}</span></div>
  <div class="total-row"><span>Rental Amount</span><span>₹${fmt(rent)}</span></div>
  <div class="grand"><span>TOTAL</span><span>₹${fmt(total)}</span></div>
  <div class="dash"></div>
  <p class="status">★ ${rental.status || 'RENTED'} ★</p>
  <p class="footer">Deposit refundable on return of item in good condition.<br>Thank you!</p>
</body>
</html>`);
  doc.close();

  setTimeout(() => { iframe.contentWindow.print(); }, 400);
}

function printRentalReturnReceipt(rental, shopName = 'GOSUAS') {
  let iframe = document.getElementById('__rental_return_print_frame__');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = '__rental_return_print_frame__';
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;top:0;left:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);
  }

  const rawDate = rental.returnedAt;
  const dateObj = rawDate ? new Date(rawDate.endsWith('Z') ? rawDate : rawDate + 'Z') : new Date();
  const date = dateObj.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
  const deposit = Number(rental.depositAmount || 0);
  const deduction = Number(rental.deductionAmount || 0);
  const refund = Number(rental.refundAmount != null ? rental.refundAmount : deposit - deduction);

  const doc = iframe.contentDocument || iframe.contentWindow.document;
  doc.open();
  doc.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Return Receipt - ${rental.rentalNo || 'N/A'}</title>
  <style>
    @page { size: 80mm auto; margin: 4mm 4mm 8mm 4mm; }
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family: 'Courier New', monospace; font-size: 13px; font-weight: bold; width: 72mm; color: #000; }
    h2 { text-align:center; font-size:22px; letter-spacing:3px; font-weight:900; margin-bottom:1mm; }
    .sub { text-align:center; font-size:12px; font-weight:bold; margin-bottom:2mm; }
    .dash { border:none; border-top:1px dashed #000; margin:2mm 0; }
    .info-row { display:flex; justify-content:space-between; margin:1.5mm 0; font-size:12px; font-weight:bold; }
    .info-row span:first-child { flex-shrink:0; margin-right:2mm; }
    .info-row span:last-child { text-align:right; }
    .total-row { display:flex; justify-content:space-between; font-size:13px; font-weight:bold; padding:1mm 0; }
    .grand { display:flex; justify-content:space-between; font-weight:900; font-size:16px; border-top:2px solid #000; padding-top:2mm; margin-top:1mm; }
    .footer { text-align:center; font-size:12px; font-weight:bold; margin-top:3mm; line-height:2; }
  </style>
</head>
<body>
  <h2>${shopName}</h2>
  <p class="sub">Rental Return / Deposit Refund</p>
  <div class="dash"></div>
  <div class="info-row"><span>Rental No:</span><span>${rental.rentalNo || 'N/A'}</span></div>
  <div class="info-row"><span>Return Date:</span><span>${date}</span></div>
  <div class="info-row"><span>Customer:</span><span>${rental.customerName || 'Walk-in'}</span></div>
  <div class="info-row"><span>Product:</span><span>${rental.productName || '-'}</span></div>
  <div class="dash"></div>
  <div class="total-row"><span>Deposit Collected</span><span>₹${fmt(deposit)}</span></div>
  ${deduction > 0 ? `<div class="total-row"><span>Damage Deduction</span><span>- ₹${fmt(deduction)}</span></div>` : ''}
  <div class="grand"><span>REFUNDED</span><span>₹${fmt(refund)}</span></div>
  <div class="dash"></div>
  ${rental.returnNotes ? `<p class="footer">Note: ${rental.returnNotes}</p>` : ''}
  <p class="footer">Thank you!</p>
</body>
</html>`);
  doc.close();

  setTimeout(() => { iframe.contentWindow.print(); }, 400);
}

// Inner HTML for one label cell of a grid sticker type (four-row / three-row / two-row).
// Shared by single-product and bulk printing so multiple products' cells can pack into the same physical rows.
// All dimensions are driven by LABEL_CONFIG so there is only one source of truth.
function buildLabelCellHTML(product, stickerType, shopName = 'GOSUAS') {
  const cfg = LABEL_CONFIG[stickerType];
  if (!cfg || !cfg.isGrid) return '';
  const { cellW, cellH, barcodeW, barcodeH, padV, padH, itemGap } = cfg;
  const name    = product.name || '';
  const sku     = product.sku  || '';
  const barUrl  = product.barcode
    ? `${API}/barcodes/${product.barcode}`
    : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const details = variantLabel(product);
  const F = 'font-family:Arial,sans-serif;font-weight:600;color:#000;';
  const p = product.productType === 'RENTAL'
    ? Number(product.depositAmount || 0) + Number(product.rentAmount || 0)
    : Number(product.sellingPrice);
  const priceStr = p % 1 === 0 ? String(Math.round(p)) : p.toFixed(2);
  const base = `width:${cellW};height:${cellH};padding:${padV} ${padH};display:flex;flex-direction:column;gap:${itemGap};justify-content:flex-start;box-sizing:border-box;overflow:hidden;`;

  if (stickerType === 'four-row') {
    return `
    <div style="${base}border-right:0.3mm solid #ddd;">
      <div style="${F}font-size:5.5pt;line-height:1;flex-shrink:0;">${shopName}</div>
      <div style="${F}font-size:4.5pt;line-height:1;overflow:hidden;white-space:nowrap;flex-shrink:0;">${name}${details ? ' '+details : ''}</div>
      <img src="${barUrl}" style="width:${barcodeW};height:${barcodeH};object-fit:contain;object-position:left;display:block;flex-shrink:0;">
      <div style="${F}font-size:5.5pt;line-height:1;flex-shrink:0;">${sku}</div>
      <div style="${F}font-size:5.5pt;line-height:1;flex-shrink:0;">RS: ${priceStr}/-</div>
    </div>`;
  }
  if (stickerType === 'three-row') {
    return `
    <div style="${base}">
      <div style="${F}font-size:6pt;line-height:1;flex-shrink:0;">${shopName}</div>
      <img src="${barUrl}" style="width:${barcodeW};height:${barcodeH};object-fit:contain;object-position:left;display:block;flex-shrink:0;">
      <div style="${F}font-size:5pt;line-height:1;flex-shrink:0;">${sku}</div>
      <div style="${F}font-size:5.5pt;line-height:1.1;overflow:hidden;white-space:nowrap;flex-shrink:0;">${name}${details ? ' '+details : ''}</div>
      <div style="${F}font-size:8pt;line-height:1;flex-shrink:0;">RS: ${priceStr}/-</div>
    </div>`;
  }
  if (stickerType === 'two-row') {
    return `
    <div style="${base}border-right:0.3mm solid #ddd;">
      <div style="${F}font-size:7pt;line-height:1;flex-shrink:0;">${shopName}</div>
      <img src="${barUrl}" style="width:${barcodeW};height:${barcodeH};object-fit:contain;object-position:left;display:block;flex-shrink:0;">
      <div style="${F}font-size:6pt;line-height:1;flex-shrink:0;">${sku}</div>
      <div style="${F}font-size:6pt;line-height:1.1;overflow:hidden;white-space:nowrap;flex-shrink:0;">${name}${details ? ' '+details : ''}</div>
      <div style="${F}font-size:9pt;line-height:1;flex-shrink:0;">RS: ${priceStr}/-</div>
    </div>`;
  }
  return '';
}

// Full standalone label (butterfly / single-row) — one label = one physical page, never shared across products.
// All dimensions are driven by LABEL_CONFIG so there is only one source of truth.
function buildFullLabelHTML(product, stickerType, shopName = 'GOSUAS') {
  const cfg = LABEL_CONFIG[stickerType];
  if (!cfg || cfg.isGrid) return '';
  const { pageW, pageH, barcodeW, barcodeH, padV, padH } = cfg;
  const name    = product.name || '';
  const sku     = product.sku  || '';
  const barUrl  = product.barcode
    ? `${API}/barcodes/${product.barcode}`
    : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const details = variantLabel(product);
  const F = 'font-family:Arial,sans-serif;font-weight:600;color:#000;';
  const p = product.productType === 'RENTAL'
    ? Number(product.depositAmount || 0) + Number(product.rentAmount || 0)
    : Number(product.sellingPrice);
  const priceStr = p % 1 === 0 ? String(Math.round(p)) : p.toFixed(2);

  if (stickerType === 'butterfly') {
    // Butterfly: two wings on one 75×24mm label, separated by a centre fold zone.
    // Each wing is 22mm wide; 4.5mm left spacer + wing + 26.5mm fold gap + wing = 75mm.
    const wingW = '22mm';
    const butterflyWing = `
      <div style="width:${wingW};height:${pageH};padding:1.5mm 1mm 0.8mm;display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;">
        <div style="${F}font-size:6pt;line-height:1;flex-shrink:0;">${shopName}</div>
        <div style="height:0.5mm;flex-shrink:0;"></div>
        <img src="${barUrl}" style="width:${barcodeW};height:${barcodeH};object-fit:contain;object-position:left;display:block;flex-shrink:0;">
        <div style="height:0.5mm;flex-shrink:0;"></div>
        <div style="${F}font-size:5pt;line-height:1;flex-shrink:0;">${sku}</div>
        <div style="height:2mm;flex-shrink:0;"></div>
        <div style="${F}font-size:6pt;line-height:1.1;flex-shrink:0;overflow:hidden;white-space:nowrap;">${name}${details ? ' '+details : ''}</div>
        <div style="height:0.5mm;flex-shrink:0;"></div>
        <div style="${F}font-size:10pt;line-height:1;flex-shrink:0;">RS: ${priceStr}/-</div>
      </div>`;
    return `
      <div class="label" style="width:${pageW};height:${pageH};display:flex;flex-direction:row;box-sizing:border-box;overflow:hidden;">
        <div style="width:4.5mm;flex-shrink:0;"></div>
        ${butterflyWing}
        <div style="width:26.5mm;height:${pageH};flex-shrink:0;"></div>
        ${butterflyWing}
      </div>`;
  }
  // single-row
  return `
      <div class="label" style="width:${pageW};height:${pageH};padding:${padV} ${padH};display:flex;align-items:center;gap:2mm;border:0.3mm solid #bbb;box-sizing:border-box;overflow:hidden;">
        <img src="${barUrl}" style="width:${barcodeW};height:${barcodeH};object-fit:contain;object-position:left;flex-shrink:0;display:block;">
        <div style="display:flex;flex-direction:column;gap:0.4mm;overflow:hidden;">
          <span style="${F}font-size:5pt;line-height:1;white-space:nowrap;overflow:hidden;">${shopName}</span>
          <span style="${F}font-size:5pt;line-height:1;white-space:nowrap;overflow:hidden;">${sku}</span>
          <span style="${F}font-size:5pt;line-height:1;white-space:nowrap;overflow:hidden;">${name}${details ? ' '+details : ''}</span>
          <span style="${F}font-size:7pt;line-height:1;">RS: ${priceStr}/-</span>
        </div>
      </div>`;
}

// Packs a flat list of already-built cell HTML into grid rows using LABEL_CONFIG.
// All dimensions come from config — no magic numbers, no stretch-percentage hacks.
// Fixed mm cell widths prevent the progressive alignment drift that percentage widths cause.
function buildGridRowsHTML(cellsHTML, stickerType) {
  const cfg = LABEL_CONFIG[stickerType];
  if (!cfg || !cfg.isGrid) return { html: '', pageW: '0mm', pageH: '0mm' };
  const { cols, cellW, cellH, offsetLeft, gapH, pageW, pageH } = cfg;

  let html = '';
  const rows = Math.ceil(cellsHTML.length / cols);
  for (let r = 0; r < rows; r++) {
    const pb = r < rows - 1 ? 'always' : 'auto';
    const rowParts = [
      `font-size:0`, `white-space:nowrap`, `height:${cellH}`, `overflow:hidden`,
      `page-break-after:${pb}`, `break-after:${pb === 'always' ? 'page' : 'auto'}`,
      offsetLeft !== '0mm' ? `margin-left:${offsetLeft}` : null,
    ].filter(Boolean).join(';') + ';';
    html += `<div class="label" style="${rowParts}">`;
    for (let c = 0; c < cols; c++) {
      if (c > 0 && gapH !== '0mm') {
        html += `<div style="display:inline-block;vertical-align:top;width:${gapH};height:${cellH};"></div>`;
      }
      const idx = r * cols + c;
      html += `<div style="display:inline-block;vertical-align:top;width:${cellW};height:${cellH};overflow:hidden;box-sizing:border-box;">`;
      html += idx < cellsHTML.length ? cellsHTML[idx] : '';
      html += `</div>`;
    }
    html += `</div>`;
  }
  return { html, pageW, pageH };
}

function buildProductLabels(product, stickerType, qty, shopName = 'GOSUAS') {
  const sticker = STICKER_TYPES.find(s => s.id === stickerType);
  const cfg = LABEL_CONFIG[stickerType];
  if (!sticker || !cfg) return { labelsHTML: '', stickerType, sticker: null };

  let labelsHTML;
  if (cfg.isGrid) {
    const cellHTML = buildLabelCellHTML(product, stickerType, shopName);
    labelsHTML = buildGridRowsHTML(Array.from({length: qty}, () => cellHTML), stickerType).html;
  } else {
    const labelHTML = buildFullLabelHTML(product, stickerType, shopName);
    labelsHTML = Array.from({length: qty}, (_, i) =>
      `<div style="page-break-after:${i < qty - 1 ? 'always' : 'auto'};">${labelHTML}</div>`
    ).join('');
  }
  return { labelsHTML, stickerType, sticker };
}

// Opens a hidden iframe and triggers the browser print dialog.
// stickerType is used to look up @page dimensions from LABEL_CONFIG so there is
// one source of truth and no fragile pageW string comparisons.
function openPrintWindow(labelsHTML, stickerType, title, totalQty) {
  const cfg = LABEL_CONFIG[stickerType] || {};
  const pageW = cfg.pageW || '50mm';
  const pageH = cfg.pageH || '15mm';

  // Reuse hidden iframe so Chrome remembers printer settings across prints
  let iframe = document.getElementById('__label_print_frame__');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = '__label_print_frame__';
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;top:0;left:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);
  }
  const labelDoc = iframe.contentDocument || iframe.contentWindow.document;
  labelDoc.open();
  labelDoc.write(`<!DOCTYPE html>
<html><head>
  <meta charset="UTF-8">
  <title>${title}</title>
  <style>
    @page { size: ${pageW} ${pageH}; margin: 0mm; }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: Arial, sans-serif; background: #fff; margin: 0; }
    .label { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .labels-wrap { padding: 0; gap: 0; display: block; }
  </style>
</head>
<body>
  <div class="labels-wrap">${labelsHTML}</div>
</body></html>`);
  labelDoc.close();

  // Wait for every barcode <img> inside the iframe to finish loading (or fail)
  // before triggering print.  A fixed delay is unreliable — a cold JVM or multiple
  // labels can easily exceed 600 ms and print blank/broken barcodes.
  const imgs = Array.from(labelDoc.querySelectorAll('img'));
  let remaining = imgs.length;
  let printFired = false;

  const doPrint = () => {
    if (printFired) return;
    printFired = true;
    try { iframe.contentWindow.print(); }
    catch (e) { console.error('[ShopClaude] label print error:', e); }
  };

  if (!remaining) {
    // No images — fire immediately (small tick so the DOM fully settles)
    setTimeout(doPrint, 50);
  } else {
    // Give up waiting and print anyway after 8 s (handles very slow networks /
    // unreachable backends — at least the text content will print)
    const fallback = setTimeout(doPrint, 8000);
    const onDone = () => { if (--remaining <= 0) { clearTimeout(fallback); doPrint(); } };
    imgs.forEach(img => {
      if (img.complete) {
        onDone(); // already cached / failed synchronously
      } else {
        img.addEventListener('load',  onDone, { once: true });
        img.addEventListener('error', onDone, { once: true });
      }
    });
  }
}

// Four-row is the tightest layout (4×20mm columns) — any drift in the printer driver's
// selected paper stock shows up as rotated/skipped columns, since browsers can't force the
// OS driver to switch stock automatically. Confirm it's set right before every four-row job.
function confirmFourRowStock() {
  return window.confirm(
    'Before printing, confirm in the printer driver (Printing Preferences → Page Setup):\n\n' +
    '  Stock: Row Label (3.15in × 0.59in)\n' +
    '  Orientation: Portrait, 0°\n\n' +
    'Continue with print?'
  );
}

function printLabels(product, stickerType, qty, shopName) {
  const { labelsHTML, sticker } = buildProductLabels(product, stickerType, qty, shopName);
  if (!sticker) return;
  openPrintWindow(labelsHTML, stickerType,
    `Print — ${qty} label${qty !== 1 ? 's' : ''} (${sticker.label} ${sticker.size})`, qty);
}

function printBulkLabels(items, stickerType, shopName) {
  if (!items.length) return;
  const sticker = STICKER_TYPES.find(s => s.id === stickerType);
  const cfg = LABEL_CONFIG[stickerType];
  if (!sticker || !cfg) return;

  let allHTML = '';
  let totalQty = 0;

  if (cfg.isGrid) {
    // Pack every product's cells into one continuous stream of grid rows so bulk jobs
    // never leave a wasted blank row between products.
    const allCells = [];
    items.forEach(({ product, qty }) => {
      const cellHTML = buildLabelCellHTML(product, stickerType, shopName);
      for (let i = 0; i < qty; i++) allCells.push(cellHTML);
      totalQty += qty;
    });
    allHTML = buildGridRowsHTML(allCells, stickerType).html;
  } else {
    // butterfly / single-row: each label = its own page; concatenate in sequence.
    items.forEach(({ product, qty }, idx) => {
      const { labelsHTML } = buildProductLabels(product, stickerType, qty, shopName);
      const isLast = idx === items.length - 1;
      allHTML += `<div style="page-break-after:${isLast ? 'auto' : 'always'};">${labelsHTML}</div>`;
      totalQty += qty;
    });
  }

  openPrintWindow(allHTML, stickerType,
    `Bulk Print — ${items.length} products, ${totalQty} labels (${sticker.label})`, totalQty);
}

function BarChart({ data }) {
  const maxVal = Math.max(...data.map(d => d.value), 1);
  const W = 420, H = 110, pL = 8, pR = 8, pT = 22, pB = 26;
  const slotW = (W - pL - pR) / data.length;
  const barW  = slotW * 0.55;
  return (
    <svg viewBox={`0 0 ${W} ${H + pT + pB}`} style={{width:'100%',height:'auto'}}>
      <line x1={pL} y1={pT+H} x2={W-pR} y2={pT+H} stroke="#eee" strokeWidth="1"/>
      {data.map((d, i) => {
        const bH = Math.max((d.value / maxVal) * H, d.value > 0 ? 2 : 0);
        const x  = pL + i * slotW + (slotW - barW) / 2;
        const y  = pT + H - bH;
        return (
          <g key={i}>
            <rect x={x} y={y} width={barW} height={bH} fill="#7B1D3A" rx="3" opacity={bH ? 1 : 0.15}/>
            <text x={x+barW/2} y={pT+H+14} textAnchor="middle" fontSize="8.5" fill="#888">{d.label}</text>
            {d.value > 0 && (
              <text x={x+barW/2} y={y-5} textAnchor="middle" fontSize="8" fill="#444">
                {d.value >= 1000 ? `₹${(d.value/1000).toFixed(1)}k` : `₹${d.value}`}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function printOrderShippingLabel(order, shopName, shopAddress) {
  const toAddr = order.source === 'ONLINE'
    ? [order.houseNo, order.street, order.city, order.pincode, order.state, order.country].filter(Boolean).join(', ')
    : order.shippingAddress || order.city || '';
  const toPhone = order.phone || order.customerContact || '';
  const toName = order.customerName || toPhone || 'Customer';
  const w = window.open('', '_blank', 'width=420,height=320');
  w.document.write(`<!DOCTYPE html><html><head><title>Shipping Label</title>
<style>
  body{margin:0;font-family:'Courier New',monospace;padding:4mm;}
  .label{width:380px;border:2px solid #000;padding:14px;box-sizing:border-box;}
  .top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px;border-bottom:1px dashed #333;padding-bottom:8px;}
  .logo{font-size:16px;font-weight:900;}
  .date{font-size:10px;color:#555;}
  .section-label{font-size:9px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#555;margin-bottom:3px;}
  .from{margin-bottom:10px;padding-bottom:10px;border-bottom:1px dashed #333;}
  .to{margin-bottom:10px;padding-bottom:10px;border-bottom:1px dashed #333;}
  .name{font-size:14px;font-weight:900;margin-bottom:2px;}
  .addr{font-size:11px;line-height:1.5;}
  .items{font-size:10px;background:#f0f0f0;padding:5px 8px;border-radius:4px;margin-bottom:8px;}
  .barcode{text-align:center;font-size:10px;letter-spacing:2px;border-top:1px dashed #333;padding-top:8px;color:#888;}
  @media print{body{margin:0;}@page{margin:4mm;}}
</style></head><body>
<div class="label">
  <div class="top">
    <div class="logo">${(shopName||'SHOP').toUpperCase()}</div>
    <div class="date">Order: ${order.orderNumber || ''} &nbsp; ${new Date().toLocaleDateString('en-IN')}</div>
  </div>
  <div class="from">
    <div class="section-label">From</div>
    <div class="name">${(shopName||'').toUpperCase()}</div>
    <div class="addr">${(shopAddress||'(No shop address set)').replace(/\n/g,'<br>')}</div>
  </div>
  <div class="to">
    <div class="section-label">To</div>
    <div class="name">${toName}</div>
    <div class="addr">${toAddr||'(No delivery address)'}</div>
    ${toPhone ? `<div style="font-size:11px;margin-top:3px;">📞 ${toPhone}</div>` : ''}
  </div>
  <div class="items">📦 ${(order.items||[]).map(i=>`${i.productName} ×${i.quantity}`).join(', ')||'Order'} | ₹${Number(order.total||0).toFixed(2)}</div>
  <div class="barcode">✦ ${(order.orderNumber||order.id?.slice(0,8)||'').toUpperCase()} ✦</div>
</div>
<script>window.onload=()=>{window.print();}<\/script>
</body></html>`);
  w.document.close();
}

/* ── PDF Store — tenant console page ── */
function PdfStorePage({ tenantInfo }) {
  const [pdfs, setPdfs] = useState([]);
  const [orders, setOrders] = useState([]);
  const [tab, setTab] = useState('products'); // 'products' | 'orders'
  const [uploading, setUploading] = useState(false);
  const [uploadForm, setUploadForm] = useState({ title:'', description:'', price:'', password:'', coverEmoji:'📄' });
  const [uploadFile, setUploadFile] = useState(null);
  const [uploadErr, setUploadErr] = useState('');
  const [showUpload, setShowUpload] = useState(false);
  const headers = { Authorization: `Bearer ${getToken()}` };
  const EMOJIS = ['📄','📚','📝','🎓','📖','📊','🧪','🖊️','📐','💡'];

  const load = async () => {
    const [p, o] = await Promise.all([
      axios.get(`${API}/digital-products`, { headers }),
      axios.get(`${API}/digital-products/orders`, { headers }),
    ]).then(([p, o]) => [p.data, o.data]).catch(() => [[], []]);
    setPdfs(p); setOrders(o);
  };
  useEffect(() => { load(); }, []);

  const printShippingLabel = (order) => {
    const dp = pdfs.find(p => p.id === order.digitalProductId);
    const w = window.open('', '_blank', 'width=420,height=320');
    w.document.write(`<!DOCTYPE html><html><head><title>Shipping Label</title>
<style>
  body{margin:0;font-family:'Courier New',monospace;padding:0;}
  .label{width:380px;border:2px solid #000;padding:14px;box-sizing:border-box;}
  .top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px;border-bottom:1px dashed #333;padding-bottom:8px;}
  .logo{font-size:16px;font-weight:900;letter-spacing:-0.5px;}
  .date{font-size:10px;color:#555;}
  .section-label{font-size:9px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#555;margin-bottom:3px;}
  .from{margin-bottom:10px;padding-bottom:10px;border-bottom:1px dashed #333;}
  .to{margin-bottom:10px;padding-bottom:10px;border-bottom:1px dashed #333;}
  .name{font-size:14px;font-weight:900;margin-bottom:2px;}
  .addr{font-size:11px;line-height:1.5;white-space:pre-line;}
  .product{font-size:10px;background:#f0f0f0;padding:5px 8px;border-radius:4px;margin-bottom:8px;}
  .barcode{text-align:center;font-size:10px;letter-spacing:2px;border-top:1px dashed #333;padding-top:8px;color:#888;}
  @media print{body{margin:0;}@page{margin:4mm;}}
</style></head><body>
<div class="label">
  <div class="top">
    <div class="logo">${(tenantInfo?.name || 'SHOP').toUpperCase()}</div>
    <div class="date">Date: ${new Date().toLocaleDateString('en-IN')}</div>
  </div>
  <div class="from">
    <div class="section-label">From</div>
    <div class="name">${(tenantInfo?.name || '').toUpperCase()}</div>
    <div class="addr">${(tenantInfo?.shopAddress || '(No shop address — set it in Shop Settings)').replace(/\n/g,'<br>')}</div>
  </div>
  <div class="to">
    <div class="section-label">To</div>
    <div class="name">${order.customerName || ''}</div>
    <div class="addr">${order.deliveryAddress || '(No delivery address)'}</div>
    ${order.deliveryPhone ? `<div style="font-size:11px;margin-top:3px;">📞 ${order.deliveryPhone}</div>` : ''}
  </div>
  <div class="product">📦 ${dp?.title || 'Product'} | ₹${Number(order.amount).toLocaleString('en-IN')} | ${order.paymentStatus}</div>
  <div class="barcode">✦ ${order.id?.slice(0,8).toUpperCase() || ''} ✦</div>
</div>
<script>window.onload=()=>{window.print();}<\/script>
</body></html>`);
    w.document.close();
  };

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!uploadFile) { setUploadErr('Please select a PDF file'); return; }
    if (!uploadForm.title.trim()) { setUploadErr('Title is required'); return; }
    if (!uploadForm.price || isNaN(uploadForm.price) || Number(uploadForm.price) <= 0) { setUploadErr('Enter a valid price'); return; }
    setUploading(true); setUploadErr('');
    try {
      const fd = new FormData();
      fd.append('file', uploadFile);
      fd.append('title', uploadForm.title);
      fd.append('description', uploadForm.description);
      fd.append('price', uploadForm.price);
      fd.append('password', uploadForm.password);
      fd.append('coverEmoji', uploadForm.coverEmoji);
      await axios.post(`${API}/digital-products/upload`, fd);
      setShowUpload(false);
      setUploadForm({ title:'', description:'', price:'', password:'', coverEmoji:'📄' });
      setUploadFile(null);
      load();
    } catch { setUploadErr('Upload failed. Please try again.'); }
    finally { setUploading(false); }
  };

  const toggleActive = async (dp) => {
    await axios.put(`${API}/digital-products/${dp.id}`, { active: !dp.active }, { headers });
    load();
  };

  return (
    <div className="page-content">
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:24,flexWrap:'wrap',gap:12}}>
        <div>
          <h2 style={{margin:0,fontSize:22,fontWeight:800,color:'#1f2937'}}>📄 PDF Store</h2>
          <p style={{margin:'4px 0 0',fontSize:13,color:'#6b7280'}}>Sell class notes, documents & PDFs. Delivered to customer email after payment.</p>
        </div>
        <button className="btn-primary" onClick={() => setShowUpload(true)} style={{display:'flex',alignItems:'center',gap:6}}>
          + Upload PDF
        </button>
      </div>

      {/* Tabs */}
      <div style={{display:'flex',gap:4,marginBottom:20,borderBottom:'2px solid #e5e7eb'}}>
        {[['products','📄 My PDFs'],['orders','📦 Orders']].map(([k,l]) => (
          <button key={k} onClick={() => setTab(k)}
            style={{padding:'8px 18px',fontSize:13,fontWeight:600,border:'none',cursor:'pointer',borderBottom:`2px solid ${tab===k?'var(--burgundy)':'transparent'}`,marginBottom:-2,background:'none',color:tab===k?'var(--burgundy)':'#6b7280'}}>
            {l}
          </button>
        ))}
      </div>

      {/* Products list */}
      {tab === 'products' && (
        pdfs.length === 0
          ? <div style={{textAlign:'center',padding:'60px 0',color:'#9ca3af'}}>
              <div style={{fontSize:48,marginBottom:12}}>📄</div>
              <div style={{fontSize:16,fontWeight:600,marginBottom:6}}>No PDFs uploaded yet</div>
              <div style={{fontSize:13}}>Upload your first PDF to start selling</div>
            </div>
          : <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(280px,1fr))',gap:16}}>
              {pdfs.map(dp => (
                <div key={dp.id} style={{background:'#fff',border:'1.5px solid #e5e7eb',borderRadius:12,padding:20,position:'relative',opacity:dp.active?1:0.55}}>
                  <div style={{fontSize:36,marginBottom:10}}>{dp.coverEmoji || '📄'}</div>
                  <div style={{fontWeight:700,fontSize:15,color:'#1f2937',marginBottom:4}}>{dp.title}</div>
                  <div style={{fontSize:12,color:'#6b7280',marginBottom:12,lineHeight:1.5}}>{dp.description || '—'}</div>
                  <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                    <div style={{fontWeight:800,fontSize:18,color:'#16a34a'}}>₹{Number(dp.price).toLocaleString('en-IN')}</div>
                    <div style={{display:'flex',gap:6}}>
                      {dp.passwordProtected && <span title="Password protected" style={{fontSize:14}}>🔑</span>}
                      <button onClick={() => toggleActive(dp)}
                        style={{fontSize:11,padding:'4px 10px',borderRadius:6,border:`1px solid ${dp.active?'#d1d5db':'var(--burgundy)'}`,background:dp.active?'#f9fafb':'var(--burgundy)',color:dp.active?'#374151':'#fff',cursor:'pointer',fontWeight:600}}>
                        {dp.active ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                  </div>
                  {!dp.active && <div style={{position:'absolute',top:10,right:10,fontSize:10,background:'#fee2e2',color:'#dc2626',padding:'2px 8px',borderRadius:20,fontWeight:700}}>INACTIVE</div>}
                </div>
              ))}
            </div>
      )}

      {/* Orders list */}
      {tab === 'orders' && (
        orders.length === 0
          ? <div style={{textAlign:'center',padding:'60px 0',color:'#9ca3af'}}>
              <div style={{fontSize:48,marginBottom:12}}>📦</div>
              <div style={{fontSize:16,fontWeight:600}}>No orders yet</div>
            </div>
          : <div style={{overflowX:'auto'}}>
              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                <thead>
                  <tr style={{borderBottom:'2px solid #e5e7eb'}}>
                    {['Product','Customer','Email','Address','Phone','Amount','Status','Date','Label'].map(h => (
                      <th key={h} style={{textAlign:'left',padding:'8px 12px',fontWeight:700,color:'#374151',whiteSpace:'nowrap'}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {orders.map(o => {
                    const dp = pdfs.find(p => p.id === o.digitalProductId);
                    return (
                      <tr key={o.id} style={{borderBottom:'1px solid #f3f4f6'}}>
                        <td style={{padding:'10px 12px',maxWidth:140,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{dp?.title || '—'}</td>
                        <td style={{padding:'10px 12px',whiteSpace:'nowrap'}}>{o.customerName || '—'}</td>
                        <td style={{padding:'10px 12px',color:'#374151'}}>{o.customerEmail}</td>
                        <td style={{padding:'10px 12px',maxWidth:160,fontSize:12,color:'#6b7280'}}>{o.deliveryAddress || <span style={{color:'#d1d5db'}}>—</span>}</td>
                        <td style={{padding:'10px 12px',whiteSpace:'nowrap',fontSize:12}}>{o.deliveryPhone || <span style={{color:'#d1d5db'}}>—</span>}</td>
                        <td style={{padding:'10px 12px',fontWeight:700,color:'#16a34a',whiteSpace:'nowrap'}}>₹{Number(o.amount).toLocaleString('en-IN')}</td>
                        <td style={{padding:'10px 12px'}}>
                          <span style={{padding:'2px 10px',borderRadius:20,fontSize:11,fontWeight:700,background:o.paymentStatus==='PAID'?'#dcfce7':'#fef9c3',color:o.paymentStatus==='PAID'?'#15803d':'#a16207'}}>
                            {o.paymentStatus}
                          </span>
                        </td>
                        <td style={{padding:'10px 12px',color:'#9ca3af',whiteSpace:'nowrap'}}>{o.createdAt?.slice(0,10)}</td>
                        <td style={{padding:'10px 12px'}}>
                          <button onClick={() => printShippingLabel(o)}
                            title="Print Shipping Label"
                            style={{background:'var(--burgundy)',color:'#fff',border:'none',borderRadius:7,padding:'5px 10px',fontSize:12,cursor:'pointer',whiteSpace:'nowrap'}}>
                            🖨 Label
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
      )}


      {/* Upload modal */}
      {showUpload && (
        <div className="modal-overlay" onClick={() => setShowUpload(false)}>
          <div className="modal-box" style={{maxWidth:480}} onClick={e => e.stopPropagation()}>
            <h3 style={{margin:'0 0 20px',fontSize:18}}>Upload PDF Product</h3>
            <form onSubmit={handleUpload}>
              <div style={{marginBottom:12}}>
                <label className="modal-label">Cover Icon</label>
                <div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:6}}>
                  {EMOJIS.map(em => (
                    <button key={em} type="button" onClick={() => setUploadForm(f => ({...f, coverEmoji: em}))}
                      style={{width:36,height:36,borderRadius:8,border:`2px solid ${uploadForm.coverEmoji===em?'var(--burgundy)':'#e5e7eb'}`,background:uploadForm.coverEmoji===em?'var(--burgundy-l)':'#fff',fontSize:18,cursor:'pointer'}}>
                      {em}
                    </button>
                  ))}
                </div>
              </div>
              <div style={{marginBottom:12}}>
                <label className="modal-label">Title *</label>
                <input className="modal-input" placeholder="e.g. Class 10 Maths Notes" value={uploadForm.title}
                  onChange={e => setUploadForm(f => ({...f, title: e.target.value}))} required />
              </div>
              <div style={{marginBottom:12}}>
                <label className="modal-label">Description</label>
                <textarea className="modal-input" placeholder="Brief description of the PDF content" rows={2}
                  value={uploadForm.description} onChange={e => setUploadForm(f => ({...f, description: e.target.value}))}
                  style={{resize:'vertical'}} />
              </div>
              <div style={{marginBottom:12}}>
                <label className="modal-label">Price (₹) *</label>
                <input className="modal-input" type="number" min="1" placeholder="e.g. 199" value={uploadForm.price}
                  onChange={e => setUploadForm(f => ({...f, price: e.target.value}))} required />
              </div>
              <div style={{marginBottom:12}}>
                <label className="modal-label">PDF Password (optional — leave blank for no protection)</label>
                <input className="modal-input" type="text" placeholder="e.g. mystore2024" value={uploadForm.password}
                  onChange={e => setUploadForm(f => ({...f, password: e.target.value}))} />
                <p style={{fontSize:11,color:'#6b7280',margin:'4px 0 0'}}>🔑 If set, this password will be emailed to the customer along with the PDF.</p>
              </div>
              <div style={{marginBottom:16}}>
                <label className="modal-label">PDF File *</label>
                <input type="file" accept="application/pdf" required
                  onChange={e => setUploadFile(e.target.files?.[0] || null)}
                  style={{display:'block',marginTop:4,fontSize:13}} />
              </div>
              {uploadErr && <div style={{color:'#dc2626',fontSize:13,marginBottom:12,padding:'8px 12px',background:'#fef2f2',borderRadius:7}}>{uploadErr}</div>}
              <div style={{display:'flex',gap:10}}>
                <button type="submit" className="btn-primary" disabled={uploading} style={{flex:1}}>
                  {uploading ? 'Uploading…' : '⬆ Upload & Publish'}
                </button>
                <button type="button" className="btn-secondary" onClick={() => setShowUpload(false)} style={{flex:1}}>Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function App() {
  // True when the admin is running on localhost with a non-default tenant override
  // (e.g. localhost:5174/?tenant=ismart). All API writes go to the LOCAL dev database --
  // changes will NOT appear on the production storefront.
  const isLocalDev = isLoopbackHost(window.location.hostname) && getSubdomain() !== 'gosuas';

  const [isLoggedIn, setIsLoggedIn] = useState(() => !!getToken());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('sc_sidebar') === '1');
  const toggleSidebarCollapse = () => setSidebarCollapsed(v => { const n = !v; localStorage.setItem('sc_sidebar', n ? '1' : '0'); return n; });
  const [products, setProducts] = useState([]);
  const [productsLoading, setProductsLoading] = useState(true);
  const EMPTY_FORM = { productType: 'OTHER', name: '', category: '', subcategory: '', sku: '', purchasePrice: '', sellingPrice: '', mrp: '', depositAmount: '', rentAmount: '', stockQty: '', variantGroups: [], combinations: [], showToWebsite: true, festiveOffer: false, rentalAvailable: false, trackStock: true, description: '', hsnCode: '', gstRate: '' };
  const [form, setForm] = useState(EMPTY_FORM);
  const makeEmptyImageSlots = (n) => Array.from({length:n}, () => ({file:null,preview:null}));
  const [imageSlots, setImageSlots] = useState(makeEmptyImageSlots(2));
  const [digitalProducts, setDigitalProducts] = useState([]);
  const [barcode, setBarcode] = useState('');
  const [cart, setCart] = useState([]);
  const [lastBill, setLastBill] = useState(null);
  const [lastBillId, setLastBillId] = useState(null);
  const [regeneratingBill, setRegeneratingBill] = useState(false);
  const [scanError, setScanError] = useState('');
  const [scanLoading, setScanLoading] = useState(false);
  const [billError, setBillError] = useState('');
  const [inventorySearch, setInventorySearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedFamilies, setExpandedFamilies] = useState(new Set());
  const [invMenuOpen, setInvMenuOpen] = useState(null);
  const barcodeInputRef = useRef(null);
  const [labelModal, setLabelModal] = useState(null);
  const [confirmDialog, setConfirmDialog] = useState(null);
  const [toasts, setToasts] = useState([]);
  const showToast = (message, type = 'success') => {
    const id = Date.now() + Math.random();
    setToasts(t => [...t, { id, message, type }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 3500);
  };
  const dismissToast = (id) => setToasts(t => t.filter(x => x.id !== id));
  const [discountInput, setDiscountInput] = useState('');
  const [discountType, setDiscountType] = useState('AMOUNT'); // 'AMOUNT' (₹) or 'PERCENT' (%)
  const [custModal, setCustModal] = useState(false);
  const [custNameInput, setCustNameInput] = useState('');
  const [custMobileInput, setCustMobileInput] = useState('');
  const [custLookupFound, setCustLookupFound] = useState(false);
  const [paymentType, setPaymentType] = useState('CASH');
  const [splitEntries, setSplitEntries] = useState([{ method: 'CASH', amount: '' }]);
  const [splitError, setSplitError] = useState('');
  const [editModal, setEditModal] = useState(null);
  const [showAddForm, setShowAddForm] = useState(false);
  // The current page lives in the URL hash (e.g. /#returns) so a page can be opened
  // directly or bookmarked, and survives a browser refresh instead of falling back to Home.
  const [activePage, setActivePage] = useState(() => {
    const h = window.location.hash.replace(/^#\/?/, '');
    return ADMIN_PAGES.includes(h) ? h : 'home';
  });
  const [tenantCategories, setTenantCategories] = useState([]);
  const [newCatDraft, setNewCatDraft] = useState({ name: '', attributes: [] });
  const [newAttrDraft, setNewAttrDraft] = useState({ name: '', options: '' });
  const [bulkSelectedIds, setBulkSelectedIds] = useState(new Set());
  const [bulkStickerType, setBulkStickerType] = useState('two-row');
  const [bulkQty, setBulkQty] = useState(1);
  const [bulkQtyMap, setBulkQtyMap] = useState({}); // per-product qty: { productId: qty }
  const [bulkCategoryFilter, setBulkCategoryFilter] = useState('');
  const [bulkSearch, setBulkSearch] = useState('');
  const [bulkPage, setBulkPage] = useState(1);
  const BULK_PAGE_SIZE = 20;
  const [bills, setBills] = useState([]);
  const [billsLoading, setBillsLoading] = useState(true);
  const [showNotif, setShowNotif] = useState(false);
  const [showOrderNotif, setShowOrderNotif] = useState(false);
  const [orderNotifications, setOrderNotifications] = useState([]);
  const [unreadOrderNotifCount, setUnreadOrderNotifCount] = useState(0);
  const [customers, setCustomers] = useState([]);
  const [custViewId, setCustViewId]         = useState(null);
  const [custViewData, setCustViewData]     = useState(null);
  const [custViewLoading, setCustViewLoading] = useState(false);
  const [custEditModal, setCustEditModal]   = useState(null);
  const [custEditError, setCustEditError]   = useState('');
  const [custEditLoading, setCustEditLoading] = useState(false);
  const [orders, setOrders] = useState([]);
  const [expandedOrder, setExpandedOrder] = useState(null);
  const [custSearch, setCustSearch] = useState('');
  const [orderSearch, setOrderSearch] = useState('');
  const [orderSourceFilter, setOrderSourceFilter] = useState('ALL');
  const [orderStatusFilter, setOrderStatusFilter] = useState('ALL'); // ALL | CANCELLED
  const [orderMenuOpen, setOrderMenuOpen] = useState(null);
  const [cancelOrderModal, setCancelOrderModal] = useState(null); // { order, reason, remarks }
  const [cancelOrderSubmitting, setCancelOrderSubmitting] = useState(false);
  const [refundSyncingId, setRefundSyncingId] = useState(null);
  const [custPage, setCustPage] = useState(1);
  const [orderPage, setOrderPage] = useState(1);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const PAGE_ROWS = 25;
  const [tenantInfo, setTenantInfo] = useState(null);
  const [upgradingPlan, setUpgradingPlan] = useState(false);
  const [upgradeError, setUpgradeError] = useState('');
  const [shopEditModal, setShopEditModal] = useState(null);
  const [rzpHelpOpen, setRzpHelpOpen] = useState(false);
  const [shopEditSaving, setShopEditSaving] = useState(false);
  const [shopLogoFile, setShopLogoFile] = useState(null);
  const [shopLogoPreview, setShopLogoPreview] = useState(null);
  const [shopBannerFile, setShopBannerFile] = useState(null);
  const [shopBannerPreview, setShopBannerPreview] = useState(null);
  const [shopLogoError, setShopLogoError] = useState('');
  const [shopBannerError, setShopBannerError] = useState('');
  const [shopImageBusy, setShopImageBusy] = useState(false); // reading dimensions, or crop modal open/exporting
  const [cropModal, setCropModal] = useState(null); // { kind, file, url, frameW, frameH, outputW, outputH, outputMime, ratioMsg }
  const addressTaRef = useRef(null);

  // Size the shop-address textarea to its saved content as soon as the modal opens.
  useEffect(() => {
    if (shopEditModal) autoGrowTextarea(addressTaRef.current);
  }, [shopEditModal]);

  // ── Rental register (Gosuas tenant only) ──
  const [rentals, setRentals] = useState([]);
  const [rentalCode, setRentalCode] = useState('');
  const [rentalProduct, setRentalProduct] = useState(null);
  const [rentalQty, setRentalQty] = useState(1);
  const [rentalAdvance, setRentalAdvance] = useState('');
  const [rentalDeposit, setRentalDeposit] = useState('');
  const [rentalRent, setRentalRent] = useState('');
  const [rentalCustName, setRentalCustName] = useState('');
  const [rentalCustMobile, setRentalCustMobile] = useState('');
  const [rentalBookingDate, setRentalBookingDate] = useState('');
  const [rentalEventDays, setRentalEventDays] = useState(3);
  const [rentalError, setRentalError] = useState('');
  const rentalCodeRef = useRef(null);
  const [rentalEditModal, setRentalEditModal] = useState(null);
  const [returnModal, setReturnModal] = useState(null);
  const [rentalEditError, setRentalEditError] = useState('');

  // ── Damage Stock ───────────────────────────────────────────────────────────
  const [damages, setDamages] = useState([]);
  const [damageSearch, setDamageSearch] = useState('');
  const [damagePage, setDamagePage] = useState(1);
  const [damageError, setDamageError] = useState('');
  const [showDamageForm, setShowDamageForm] = useState(false);
  const [damageSku, setDamageSku] = useState('');
  const [damageProduct, setDamageProduct] = useState(null);
  const [damageSkuError, setDamageSkuError] = useState('');
  const [damageSkuLoading, setDamageSkuLoading] = useState(false);
  const [damageForm, setDamageForm] = useState({ qty: '', reason: 'OTHER', notes: '' });
  const [damageSubmitError, setDamageSubmitError] = useState('');
  const [damageSubmitLoading, setDamageSubmitLoading] = useState(false);

  // ── Quick Billing Catalogue ─────────────────────────────────────────────────
  const [catalogSearch, setCatalogSearch]             = useState('');
  const [catalogCategoryFilter, setCatalogCategoryFilter] = useState('');
  const [catalogInStockOnly, setCatalogInStockOnly]   = useState(false);
  const [catalogVariantModal, setCatalogVariantModal] = useState(null); // product whose siblings are being picked

  // ── Expenses state ──────────────────────────────────────────────────────────
  const [expenses, setExpenses] = useState([]);
  const [expenseLoading, setExpenseLoading] = useState(false);
  const [expenseError, setExpenseError] = useState('');
  const [expensePage, setExpensePage] = useState(1);
  const [expenseSearch, setExpenseSearch] = useState('');
  const [expenseCategoryFilter, setExpenseCategoryFilter] = useState('');
  const [expensePaymentFilter, setExpensePaymentFilter] = useState('');
  const [expenseDateFilter, setExpenseDateFilter] = useState('');
  const [showExpenseForm, setShowExpenseForm] = useState(false);
  const EXPENSE_FORM_EMPTY = { category: '', amount: '', expenseDate: new Date().toISOString().slice(0,10), description: '', paymentMethod: 'CASH', referenceNumber: '' };
  const [expenseForm, setExpenseForm] = useState(EXPENSE_FORM_EMPTY);
  const [expenseFormError, setExpenseFormError] = useState('');
  const [expenseFormLoading, setExpenseFormLoading] = useState(false);
  const [expenseEditId, setExpenseEditId] = useState(null);
  const [expenseSummary, setExpenseSummary] = useState(null);

  // ── Offers & Combos ────────────────────────────────────────────────────────
  const [offers, setOffers] = useState([]);
  const [offersLoading, setOffersLoading] = useState(false);
  const [offerSearch, setOfferSearch] = useState('');
  const [offerStatusFilter, setOfferStatusFilter] = useState('ALL');
  const [offerFormOpen, setOfferFormOpen] = useState(false);
  const [offerEditId, setOfferEditId] = useState(null);
  const OFFER_FORM_EMPTY = {
    name: '', description: '', offerType: 'CUSTOMER_SELECT', requiredQty: 1,
    comboPrice: '', startDateTime: '', endDateTime: '',
    active: true, showOnHome: true, allowRepeat: false, posterUrl: '',
    eligibleProducts: [],
  };
  const [offerForm, setOfferForm] = useState(OFFER_FORM_EMPTY);
  const [offerFormError, setOfferFormError] = useState('');
  const [offerFormLoading, setOfferFormLoading] = useState(false);
  const [offerProductSearch, setOfferProductSearch] = useState('');
  const [offerPosterPreview, setOfferPosterPreview] = useState(null);
  const [offerPosterUploading, setOfferPosterUploading] = useState(false);
  const [offerDeleteConfirm, setOfferDeleteConfirm] = useState(null);

  // ── Sales Returns ──────────────────────────────────────────────────────────
  const [salesReturns, setSalesReturns] = useState([]);
  const [returnSearch, setReturnSearch] = useState('');
  const [returnStatusFilter, setReturnStatusFilter] = useState('ALL');
  const [returnPage, setReturnPage] = useState(1);
  const [expandedReturn, setExpandedReturn] = useState(null);
  const [showCreateReturn, setShowCreateReturn] = useState(false);
  const [returnPreviewRef, setReturnPreviewRef] = useState({ sourceType: 'POS', ref: '' });
  const [returnPreview, setReturnPreview] = useState(null);
  const [returnPreviewError, setReturnPreviewError] = useState('');
  const [returnPreviewLoading, setReturnPreviewLoading] = useState(false);
  const [returnFormItems, setReturnFormItems] = useState([]);
  const [returnFormMeta, setReturnFormMeta] = useState({ returnReason: '', remarks: '', refundMode: 'CASH' });
  const [returnSubmitError, setReturnSubmitError] = useState('');
  const [returnSubmitLoading, setReturnSubmitLoading] = useState(false);
  const [returnMode, setReturnMode] = useState('bill'); // 'bill' | 'direct'
  const [returnDirectSku, setReturnDirectSku] = useState('');
  const [returnDirectProduct, setReturnDirectProduct] = useState(null);
  const [returnDirectError, setReturnDirectError] = useState('');
  const [returnDirectLoading, setReturnDirectLoading] = useState(false);
  const [returnDirectItems, setReturnDirectItems] = useState([]);
  const [returnDirectCustomer, setReturnDirectCustomer] = useState({ name: '', mobile: '' });
  const [salesReturnsError, setSalesReturnsError] = useState('');
  const [returnStatusBusy, setReturnStatusBusy] = useState(null); // id of the return whose status is being changed

  const logoSrc = tenantInfo?.logoUrl ? `${BACKEND}${tenantInfo.logoUrl}` : '/logo.png';

  // Pricing for plan upgrades. Backend is the source of truth for amounts (server computes paise).
  const PLAN_PRICING = {
    MONTHLY: { label: '₹999',   period: 'per month',  months: 1  },
    YEARLY:  { label: '₹9,588', period: 'per year',   months: 15, save: '3 months free' },
  };

  const upgradeToPlan = async (billingCycle) => {
    if (!PLAN_PRICING[billingCycle]) return;
    setUpgradeError('');
    setUpgradingPlan(billingCycle);
    try {
      // Backend determines the amount based on plan + billingCycle (client cannot supply a custom price)
      const rpRes = await axios.post(`${API}/payment/create-order`, { plan: 'STARTER', billingCycle });
      const { razorpayOrderId, amount: amountPaise, keyId } = rpRes.data;

      const scriptLoaded = await new Promise(resolve => {
        if (window.Razorpay) { resolve(true); return; }
        const s = document.createElement('script');
        s.src = 'https://checkout.razorpay.com/v1/checkout.js';
        s.onload = () => resolve(true);
        s.onerror = () => resolve(false);
        document.body.appendChild(s);
      });
      if (!scriptLoaded) { setUpgradeError('Could not load payment gateway. Please try again.'); setUpgradingPlan(false); return; }

      new window.Razorpay({
        key: keyId,
        amount: amountPaise,
        currency: 'INR',
        name: tenantInfo?.name || 'ShopClaude',
        description: billingCycle === 'YEARLY' ? 'ShopClaude Yearly Plan (15 months)' : 'ShopClaude Monthly Plan',
        order_id: razorpayOrderId,
        prefill: { name: tenantInfo?.name || '', contact: tenantInfo?.phoneNumber || '' },
        theme: { color: '#7B1D3A' },
        handler: async (response) => {
          try {
            const res = await axios.post(`${API}/tenant/upgrade-plan`, {
              plan: 'STARTER',
              billingCycle,
              razorpayOrderId: response.razorpay_order_id,
              razorpayPaymentId: response.razorpay_payment_id,
              razorpaySignature: response.razorpay_signature,
            });
            setTenantInfo(res.data);
          } catch (err) {
            setUpgradeError(err.response?.data?.error || 'Payment succeeded but activating your plan failed. Contact support with payment ID: ' + response.razorpay_payment_id);
          } finally {
            setUpgradingPlan(false);
          }
        },
        modal: { ondismiss: () => setUpgradingPlan(false) },
      }).open();
    } catch (err) {
      setUpgradeError(err.response?.data?.error || 'Could not start payment. Please try again.');
      setUpgradingPlan(false);
    }
  };

  const saveShopSettings = async () => {
    if ((shopEditModal?.bankAccountNumber || '') !== (shopEditModal?.confirmBankAccountNumber || '')) {
      showToast('Account Number and Confirm Account Number do not match.', 'error');
      return;
    }
    setShopEditSaving(true);
    try {
      // If the server rejects an upload (e.g. it bypassed the client-side crop/
      // validation), surface that field's error and stop — the shop's existing
      // saved logo/banner is untouched since tenantInfo is only updated on success.
      if (shopLogoFile) {
        try {
          const fd = new FormData();
          fd.append('file', shopLogoFile);
          const res = await axios.post(`${API}/tenant/logo`, fd);
          setTenantInfo(res.data);
        } catch (err) {
          setShopLogoError(err.response?.data?.error || 'Failed to upload logo.');
          throw err;
        }
      }
      if (shopBannerFile) {
        try {
          const fd = new FormData();
          fd.append('file', shopBannerFile);
          const res = await axios.post(`${API}/tenant/banner`, fd);
          setTenantInfo(res.data);
        } catch (err) {
          setShopBannerError(err.response?.data?.error || 'Failed to upload banner.');
          throw err;
        }
      }
      const infoUpdate = {};
      if (shopEditModal?.name?.trim()) infoUpdate.name = shopEditModal.name.trim();
      if (shopEditModal?.address !== undefined) infoUpdate.shopAddress = shopEditModal.address;
      if (shopEditModal?.phoneNumber !== undefined) infoUpdate.phoneNumber = shopEditModal.phoneNumber;
      if (shopEditModal?.bankAccountNumber !== undefined) infoUpdate.bankAccountNumber = shopEditModal.bankAccountNumber;
      if (shopEditModal?.bankAccountHolderName !== undefined) infoUpdate.bankAccountHolderName = shopEditModal.bankAccountHolderName;
      if (shopEditModal?.bankIfscCode !== undefined) infoUpdate.bankIfscCode = shopEditModal.bankIfscCode;
      if (shopEditModal?.bankBranchName !== undefined) infoUpdate.bankBranchName = shopEditModal.bankBranchName;
      if (shopEditModal?.razorpayMerchantKeyId !== undefined) infoUpdate.razorpayMerchantKeyId = shopEditModal.razorpayMerchantKeyId;
      if (shopEditModal?.razorpayMerchantKeySecret) infoUpdate.razorpayMerchantKeySecret = shopEditModal.razorpayMerchantKeySecret;
      if (shopEditModal?.gstin !== undefined) infoUpdate.gstin = shopEditModal.gstin;
      infoUpdate.gstRegistered = String(shopEditModal?.gstRegistered || false);
      if (shopEditModal?.supplyType) infoUpdate.supplyType = shopEditModal.supplyType;
      infoUpdate.allowConfirmedOrderCancellation = String(shopEditModal?.allowConfirmedOrderCancellation !== false);
      if (Object.keys(infoUpdate).length > 0) {
        const res = await axios.put(`${API}/tenant/info`, infoUpdate);
        setTenantInfo(res.data);
      }
      setShopEditModal(null);
      setShopLogoFile(null);
      setShopLogoPreview(null);
      setShopBannerFile(null);
      setShopBannerPreview(null);
      showToast('Shop settings saved successfully');
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to save shop settings.', 'error');
    }
    finally { setShopEditSaving(false); }
  };

  const loadTenantInfo = async () => {
    try {
      const res = await axios.get(`${API}/tenant/info`);
      setTenantInfo(res.data);
    } catch (e) {}
  };

  const loadTenantCategories = async () => {
    try {
      const res = await axios.get(`${API}/tenant/categories`);
      setTenantCategories(res.data || []);
    } catch (e) {}
  };

  const saveTenantCategories = async (cats) => {
    try { await axios.put(`${API}/tenant/categories`, cats); } catch (e) {}
  };

  const loadProducts = async () => {
    try {
      const res = await axios.get(`${API}/products`);
      setProducts(res.data);
    } catch (e) {} finally { setProductsLoading(false); }
  };

  const loadBills = async () => {
    try {
      const res = await axios.get(`${API}/bills`);
      setBills(res.data);
    } catch (e) {} finally { setBillsLoading(false); }
  };

  const loadSalesReturns = async () => {
    try {
      const res = await axios.get(`${API}/returns`);
      setSalesReturns(res.data);
      setSalesReturnsError('');
    } catch (e) {
      setSalesReturnsError(e.response?.data?.error || 'Could not load returns. Check your connection and try again.');
    }
  };

  const loadDamages = async () => {
    try {
      const res = await axios.get(`${API}/damage`);
      setDamages(res.data);
      setDamageError('');
    } catch (e) {
      setDamageError(e.response?.data?.error || 'Could not load damage entries.');
    }
  };

  const loadExpenses = async () => {
    setExpenseLoading(true);
    try {
      const res = await axios.get(`${API}/expenses`);
      setExpenses(res.data);
      setExpenseError('');
    } catch (e) {
      setExpenseError(e.response?.data?.error || 'Could not load expenses.');
    } finally {
      setExpenseLoading(false);
    }
  };

  const loadExpenseSummary = async () => {
    try {
      const res = await axios.get(`${API}/expenses/summary`);
      setExpenseSummary(res.data);
    } catch (e) {
      // Non-critical — silent fail
    }
  };

  // ── Expense CRUD handlers ──────────────────────────────────────────────────

  const EXPENSE_CATEGORIES = [
    { value:'DAILY_EXPENSE',  label:'Daily Expense' },
    { value:'RENT',           label:'Rent' },
    { value:'ELECTRICITY',    label:'Electricity' },
    { value:'WATER_BILL',     label:'Water Bill' },
    { value:'SALARY',         label:'Salary' },
    { value:'TRANSPORT',      label:'Transport' },
    { value:'OTHER_EXPENSE',  label:'Other Expense' },
  ];
  const EXPENSE_PAYMENT_METHODS = [
    { value:'CASH',  label:'Cash' },
    { value:'CARD',  label:'Card' },
    { value:'UPI',   label:'UPI' },
    { value:'OTHER', label:'Other' },
  ];

  const saveExpense = async (e) => {
    e.preventDefault();
    if (expenseFormLoading) return;
    setExpenseFormError('');
    if (!expenseForm.category) { setExpenseFormError('Category is required'); return; }
    const amt = parseFloat(expenseForm.amount);
    if (!expenseForm.amount || isNaN(amt) || amt <= 0) { setExpenseFormError('Amount must be greater than zero'); return; }
    if (!expenseForm.expenseDate) { setExpenseFormError('Expense date is required'); return; }
    setExpenseFormLoading(true);
    try {
      const payload = {
        category:        expenseForm.category,
        amount:          amt,
        expenseDate:     expenseForm.expenseDate,
        description:     expenseForm.description || null,
        paymentMethod:   expenseForm.paymentMethod || 'CASH',
        referenceNumber: expenseForm.referenceNumber || null,
      };
      if (expenseEditId) {
        await axios.put(`${API}/expenses/${expenseEditId}`, payload);
        showToast('Expense updated');
      } else {
        await axios.post(`${API}/expenses`, payload);
        showToast('Expense added');
      }
      setShowExpenseForm(false);
      setExpenseForm(EXPENSE_FORM_EMPTY);
      setExpenseEditId(null);
      await loadExpenses();
      loadExpenseSummary();
    } catch (err) {
      setExpenseFormError(err.response?.data?.error || err.response?.data?.message || 'Failed to save expense');
    } finally {
      setExpenseFormLoading(false);
    }
  };

  const deleteExpense = (id, category) => {
    const catLabel = EXPENSE_CATEGORIES.find(c => c.value === category)?.label || category;
    setConfirmDialog({
      title: 'Delete Expense',
      message: `Delete this ${catLabel} expense? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          await axios.delete(`${API}/expenses/${id}`);
          setExpenses(prev => prev.filter(ex => ex.id !== id));
          loadExpenseSummary();
          showToast('Expense deleted');
        } catch (err) {
          showToast('Failed to delete expense: ' + (err.response?.data?.error || err.message), 'error');
        }
      }
    });
  };

  useEffect(() => {
    const current = window.location.hash.replace(/^#\/?/, '');
    if (current === activePage || (!current && activePage === 'home')) return;
    window.location.hash = activePage;
  }, [activePage]);

  useEffect(() => {
    const onHashChange = () => {
      const h = window.location.hash.replace(/^#\/?/, '');
      setActivePage(ADMIN_PAGES.includes(h) ? h : 'home');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (isLoggedIn) { loadProducts(); loadTenantInfo(); loadTenantCategories(); loadDigitalProducts(); loadExpenseSummary(); loadBills(); }
  }, [isLoggedIn]);

  // Home's own data (products, bills) is already loaded by the effect above on login,
  // regardless of which tab happens to be active at that moment — this ref lets the
  // page-switch effect below skip re-fetching it a second time right then, while still
  // refreshing every time the user actually *returns* to Home after visiting another tab
  // (previously Home only ever loaded once, at login, and went stale after that).
  const homeFreshRef = useRef(true);

  // Vendor order-cancellation notifications — polled (not pushed) since there's no
  // websocket/SSE infra in this app; this is the "appropriate real-time update mechanism"
  // for an admin dashboard that's otherwise entirely request/response. Runs regardless of
  // which page is open so the bell count is accurate everywhere, not just on the Orders tab.
  useEffect(() => {
    if (!isLoggedIn) return;
    const loadNotifications = () => {
      axios.get(`${API}/admin/notifications`).then(r => setOrderNotifications(r.data)).catch(() => {});
      axios.get(`${API}/admin/notifications/unread-count`).then(r => setUnreadOrderNotifCount(r.data.count)).catch(() => {});
    };
    loadNotifications();
    const t = setInterval(loadNotifications, 20000);
    return () => clearInterval(t);
  }, [isLoggedIn]);

  // Keep the Orders tab's list (and its pending/confirmed/cancelled counts, derived from it)
  // in sync with cancellations placed from the storefront while the vendor is already sitting
  // on this page — without this, they'd only see the change on their next navigation away
  // and back, which is the actual "vendor doesn't see the cancellation" symptom.
  useEffect(() => {
    if (!isLoggedIn || activePage !== 'orders') return;
    const t = setInterval(() => {
      axios.get(`${API}/admin/orders`).then(r => setOrders(r.data)).catch(() => {});
    }, 20000);
    return () => clearInterval(t);
  }, [isLoggedIn, activePage]);

  const openOrderFromNotification = (n) => {
    axios.post(`${API}/admin/notifications/${n.id}/read`).catch(() => {});
    setOrderNotifications(prev => prev.map(x => x.id === n.id ? { ...x, read: true } : x));
    setUnreadOrderNotifCount(c => Math.max(0, n.read ? c : c - 1));
    setShowOrderNotif(false);
    setActivePage('orders');
    setOrderStatusFilter('CANCELLED');
    setOrderSearch(n.orderNo || '');
    setExpandedOrder(n.orderId);
    refreshOrders();
  };

  useEffect(() => {
    if (tenantInfo?.plan) setImageSlots(makeEmptyImageSlots(maxPhotosForPlan(tenantInfo.plan)));
  }, [tenantInfo?.plan]);

  useEffect(() => {
    if (isLoggedIn && activePage === 'home') {
      if (homeFreshRef.current) homeFreshRef.current = false;
      else { loadProducts(); loadBills(); }
    }
    // Always reload on (re-)entering Reports — previously only loaded once ever (`if
    // (!rptStats)`), so revisiting this tab kept showing data from whenever it was first
    // opened. Reloads with whatever date range is currently selected, not a hardcoded
    // all-time reset, so the user's filter survives a tab switch.
    if (isLoggedIn && activePage === 'reports') { loadBills(); loadReports(rptFrom, rptTo); }
    if (isLoggedIn && activePage === 'customers')
      axios.get(`${API}/admin/customers`).then(r => setCustomers(r.data)).catch(e => console.error('Failed to load customers:', e));
    if (isLoggedIn && activePage === 'orders') {
      setOrdersLoading(true);
      axios.get(`${API}/admin/orders`).then(r => setOrders(r.data)).catch(() => {}).finally(() => setOrdersLoading(false));
    }
    if (isLoggedIn && activePage === 'rental')
      axios.get(`${API}/rentals`).then(r => setRentals(r.data)).catch(() => {});
    if (isLoggedIn && activePage === 'returns') loadSalesReturns();
    if (isLoggedIn && activePage === 'damage') loadDamages();
  if (isLoggedIn && activePage === 'expenses') loadExpenses();
  if (isLoggedIn && activePage === 'offers') {
    setOffersLoading(true);
    axios.get(`${API}/offers`).then(r => setOffers(r.data)).catch(() => {}).finally(() => setOffersLoading(false));
  }
  }, [activePage, isLoggedIn]);

  useEffect(() => {
    setCurrentPage(1);
  }, [inventorySearch]);

  const updateOrderStatus = async (orderId, newStatus) => {
    try {
      await axios.put(`${API}/admin/orders/${orderId}/status`, { status: newStatus });
      setOrders(prev => prev.map(o => o.id === orderId ? {...o, fulfillmentStatus: newStatus.toLowerCase()} : o));
      showToast('Order status updated');
    } catch (err) {
      showToast('Failed to update status: ' + (err.response?.data?.error || err.message), 'error');
    }
  };

  const deleteOrder = (order) => {
    setConfirmDialog({
      title: 'Delete Order',
      message: `Delete order ${order.orderNumber}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          await axios.delete(`${API}/admin/orders/${order.id}`, { params: { source: order.source } });
          setOrders(prev => prev.filter(o => o.id !== order.id));
          if (expandedOrder === order.id) setExpandedOrder(null);
          showToast('Order deleted');
        } catch (err) {
          showToast('Failed to delete order: ' + (err.response?.data?.error || err.message), 'error');
        }
      }
    });
  };

  const refreshOrders = () => {
    setOrdersLoading(true);
    axios.get(`${API}/admin/orders`).then(r => setOrders(r.data)).catch(() => {}).finally(() => setOrdersLoading(false));
  };

  const openCancelOrderModal = (order) => {
    setCancelOrderModal({ order, reason: '', remarks: '' });
  };

  const submitCancelOrder = async () => {
    if (!cancelOrderModal?.reason) return;
    setCancelOrderSubmitting(true);
    try {
      await axios.post(`${API}/admin/orders/${cancelOrderModal.order.id}/cancel`, {
        reason: cancelOrderModal.reason,
        remarks: cancelOrderModal.remarks,
      });
      setCancelOrderModal(null);
      showToast('Order cancelled');
      refreshOrders();
    } catch (err) {
      showToast('Failed to cancel order: ' + (err.response?.data?.error || err.message), 'error');
    } finally {
      setCancelOrderSubmitting(false);
    }
  };

  const syncRefundStatus = async (order) => {
    setRefundSyncingId(order.id);
    try {
      await axios.post(`${API}/admin/orders/${order.id}/refund-sync`);
      showToast('Refund status updated');
      refreshOrders();
    } catch (err) {
      showToast('Failed to check refund status: ' + (err.response?.data?.error || err.message), 'error');
    } finally {
      setRefundSyncingId(null);
    }
  };

  // ── Rental register handlers ──
  const lookupRentalProduct = async () => {
    const input = rentalCode.trim();
    setRentalError('');
    setRentalProduct(null);
    if (!input) return;
    const applyResult = (product) => {
      if (!product.rentalAvailable) {
        setRentalError(`${product.name} is not marked "Available for Rental" — enable it from Inventory first.`);
        return;
      }
      setRentalProduct(product);
      // Prefill from the product's own configured Deposit/Rental Amount (Product Type: Rental),
      // still editable per booking.
      if (product.depositAmount != null) setRentalDeposit(String(product.depositAmount));
      if (product.rentAmount != null) setRentalRent(String(product.rentAmount));
    };
    try {
      const res = await axios.get(`${API}/products/barcode/${input}`);
      applyResult(res.data);
    } catch {
      try {
        const res = await axios.get(`${API}/products/sku/${input}`);
        applyResult(res.data);
      } catch {
        setRentalError('Product not found for code: ' + input);
      }
    }
  };

  const resetRentalForm = () => {
    setRentalCode(''); setRentalProduct(null); setRentalQty(1);
    setRentalAdvance(''); setRentalDeposit(''); setRentalRent('');
    setRentalCustName(''); setRentalCustMobile('');
    setRentalBookingDate(''); setRentalEventDays(3);
    rentalCodeRef.current?.focus();
  };

  const createRental = async () => {
    if (!rentalProduct) { setRentalError('Look up a valid product code first.'); return; }
    if (!rentalBookingDate) { setRentalError('Booking date is required.'); return; }
    try {
      const payload = {
        productCode: rentalProduct.barcode,
        quantity: Math.max(1, Number(rentalQty) || 1),
        advanceAmount: Number(rentalAdvance) || 0,
        depositAmount: Number(rentalDeposit) || 0,
        rentAmount: Number(rentalRent) || 0,
        customerName: rentalCustName.trim(),
        customerMobile: rentalCustMobile.trim(),
        bookingDate: rentalBookingDate,
        eventPeriodDays: Math.max(1, Number(rentalEventDays) || 1),
      };
      const res = await axios.post(`${API}/rentals`, payload);
      setRentals(prev => [res.data, ...prev]);
      setRentalError('');
      loadProducts();
      printRentalReceipt(res.data, tenantInfo?.name);
      resetRentalForm();
      showToast('Rental Successfully booked');
    } catch (err) {
      setRentalError(err.response?.data?.error || 'Failed to create rental.');
      showToast(err.response?.data?.error || 'Failed to create rental.', 'error');
    }
  };

  const openReturnModal = (rental) => {
    setReturnModal({
      id: rental.id,
      rentalNo: rental.rentalNo,
      productName: rental.productName,
      depositAmount: Number(rental.depositAmount || 0),
      returnDate: new Date().toISOString().slice(0, 10),
      deductionAmount: '',
      returnNotes: '',
    });
  };

  const confirmReturn = async () => {
    const m = returnModal;
    try {
      const res = await axios.put(`${API}/rentals/${m.id}/return`, {
        deductionAmount: Number(m.deductionAmount) || 0,
        returnNotes: m.returnNotes.trim() || null,
        returnDate: m.returnDate,
      });
      setRentals(prev => prev.map(r => r.id === m.id ? res.data : r));
      loadProducts();
      setReturnModal(null);
      showToast('Return Successfully recorded');
      printRentalReturnReceipt(res.data, tenantInfo?.name);
    } catch (err) {
      showToast('Failed to record return: ' + (err.response?.data?.error || err.message), 'error');
    }
  };

  const deleteRental = (rental) => {
    setConfirmDialog({
      title: 'Delete Rental',
      message: `Delete rental ${rental.rentalNo}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          await axios.delete(`${API}/rentals/${rental.id}`);
          setRentals(prev => prev.filter(r => r.id !== rental.id));
          loadProducts();
          showToast('Rental deleted');
        } catch (err) {
          showToast('Failed to delete rental: ' + (err.response?.data?.error || err.message), 'error');
        }
      }
    });
  };

  const openRentalEdit = (rental) => {
    setRentalEditError('');
    setRentalEditModal({
      id: rental.id,
      productName: rental.productName,
      productCode: rental.productCode,
      quantity: rental.quantity ?? 1,
      advanceAmount: rental.advanceAmount ?? 0,
      depositAmount: rental.depositAmount ?? 0,
      rentAmount: rental.rentAmount ?? 0,
      customerName: rental.customerName === 'Walk-in Customer' ? '' : (rental.customerName || ''),
      customerMobile: rental.customerMobile || '',
      bookingDate: rental.bookingDate || '',
      eventPeriodDays: rental.eventPeriodDays ?? 1,
    });
  };

  const saveRentalEdit = async () => {
    const m = rentalEditModal;
    try {
      const payload = {
        productCode: m.productCode,
        quantity: Math.max(1, Number(m.quantity) || 1),
        advanceAmount: Number(m.advanceAmount) || 0,
        depositAmount: Number(m.depositAmount) || 0,
        rentAmount: Number(m.rentAmount) || 0,
        customerName: m.customerName.trim(),
        customerMobile: m.customerMobile.trim(),
        bookingDate: m.bookingDate,
        eventPeriodDays: Math.max(1, Number(m.eventPeriodDays) || 1),
      };
      const res = await axios.put(`${API}/rentals/${m.id}`, payload);
      setRentals(prev => prev.map(r => r.id === m.id ? res.data : r));
      setRentalEditModal(null);
      showToast('Rental Successfully updated');
    } catch (err) {
      setRentalEditError(err.response?.data?.error || 'Failed to update rental.');
      showToast(err.response?.data?.error || 'Failed to update rental.', 'error');
    }
  };

  const handleLogin = (token) => {
    setToken(token);
    // Strip any stale URL hash left from the session-expiry redirect, then
    // update React state directly — avoids an unreliable same-path reload.
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    setIsLoggedIn(true);
    setActivePage('home');
  };

  const handleLogout = () => {
    clearToken();
    window.location.reload();
  };

  if (!isLoggedIn) {
    return <Login onLogin={handleLogin} />;
  }

  const selectedCat = tenantCategories.find(c => c.name === form.category);
  const catAttrs = selectedCat?.attributes || [];
  // Quick-add buttons for the variant builder: Colour is always offered; any attribute the
  // tenant already defined for this category is offered too, as a suggestion source — never
  // a requirement (a brand-new attribute name can always be typed from scratch instead).
  const quickAddsForForm = [
    { label: 'Colour', name: 'Colour', suggestions: COLOR_PRESETS },
    ...(catAttrs.some(a => a.name.toLowerCase() === 'size') ? [] : [{ label: 'Size', name: 'Size', suggestions: SIZE_PRESETS }]),
    ...catAttrs.map(a => ({ label: a.name, name: a.name, suggestions: a.options })),
  ];

  const setFormGroups = (updater) => setForm(f => ({ ...f, variantGroups: typeof updater === 'function' ? updater(f.variantGroups) : updater }));
  const setFormCombinations = (updater) => setForm(f => ({ ...f, combinations: typeof updater === 'function' ? updater(f.combinations) : updater }));

  // Uploads each combination's own image(s) and returns a JSON map keyed by the combination's
  // comboKey — generalizes the old per-colour-photo mechanism to any attribute combination,
  // reusing the same /upload endpoint. Colour-only combos carry `imageSlots` (array — a colour
  // can have more than one photo, joined comma-separated like the general product images are);
  // every other variant combination still carries a single `imageSlot`, unchanged.
  const uploadComboImages = async (combinations) => {
    const result = {};
    for (const c of (combinations || [])) {
      if (Array.isArray(c.imageSlots)) {
        const urls = [];
        for (const slot of c.imageSlots) {
          if (slot.file) {
            const fd = new FormData();
            fd.append('file', slot.file);
            const res = await axios.post(`${API}/upload`, fd);
            urls.push(res.data.url);
          } else if (slot.serverUrl) {
            urls.push(slot.serverUrl); // unchanged — keep what was already saved
          }
        }
        if (urls.length) result[c.key] = urls.join(',');
      } else if (c.imageSlot?.file) {
        const fd = new FormData();
        fd.append('file', c.imageSlot.file);
        const res = await axios.post(`${API}/upload`, fd);
        result[c.key] = res.data.url;
      } else if (c.imageSlot?.serverUrl) {
        result[c.key] = c.imageSlot.serverUrl; // unchanged — keep what was already saved
      }
    }
    return Object.keys(result).length ? JSON.stringify(result) : null;
  };

  const uploadImages = async () => {
    const urls = [];
    for (const slot of imageSlots) {
      if (slot.file) {
        const fd = new FormData();
        fd.append('file', slot.file);
        const res = await axios.post(`${API}/upload`, fd);
        urls.push(res.data.url);
      }
    }
    return urls.join(',') || null;
  };

  const loadDigitalProducts = () => {
    axios.get(`${API}/digital-products`).then(r => setDigitalProducts(r.data)).catch(() => {});
  };

  const createProduct = async (e) => {
    e.preventDefault();
    try {
      const enabledCombos = form.combinations.filter(c => c.enabled);
      if (form.combinations.length > 0 && enabledCombos.length === 0) {
        showToast('All generated variants are disabled — enable at least one, or remove the variant groups.', 'error');
        return;
      }
      // Duplicate-SKU guard: check the already-loaded tenant product list AND the batch being
      // submitted right now, so a conflict is reported once, clearly, before any network call —
      // instead of failing partway through the create loop.
      if (enabledCombos.length > 0) {
        const existingSkus = new Set(products.map(p => p.sku?.toLowerCase()));
        const seenInBatch = new Set();
        for (const c of enabledCombos) {
          const sku = (c.sku || '').trim();
          if (!sku) { showToast('Every variant needs a SKU.', 'error'); return; }
          const lower = sku.toLowerCase();
          if (existingSkus.has(lower) || seenInBatch.has(lower)) {
            showToast(`SKU "${sku}" is already in use — please use a unique SKU for each variant.`, 'error');
            return;
          }
          seenInBatch.add(lower);
        }
      }

      const imageUrl = await uploadImages();
      const variantImagesJson = await uploadComboImages(enabledCombos);
      const isRental = form.productType === 'RENTAL';
      const basePricing = isRental
        ? { sellingPrice: null, mrp: null, depositAmount: Number(form.depositAmount) || 0, rentAmount: Number(form.rentAmount) || 0 }
        : { sellingPrice: Number(form.sellingPrice), mrp: Number(form.mrp), depositAmount: null, rentAmount: null };
      const base = {
        name: form.name, category: form.category, subcategory: null,
        purchasePrice: Number(form.purchasePrice), ...basePricing, stockQty: Number(form.stockQty),
        lowStockAlertQty: null, imageUrl, active: form.showToWebsite, festiveOffer: form.festiveOffer,
        hsnCode: form.hsnCode || null, gstRate: form.gstRate !== '' ? Number(form.gstRate) : null,
        trackStock: form.trackStock !== false,
        rentalAvailable: form.rentalAvailable, productType: form.productType,
        description: form.description || null,
        variantImages: variantImagesJson,
      };
      if (enabledCombos.length > 0) {
        for (const c of enabledCombos) {
          const colourVal = c.attrs.Colour || c.attrs.Color || null;
          const comboImageUrl = variantImagesJson ? JSON.parse(variantImagesJson)[c.key] : null;
          await axios.post(`${API}/products`, {
            ...base,
            sku: c.sku.trim(),
            purchasePrice: c.purchasePrice !== '' ? Number(c.purchasePrice) : base.purchasePrice,
            ...(isRental ? {} : {
              sellingPrice: c.sellingPrice !== '' ? Number(c.sellingPrice) : base.sellingPrice,
              mrp: c.mrp !== '' ? Number(c.mrp) : base.mrp,
            }),
            stockQty: c.stockQty !== '' ? Number(c.stockQty) : base.stockQty,
            active: c.active, trackStock: c.trackStock,
            imageUrl: combineImages(comboImageUrl, imageUrl),
            colorPhotoUrl: comboImageUrl || null,
            color: colourVal, size: c.attrs.Size || null,
            variantAttrs: JSON.stringify(c.attrs),
          });
        }
      } else {
        await axios.post(`${API}/products`, { ...base, sku: form.sku });
      }
      setForm(EMPTY_FORM);
      setImageSlots(makeEmptyImageSlots(maxPhotosForPlan(tenantInfo?.plan)));
      loadProducts();
      setShowAddForm(false);
      showToast('Product Successfully added');
    } catch (err) {
      const msg = err.response?.data?.error || err.message || '';
      showToast(msg.toLowerCase().includes('sku') && msg.toLowerCase().includes('exist')
        ? 'SKU already exist' : (msg || 'Failed to add product.'), 'error');
    }
  };

  const addProductToCart = (found) => {
    // Rental items have no selling price by design — they're booked (with deposit/rent
    // tracking) through the Rental page, not sold outright via Offline Billing.
    if (found.productType === 'RENTAL') {
      setScanError(`"${found.name}" is a Rental item — book it from the Rental page instead of Offline Billing.`);
      showToast(`${found.name} is a rental item — use the Rental page instead.`, 'error');
      setBarcode('');
      return;
    }
    // Client-side stock guard so the cashier finds out immediately rather than only after
    // clicking "Generate Bill". The backend's atomic decrementStock (see BillService) is
    // still the authoritative, concurrency-safe check at the moment of sale — this is only
    // an early warning, not a replacement for it.
    const trackedStock = found.trackStock !== false;
    const existingQty = cart.find(i => i.barcode === found.barcode)?.quantity || 0;
    if (trackedStock && existingQty + 1 > (found.stockQty ?? 0)) {
      const msg = `Only ${found.stockQty ?? 0} unit${(found.stockQty ?? 0) === 1 ? '' : 's'} of "${found.name}" in stock.`;
      setScanError(msg);
      showToast(msg, 'error');
      return;
    }
    setCart(prev => {
      const existing = prev.find(i => i.barcode === found.barcode);
      if (existing) return prev.map(i => i.barcode === found.barcode ? { ...i, quantity: i.quantity + 1 } : i);
      return [...prev, { barcode: found.barcode, name: found.name, quantity: 1, price: found.sellingPrice, gstRate: found.gstRate ?? null, hsnCode: found.hsnCode ?? null }];
    });
    setBarcode('');
    setScanError('');
  };

  const scanBarcode = async () => {
    // Guard against duplicate submissions from a rapid-fire barcode scanner or
    // repeated Enter/click while a lookup is already in flight.
    if (scanLoading) return;
    const input = barcode.trim();
    if (!input) {
      setScanError('Enter a barcode or SKU to scan.');
      return;
    }
    setScanError('');
    setScanLoading(true);
    try {
      // Single unified lookup: resolves a barcode, an exact variant SKU, or a base SKU
      // shared by multiple colour/size variants (returned as AMBIGUOUS for the picker).
      const res = await axios.get(`${API}/products/lookup`, { params: { code: input } });
      const { match, product, variants } = res.data;
      if (match === 'AMBIGUOUS') {
        setCatalogVariantModal({ canonical: variants[0], variants });
        setBarcode('');
      } else {
        addProductToCart(product);
      }
    } catch (err) {
      setScanError(err.response?.status === 404
        ? 'Product not found for barcode/SKU: ' + input
        : 'Could not look up this product. Please check your connection and try again.');
    } finally {
      setScanLoading(false);
      barcodeInputRef.current?.focus();
    }
  };

  const updateQty = (barcode, delta) => {
    setCart(prev =>
      prev.map(i => i.barcode === barcode ? { ...i, quantity: i.quantity + delta } : i)
          .filter(i => i.quantity > 0)
    );
  };

  const removeFromCart = (barcode) => {
    setCart(prev => prev.filter(i => i.barcode !== barcode));
  };

  // A product row's attribute map — prefers variantAttrs, falls back to the legacy color/size
  // columns for rows saved before variantAttrs existed, so old data keeps displaying correctly.
  const attrsOf = (row) => {
    if (row.variantAttrs) { try { return JSON.parse(row.variantAttrs); } catch {} }
    const a = {};
    if (row.color) a.Colour = row.color;
    if (row.size) a.Size = row.size;
    return a;
  };

  const openEdit = (p) => {
    const makeSlot = (url) => ({
      file: null,
      preview: url ? `${BACKEND}${url}` : null,
      serverUrl: url || null,
    });
    // The colour photo(s) live inside imageUrl too (for display elsewhere), so exclude them
    // here — otherwise they'd show twice: once in their own colour's tile, once in the general
    // images. colorPhotoUrl can itself be a comma-joined list (a colour with >1 photo), so
    // compare against the whole set, not a single string.
    const colourUrlSet = new Set((p.colorPhotoUrl || '').split(',').filter(Boolean));
    const existingUrls = (p.imageUrl || '').split(',').filter(Boolean).filter(u => !colourUrlSet.has(u));

    // Sibling variant products — same base SKU + category, created together as one family.
    // Generic across ANY attribute (not just colour) so Size×Pages etc. families are also
    // recognized: the picker shows the WHOLE family, and Save updates siblings in place
    // instead of trying to re-create them (which was crashing with "SKU already exists").
    const baseSku = baseSkuOf(p.sku);
    const siblings = products.filter(x => x.id !== p.id && x.category === p.category && baseSkuOf(x.sku) === baseSku);
    const family = [p, ...siblings];

    let variantImagesMap = {};
    family.forEach(f => { if (f.variantImages) { try { Object.assign(variantImagesMap, JSON.parse(f.variantImages)); } catch {} } });

    // Rebuild variant groups (name -> every distinct value seen across the family) from each
    // row's own attribute map, seeding suggestions from Colour presets / this category's
    // tenant-defined attribute options where available.
    const groupValues = {};
    family.forEach(row => {
      Object.entries(attrsOf(row)).forEach(([name, value]) => {
        if (!value) return;
        if (!groupValues[name]) groupValues[name] = [];
        if (!groupValues[name].includes(value)) groupValues[name].push(value);
      });
    });
    const catAttrsForCategory = (tenantCategories.find(c => c.name === p.category)?.attributes) || [];
    const variantGroups = Object.entries(groupValues).map(([name, values]) => ({
      name, values,
      suggestions: /colou?r/i.test(name)
        ? COLOR_PRESETS
        : (catAttrsForCategory.find(a => a.name.toLowerCase() === name.toLowerCase())?.options || []),
    }));

    const siblingByComboKey = {};
    family.forEach(row => { siblingByComboKey[comboKey(attrsOf(row))] = row; });

    const combinations = family.map(row => {
      const attrs = attrsOf(row);
      const key = comboKey(attrs);
      const imgUrl = variantImagesMap[key] || row.colorPhotoUrl || null;
      // imgUrl may be a single URL or a comma-joined list (a colour with multiple photos) —
      // imageSlot (singular, used by the generic matrix UI) always gets the first; imageSlots
      // (plural, used by the colour-only UI) gets all of them.
      const urls = imgUrl ? imgUrl.split(',').filter(Boolean) : [];
      return {
        key, attrs,
        sku: row.sku || '', purchasePrice: row.purchasePrice ?? '', sellingPrice: row.sellingPrice ?? '',
        mrp: row.mrp ?? '', stockQty: row.stockQty ?? 0,
        active: row.active ?? false, trackStock: row.trackStock !== false,
        enabled: true,
        imageSlot: urls.length ? makeSlot(urls[0]) : null,
        imageSlots: urls.map(makeSlot),
        existing: row,
      };
    });

    // Cap new upload slots to the plan's photo limit, but never drop existing photos (e.g. after a plan downgrade)
    const slotCount = Math.max(maxPhotosForPlan(tenantInfo?.plan), existingUrls.length);
    setEditModal({
      id: p.id,
      name: p.name,
      category: p.category || '',
      sku: p.sku || '',
      description: p.description ?? '',
      purchasePrice: p.purchasePrice ?? '',
      sellingPrice: p.sellingPrice ?? '',
      mrp: p.mrp ?? '',
      productType: p.productType || 'OTHER',
      depositAmount: p.depositAmount ?? '',
      rentAmount: p.rentAmount ?? '',
      stockQty: p.stockQty ?? 0,
      color: p.color || '', size: p.size || '', barcode: p.barcode,
      ownComboKey: comboKey(attrsOf(p)),
      variantGroups,
      combinations,
      siblingByComboKey,
      featured: p.featured ?? false,
      festiveOffer: p.festiveOffer ?? false,
      rentalAvailable: p.rentalAvailable ?? false,
      showToWebsite: p.active ?? false,
      imageSlots: Array.from({length: slotCount}, (_, i) => makeSlot(existingUrls[i])),
      hsnCode: p.hsnCode || '',
      gstRate: p.gstRate != null ? String(p.gstRate) : '',
      trackStock: p.trackStock !== false,
      discountEnabled: p.discountEnabled ?? false,
      discountType: p.discountType || 'PERCENT',
      discountValue: p.discountValue ?? '',
      discountStart: p.discountStart ? p.discountStart.slice(0,16) : '',
      discountEnd: p.discountEnd ? p.discountEnd.slice(0,16) : '',
    });
  };

  // The top "Stock Quantity" banner and this product's own entry in editModal.combinations
  // (matched by ownComboKey) are two separate state copies of the same value. performEditSave
  // reads the combinations[] copy whenever the product has any variant combination, so an edit
  // made only through this banner (the sole stock input in colour-only mode) was silently
  // discarded at save time. Keep both copies in sync at the source instead of guessing at save
  // time which one the user actually meant.
  const applyEditStockQty = (m, value) => ({
    ...m,
    stockQty: value,
    combinations: (m.combinations || []).map(c => c.key === m.ownComboKey ? { ...c, stockQty: value } : c),
  });

  // Removing a value that an existing sibling combination depended on never deleted that
  // product before (colour-only, pre-existing) — it just stayed out of the save, so reopening
  // Edit kept rediscovering it. Deleting it is real data loss (its own stock/barcode), so
  // confirm first instead of doing it silently. Generalized to any attribute combination.
  const saveEdit = async () => {
    const enabledKeys = new Set((editModal.combinations || []).filter(c => c.enabled).map(c => c.key));
    const removedExisting = Object.entries(editModal.siblingByComboKey || {})
      .filter(([key, row]) => row.id !== editModal.id && !enabledKeys.has(key));
    if (removedExisting.length === 0) {
      await performEditSave();
      return;
    }
    const labels = removedExisting.map(([, row]) => variantLabel(row) || row.sku).join(', ');
    setConfirmDialog({
      title: `Remove Variant${removedExisting.length > 1 ? 's' : ''}`,
      message: `Removing ${labels} will permanently delete ${removedExisting.length > 1 ? 'those variants' : 'that variant'} (SKU and stock included) — unless it already has order history, in which case it will be deactivated instead of deleted. This cannot be undone. Continue?`,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          for (const [, row] of removedExisting) {
            const res = await axios.delete(`${API}/products/${row.id}`);
            if (res.data?.deactivated) showToast(`"${row.sku}" has order history — deactivated instead of deleted.`);
          }
        } catch (err) {
          showToast('Failed to remove variant: ' + (err.response?.data?.error || err.message), 'error');
          return;
        }
        await performEditSave();
      }
    });
  };

  const performEditSave = async () => {
    try {
      const savedUrls = [];
      for (const slot of editModal.imageSlots) {
        if (slot.file) {
          const fd = new FormData();
          fd.append('file', slot.file);
          const r = await axios.post(`${API}/upload`, fd);
          savedUrls.push(r.data.url);
        } else if (slot.serverUrl) {
          savedUrls.push(slot.serverUrl);
        }
      }
      const imageUrl = savedUrls.join(',') || null;
      const isRental = editModal.productType === 'RENTAL';
      const pricing = isRental
        ? { sellingPrice: null, mrp: null, depositAmount: Number(editModal.depositAmount) || 0, rentAmount: Number(editModal.rentAmount) || 0 }
        : { sellingPrice: Number(editModal.sellingPrice), mrp: Number(editModal.mrp), depositAmount: null, rentAmount: null };
      const base = {
        name: editModal.name,
        description: editModal.description,
        category: editModal.category,
        purchasePrice: Number(editModal.purchasePrice),
        ...pricing,
        productType: editModal.productType || 'OTHER',
        stockQty: Number(editModal.stockQty),
        lowStockAlertQty: null,
        featured: editModal.featured,
        festiveOffer: editModal.festiveOffer ?? false,
        rentalAvailable: editModal.rentalAvailable ?? false,
        active: editModal.showToWebsite,
        hsnCode: editModal.hsnCode || null,
        gstRate: editModal.gstRate !== '' && editModal.gstRate != null ? Number(editModal.gstRate) : null,
        trackStock: editModal.trackStock !== false,
        discountEnabled: editModal.discountEnabled ?? false,
        discountType: editModal.discountEnabled ? (editModal.discountType || 'PERCENT') : null,
        discountValue: editModal.discountEnabled && editModal.discountValue !== '' ? Number(editModal.discountValue) : null,
        discountStart: editModal.discountEnabled && editModal.discountStart ? editModal.discountStart : null,
        discountEnd: editModal.discountEnabled && editModal.discountEnd ? editModal.discountEnd : null,
      };

      const enabledCombos = (editModal.combinations || []).filter(c => c.enabled);

      // Duplicate-SKU guard: a combo keeping its own existing SKU is fine; only flag a SKU
      // that collides with some OTHER product (in this tenant) or another row in this batch.
      if (enabledCombos.length > 0) {
        const familyIds = new Set((editModal.combinations || []).map(c => c.existing?.id).filter(Boolean));
        const existingSkus = new Set(products.filter(p => !familyIds.has(p.id)).map(p => p.sku?.toLowerCase()));
        const seenInBatch = new Set();
        for (const c of enabledCombos) {
          const sku = (c.sku || '').trim();
          if (!sku) { showToast('Every variant needs a SKU.', 'error'); return; }
          const lower = sku.toLowerCase();
          if (existingSkus.has(lower) || seenInBatch.has(lower)) {
            showToast(`SKU "${sku}" is already in use — please use a unique SKU for each variant.`, 'error');
            return;
          }
          seenInBatch.add(lower);
        }
      }

      if (enabledCombos.length === 0) {
        // No variant groups defined — plain single-product edit.
        await axios.put(`${API}/products/${editModal.id}`, {
          ...base, color: null, size: null, variantAttrs: null,
          sku: editModal.sku, barcode: editModal.barcode, imageUrl, colorPhotoUrl: null,
        });
      } else {
        const variantImagesJson = await uploadComboImages(enabledCombos);
        const imagesMap = variantImagesJson ? JSON.parse(variantImagesJson) : {};

        // Whichever enabled combination still matches this product's own original attribute
        // set stays on this product's id; if that combination was removed, this id is
        // repurposed for the first remaining combo without an existing match of its own
        // (same fallback the old colour-only code used: "stays on this product; if
        // deselected, keep whatever's first").
        const primary = enabledCombos.find(c => c.key === editModal.ownComboKey)
          || enabledCombos.find(c => !c.existing || c.existing.id === editModal.id)
          || enabledCombos[0];

        for (const c of enabledCombos) {
          const comboImageUrl = imagesMap[c.key] || null;
          const payload = {
            ...base,
            purchasePrice: c.purchasePrice !== '' ? Number(c.purchasePrice) : base.purchasePrice,
            ...(isRental ? {} : {
              sellingPrice: c.sellingPrice !== '' ? Number(c.sellingPrice) : base.sellingPrice,
              mrp: c.mrp !== '' ? Number(c.mrp) : base.mrp,
            }),
            stockQty: c.stockQty !== '' ? Number(c.stockQty) : base.stockQty,
            active: c.active, trackStock: c.trackStock,
            color: c.attrs.Colour || c.attrs.Color || null, size: c.attrs.Size || null,
            variantAttrs: JSON.stringify(c.attrs),
            sku: c.sku.trim(),
            imageUrl: combineImages(comboImageUrl, imageUrl),
            colorPhotoUrl: comboImageUrl || null,
          };
          if (c.key === primary.key) {
            await axios.put(`${API}/products/${editModal.id}`, { ...payload, barcode: editModal.barcode });
          } else if (c.existing) {
            await axios.put(`${API}/products/${c.existing.id}`, { ...payload, barcode: c.existing.barcode });
          } else {
            await axios.post(`${API}/products`, payload);
          }
        }
      }
    } catch (err) {
      const msg = err.response?.data?.error || '';
      showToast(msg.toLowerCase().includes('sku') && msg.toLowerCase().includes('exist')
        ? 'SKU already exist' : (msg || 'Failed to save changes.'), 'error');
      return;
    }
    setEditModal(null);
    loadProducts();
    showToast('Product Successfully updated');
  };

  // Resolves the discount field (₹ or %) down to a plain rupee amount, capped at the subtotal.
  const calcDiscount = (subtotal) => {
    const v = Number(discountInput) || 0;
    if (discountType === 'PERCENT') return Math.min(subtotal * Math.min(v, 100) / 100, subtotal);
    return Math.min(v, subtotal);
  };

  const lookupCustomerByMobile = async (mobile) => {
    try {
      const res = await axios.get(`${API}/bills/customer-by-mobile/${mobile}`);
      if (res.data?.customerName) {
        setCustNameInput(res.data.customerName);
        setCustLookupFound(true);
      } else {
        setCustLookupFound(false);
      }
    } catch {
      setCustLookupFound(false);
    }
  };

  const generateBill = async (customerName, customerMobile, pmtType, pmtSplitEntries) => {
    try {
      const subtotal = cart.reduce((s, i) => s + Number(i.price) * i.quantity, 0);
      const discountAmount = calcDiscount(subtotal);
      const isSplit = pmtType === 'SPLIT' && pmtSplitEntries && pmtSplitEntries.length > 0;
      const payload = {
        customerName: (customerName || '').trim() || 'Walk-in Customer',
        customerMobile: (customerMobile || '').trim(),
        discountAmount,
        paymentMode: isSplit ? null : pmtType,
        splitPayments: isSplit
          ? pmtSplitEntries.map(e => ({ method: e.method, amount: parseFloat(e.amount) }))
          : null,
        items: cart.map(i => ({ barcode: i.barcode, quantity: i.quantity }))
      };
      const res = await axios.post(`${API}/bills`, payload);
      setLastBill(res.data);
      setLastBillId(res.data.id);
      setBills(prev => [...prev, res.data]);
      setCart([]);
      setDiscountInput('');
      setDiscountType('AMOUNT');
      setBillError('');
      loadProducts();
      printBillReceipt(res.data, tenantInfo?.name, { phone: tenantInfo?.phoneNumber, address: tenantInfo?.shopAddress });
      // Refocus the barcode field for the next customer. lastBill stays visible so
      // the cashier can still regenerate the receipt; they dismiss it with the × button.
      setTimeout(() => {
        barcodeInputRef.current?.focus();
      }, 3000);
      showToast('Bill Successfully generated');
    } catch {
      setBillError('Failed to generate bill. Please check backend is running and try again.');
      showToast('Failed to generate bill. Please check backend is running and try again.', 'error');
    }
  };

  const PAGE_SIZE = 10;
  const isSearching = inventorySearch.trim().length > 0;
  const searchQuery = inventorySearch.trim().toLowerCase();

  const matchesInventorySearch = (p) =>
    !isSearching ||
    p.name?.toLowerCase().includes(searchQuery) ||
    p.sku?.toLowerCase().includes(searchQuery) ||
    p.barcode?.toLowerCase().includes(searchQuery) ||
    variantLabel(p).toLowerCase().includes(searchQuery) ||
    p.category?.toLowerCase().includes(searchQuery);

  const filteredProducts = products.filter(matchesInventorySearch);

  // Group ANY variant siblings (same category + base SKU — the product's "parent" identity,
  // never the display name) into one family — every product always renders as a single parent
  // row with its variants nested underneath, search or not. Generic across every attribute
  // (Colour, Size, Pages, Material, …), not just colour — a product's siblings may differ by
  // any variant dimension and are still recognized as one family here.
  const productFamilies = (() => {
    const seen = new Set();
    const result = [];
    for (const p of products) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const baseSku = baseSkuOf(p.sku);
      const siblings = products.filter(x => x.category === p.category && baseSkuOf(x.sku) === baseSku);
      if (siblings.length > 1) {
        siblings.forEach(s => seen.add(s.id));
        result.push({ isSingle: false, products: siblings.sort((a, b) => variantLabel(a).localeCompare(variantLabel(b))) });
        continue;
      }
      result.push({ isSingle: true, products: [p] });
    }
    return result;
  })();

  // While searching, only keep families with at least one matching variant — but still show
  // every variant in that family (not just the one that matched), auto-expanded below.
  const visibleFamilies = isSearching
    ? productFamilies.filter(f => f.products.some(matchesInventorySearch))
    : productFamilies;

  const totalVariantCount = products.length;
  const uniqueProductCount = productFamilies.length;

  const totalPages = isSearching ? 1 : Math.ceil(visibleFamilies.length / PAGE_SIZE);
  const displayedFamilies = isSearching
    ? visibleFamilies
    : visibleFamilies.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const pageNumbers = (() => {
    if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
    const near = new Set([1, totalPages, currentPage, currentPage - 1, currentPage + 1].filter(p => p >= 1 && p <= totalPages));
    const sorted = [...near].sort((a, b) => a - b);
    const result = [];
    let prev = 0;
    for (const p of sorted) {
      if (p - prev > 1) result.push('…');
      result.push(p);
      prev = p;
    }
    return result;
  })();

  // ── Stock alerts ──
  const lowStockItems  = products.filter(p => p.trackStock !== false && (p.stockQty ?? 0) < 5);
  const criticalItems  = lowStockItems.filter(p => p.stockQty === 0);
  const warningItems   = lowStockItems.filter(p => p.stockQty > 0);

  // ── Reports state ──
  const [rptStats, setRptStats] = useState(null);
  const [rptLoading, setRptLoading] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const [rptFrom, setRptFrom] = useState('');
  const [rptTo,   setRptTo]   = useState('');
  const [rptRange, setRptRange] = useState('all');

  const loadReports = async (from, to) => {
    setRptLoading(true);
    try {
      const params = [];
      if (from) params.push(`from=${from}`);
      if (to)   params.push(`to=${to}`);
      const res = await axios.get(`${API}/admin/reports${params.length ? '?' + params.join('&') : ''}`);
      setRptStats(res.data);
    } catch(e) {} finally { setRptLoading(false); }
  };

  const applyRange = (range) => {
    setRptRange(range);
    const now = new Date();
    const fmt = d => d.toISOString().slice(0,10);
    if (range === 'today') { const t = fmt(now); setRptFrom(t); setRptTo(t); loadReports(t, t); }
    else if (range === 'week') { const s = new Date(now); s.setDate(now.getDate()-6); setRptFrom(fmt(s)); setRptTo(fmt(now)); loadReports(fmt(s), fmt(now)); }
    else if (range === 'month') { const s = new Date(now.getFullYear(), now.getMonth(), 1); setRptFrom(fmt(s)); setRptTo(fmt(now)); loadReports(fmt(s), fmt(now)); }
    else if (range === 'year')  { const s = new Date(now.getFullYear(), 0, 1); setRptFrom(fmt(s)); setRptTo(fmt(now)); loadReports(fmt(s), fmt(now)); }
    else { setRptFrom(''); setRptTo(''); loadReports('', ''); }
  };

  // Load reports when navigating to reports page
  // (handled in the useEffect below with activePage dependency)

  const fmt = v => Number(v || 0).toLocaleString('en-IN', {maximumFractionDigits:2});

  // Legacy POS-only stats (kept for backward compat with chart)
  const totalRevenue  = bills.reduce((s, b) => s + Number(b.grandTotal  || 0), 0);
  const totalBills    = bills.length;
  const avgBill       = totalBills > 0 ? totalRevenue / totalBills : 0;

  return (
    <div className={`app-layout${sidebarOpen ? ' sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}`} onClick={() => { showNotif && setShowNotif(false); showOrderNotif && setShowOrderNotif(false); invMenuOpen && setInvMenuOpen(null); }}>

      {/* Mobile sidebar overlay */}
      {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />}

      {/* ── Sidebar ── */}
      <nav className="sidebar">
        <div className="sidebar-brand">
          <div style={{position:'relative',flexShrink:0}}>
            {tenantInfo?.logoUrl
              ? <img src={logoSrc} alt="logo" className="sidebar-logo-img"
                  onError={e => { e.currentTarget.onerror = null; e.currentTarget.style.display = 'none'; }} />
              : <div className="sidebar-logo-img" style={{display:'flex',alignItems:'center',justifyContent:'center',background:'rgba(255,255,255,0.15)'}}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.7)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/></svg></div>
            }
            <button title="Edit shop name & logo" onClick={() => { setShopEditModal({name: tenantInfo?.name || '', address: tenantInfo?.shopAddress || '', phoneNumber: tenantInfo?.phoneNumber || '', bankAccountNumber: tenantInfo?.bankAccountNumber || '', confirmBankAccountNumber: tenantInfo?.bankAccountNumber || '', bankAccountHolderName: tenantInfo?.bankAccountHolderName || '', bankIfscCode: tenantInfo?.bankIfscCode || '', bankBranchName: tenantInfo?.bankBranchName || '', razorpayMerchantKeyId: tenantInfo?.razorpayMerchantKeyId || '', razorpayMerchantKeySecret: '', gstin: tenantInfo?.gstin || '', gstRegistered: tenantInfo?.gstRegistered || false, supplyType: tenantInfo?.supplyType || 'INTRA', allowConfirmedOrderCancellation: tenantInfo?.allowConfirmedOrderCancellation !== false}); setRzpHelpOpen(false); setShopLogoFile(null); setShopLogoPreview(null); }}
              style={{position:'absolute',bottom:-4,right:-4,width:20,height:20,background:'#fff',border:'1.5px solid #d1d5db',borderRadius:'50%',cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',fontSize:11,padding:0,lineHeight:1}}>
              ✏️
            </button>
          </div>
          <div>
            <div className="sidebar-title">{tenantInfo?.name || getSubdomain().replace(/[-_]/g,' ').replace(/\b\w/g,c=>c.toUpperCase())}</div>
            {tenantInfo?.plan && <div className="sidebar-sub">{tenantInfo.plan} Plan</div>}
          </div>
        </div>

        {isLocalDev && (
          <div style={{margin:'8px 12px 0',padding:'9px 11px',background:'#FEF9C3',border:'1.5px solid #FCD34D',borderRadius:8,fontSize:11.5,lineHeight:1.4}}>
            <div style={{fontWeight:700,color:'#78350F',marginBottom:3}}>⚠ Local dev environment</div>
            <div style={{color:'#92400E',marginBottom:6}}>Products saved here go to your <strong>local database</strong> and will <strong>not</strong> appear on your live storefront.</div>
            <a href={'https://' + getSubdomain() + '.theshopclaude.com'} target="_blank" rel="noreferrer"
              style={{color:'var(--burgundy)',fontWeight:600,textDecoration:'none',fontSize:11.5}}>
              → Manage production store
            </a>
          </div>
        )}

        <div className="sidebar-nav">
          <span className="nav-group-label">Overview</span>
          <button className={`nav-item ${activePage==='home'?'nav-active':''}`} onClick={() => { setActivePage('home'); setSidebarOpen(false); }} data-label="Home" title="Home">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg></span>
            <span className="nav-label">Home</span>
          </button>
          <button className={`nav-item ${activePage==='reports'?'nav-active':''}`} onClick={() => { setActivePage('reports'); setSidebarOpen(false); }} data-label="Reports" title="Reports">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg></span>
            <span className="nav-label">Reports</span>
          </button>
          <span className="nav-group-label">Commerce</span>
          <button className={`nav-item ${activePage==='orders'?'nav-active':''}`} onClick={() => { setActivePage('orders'); setSidebarOpen(false); }} data-label="Orders" title="Orders">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/></svg></span>
            <span className="nav-label">Orders</span>
          </button>
          <button className={`nav-item ${activePage==='customers'?'nav-active':''}`} onClick={() => { setActivePage('customers'); setSidebarOpen(false); }} data-label="Customer Data" title="Customer Data">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg></span>
            <span className="nav-label">Customers</span>
          </button>
          <span className="nav-group-label">Inventory</span>
          <button className={`nav-item ${activePage==='alerts'?'nav-active':''}`} onClick={() => { setActivePage('alerts'); setSidebarOpen(false); }} data-label="Stock Alerts" title="Stock Alerts">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg></span>
            <span className="nav-label">Stock Alerts</span>
            {lowStockItems.length > 0 && <span className="alert-count-badge nav-badge" style={{marginLeft:6}}>{lowStockItems.length}</span>}
          </button>
          <button className={`nav-item ${activePage==='print-labels'?'nav-active':''}`} onClick={() => { setActivePage('print-labels'); setSidebarOpen(false); setBulkSelectedIds(new Set()); }} data-label="Print Labels" title="Print Labels">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg></span>
            <span className="nav-label">Print Labels</span>
          </button>
          <span className="nav-group-label">Operations</span>
          <button className={`nav-item ${activePage==='returns'?'nav-active':''}`} onClick={() => { setActivePage('returns'); setSidebarOpen(false); }} data-label="Sales Returns" title="Sales Returns">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 102.13-9.36L1 10"/></svg></span>
            <span className="nav-label">Sales Returns</span>
          </button>
          <button className={`nav-item ${activePage==='damage'?'nav-active':''}`} onClick={() => { setActivePage('damage'); setSidebarOpen(false); }} data-label="Damage Stock" title="Damage Stock">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg></span>
            <span className="nav-label">Damage Stock</span>
          </button>
          <button className={`nav-item ${activePage==='expenses'?'nav-active':''}`} onClick={() => { setActivePage('expenses'); setSidebarOpen(false); }} data-label="Expenses" title="Expenses">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg></span>
            <span className="nav-label">Expenses</span>
          </button>
          <button className={`nav-item ${activePage==='offers'?'nav-active':''}`} onClick={() => { setActivePage('offers'); setSidebarOpen(false); }} data-label="Offers & Combos" title="Offers & Combos">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg></span>
            <span className="nav-label">Offers &amp; Combos</span>
          </button>
          <span className="nav-group-label">Account</span>
          <button className={`nav-item ${activePage==='plan'?'nav-active':''}`} onClick={() => { setActivePage('plan'); setSidebarOpen(false); }} data-label="My Plan" title="My Plan">
            <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg></span>
            <span className="nav-label">My Plan</span>
          </button>
          {tenantInfo?.subdomain === 'gosuas' && (
            <button className={`nav-item ${activePage==='rental'?'nav-active':''}`} onClick={() => { setActivePage('rental'); setSidebarOpen(false); }} data-label="Rental" title="Rental">
              <span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 11-7.778 7.778 5.5 5.5 0 017.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg></span>
              <span className="nav-label">Rental</span>
            </button>
          )}
        </div>

        {lowStockItems.length > 0 && (
          <div className="sidebar-alerts">
            <div className="sidebar-alert-title"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0}}><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> Stock Alerts <span className="alert-count-badge">{lowStockItems.length}</span></div>
            {criticalItems.slice(0,3).map(p => (
              <div key={p.id} className="sb-alert-item sb-critical">
                <span className="sb-alert-name">{p.name}{variantLabel(p) ? ` (${variantLabel(p)})` : ''}</span>
                <span className="sb-alert-tag">OUT</span>
              </div>
            ))}
            {warningItems.slice(0,3).map(p => (
              <div key={p.id} className="sb-alert-item sb-warning">
                <span className="sb-alert-name">{p.name}{variantLabel(p) ? ` (${variantLabel(p)})` : ''}</span>
                <span className="sb-alert-tag">{p.stockQty}</span>
              </div>
            ))}
            {lowStockItems.length > 6 && <div className="sb-alert-more">+{lowStockItems.length-6} more items</div>}
          </div>
        )}

        <button className="sidebar-logout" onClick={() => { handleLogout(); setSidebarOpen(false); }} title="Logout"><span className="nav-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg></span><span className="nav-label">Logout</span></button>
      </nav>

      {/* ── Main area ── */}
      <div className="main-area">

        {/* Top header bar */}
        <div className="top-header">
          <button className="hamburger-btn" onClick={e => { e.stopPropagation(); setSidebarOpen(o => !o); }}>
            {sidebarOpen
              ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
            }
          </button>
          <button className="sidebar-toggle-btn" onClick={toggleSidebarCollapse} title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {sidebarCollapsed ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2"/>
                <line x1="9" y1="3" x2="9" y2="21"/>
                <polyline points="11 9 15 12 11 15"/>
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2"/>
                <line x1="9" y1="3" x2="9" y2="21"/>
                <polyline points="15 9 11 12 15 15"/>
              </svg>
            )}
          </button>
          <h2 className="page-title">{{ home:'Home', reports:'Reports', customers:'Customers', orders:'Orders', rental:'Rental', alerts:'Stock Alerts', 'print-labels':'Print Labels', plan:'My Plan & Billing', returns:'Sales Returns', damage:'Damage Stock', expenses:'Expenses', offers:'Offers & Combos' }[activePage] || 'Home'}</h2>
          <div className="header-right" onClick={e => e.stopPropagation()}>
            <a href={`https://${tenantInfo?.subdomain ?? getSubdomain()}.theshopclaude.com/shops`} target="_blank" rel="noreferrer"
              title="Visit your store"
              className="header-icon-btn">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/></svg>
            </a>
            <div className="notif-wrap">
              <button className="notif-btn" onClick={() => setShowNotif(s => !s)}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
                {lowStockItems.length > 0 && (
                  <span className={`notif-badge ${criticalItems.length > 0 ? 'badge-critical' : 'badge-warning'}`}>
                    {lowStockItems.length}
                  </span>
                )}
              </button>
              {showNotif && (
                <div className="notif-dropdown">
                  <div className="notif-hdr">Stock Alerts</div>
                  {lowStockItems.length === 0 && <div className="notif-empty">✓ All items are well-stocked</div>}
                  {criticalItems.length > 0 && <>
                    <div className="notif-section-lbl critical-lbl">Out of Stock</div>
                    {criticalItems.map(p => (
                      <div key={p.id} className="notif-row">
                        <span>{p.name}{variantLabel(p) ? ` (${variantLabel(p)})` : ''}</span>
                        <span className="notif-stock-tag out-tag">OUT</span>
                      </div>
                    ))}
                  </>}
                  {warningItems.length > 0 && <>
                    <div className="notif-section-lbl warning-lbl">Low Stock (&lt;5 units)</div>
                    {warningItems.map(p => (
                      <div key={p.id} className="notif-row">
                        <span>{p.name}{variantLabel(p) ? ` (${variantLabel(p)})` : ''}</span>
                        <span className="notif-stock-tag low-tag">{p.stockQty} left</span>
                      </div>
                    ))}
                  </>}
                </div>
              )}
            </div>
            <div className="notif-wrap">
              <button className="notif-btn" onClick={() => setShowOrderNotif(s => !s)} title="Order updates">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 16l5 5"/><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/></svg>
                {unreadOrderNotifCount > 0 && (
                  <span className="notif-badge badge-critical">{unreadOrderNotifCount}</span>
                )}
              </button>
              {showOrderNotif && (
                <div className="notif-dropdown">
                  <div className="notif-hdr">Order Updates</div>
                  {orderNotifications.length === 0 && <div className="notif-empty">No order cancellations yet</div>}
                  {orderNotifications.map(n => (
                    <div key={n.id} className="notif-row" style={{display:'block',cursor:'pointer',padding:'9px 14px',background: n.read ? 'transparent' : '#FFF7ED'}}
                      onClick={() => openOrderFromNotification(n)}>
                      <div style={{fontWeight:700,color:'#1f2937'}}>Order {n.orderNo} cancelled</div>
                      <div style={{color:'#6B7280',marginTop:2}}>{formatCancelReason(n.cancellationReason)} · ₹{Number(n.amount||0).toLocaleString('en-IN',{maximumFractionDigits:2})}</div>
                      <div style={{color:'#9CA3AF',fontSize:11,marginTop:2}}>{n.createdAt ? new Date(n.createdAt).toLocaleString('en-IN') : ''}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ── HOME PAGE ── */}
        {activePage === 'home' && <div className="page-content">

        {/* Dashboard welcome + stats */}
        {(() => {
          const todayStr = istDateStr(new Date());
          const todayBills = bills.filter(b => {
            const d = billDateObj(b.billDate);
            return d && istDateStr(d) === todayStr;
          });
          const todayRevenue = todayBills.reduce((s, b) => s + Number(b.grandTotal || 0), 0);
          const shopName = tenantInfo?.name || getSubdomain().replace(/[-_]/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
          const storeUrl = `https://${tenantInfo?.subdomain ?? getSubdomain()}.theshopclaude.com/shops`;
          return (
            <>
              <div className="dash-welcome">
                <div className="dash-welcome-text">
                  <div className="dash-welcome-greeting">Welcome back</div>
                  <div className="dash-welcome-name">{shopName}</div>
                  {tenantInfo?.plan && <div className="dash-welcome-plan"><svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg> {tenantInfo.plan} Plan</div>}
                </div>
                <div className="dash-welcome-actions">
                  <a href={storeUrl} target="_blank" rel="noreferrer" className="dash-storefront-btn">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/></svg>
                    View Storefront
                  </a>
                </div>
              </div>
              <div className="dash-stats">
                <div className="dash-stat-tile">
                  <div className="dash-stat-icon dash-stat-icon--revenue"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--burgundy)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg></div>
                  <div className="dash-stat-body">
                    {billsLoading ? <div className="dash-stat-skel" style={{width:'70%'}} /> : <div className="dash-stat-value">₹{Number(todayRevenue).toLocaleString('en-IN',{maximumFractionDigits:0})}</div>}
                    <div className="dash-stat-label">Today's Revenue</div>
                    {billsLoading ? <div className="dash-stat-skel" style={{width:'50%'}} /> : <div className="dash-stat-sub">{todayBills.length} bill{todayBills.length !== 1 ? 's' : ''} today</div>}
                  </div>
                </div>
                <div className="dash-stat-tile">
                  <div className="dash-stat-icon dash-stat-icon--bills"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--c-teal)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg></div>
                  <div className="dash-stat-body">
                    {billsLoading ? <div className="dash-stat-skel" style={{width:'45%'}} /> : <div className="dash-stat-value">{bills.length.toLocaleString('en-IN')}</div>}
                    <div className="dash-stat-label">Total Bills</div>
                    <div className="dash-stat-sub">all time</div>
                  </div>
                </div>
                <div className="dash-stat-tile">
                  <div className="dash-stat-icon dash-stat-icon--products"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--c-amber)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="16.5" y1="9.4" x2="7.5" y2="4.21"/><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 002 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></div>
                  <div className="dash-stat-body">
                    {productsLoading ? <div className="dash-stat-skel" style={{width:'45%'}} /> : <div className="dash-stat-value">{products.length.toLocaleString('en-IN')}</div>}
                    <div className="dash-stat-label">Products</div>
                    {productsLoading ? <div className="dash-stat-skel" style={{width:'60%'}} /> : <div className="dash-stat-sub">{products.filter(p => (p.stockQty ?? 0) > 0).length} in stock</div>}
                  </div>
                </div>
                <div className={`dash-stat-tile${lowStockItems.length > 0 ? ' dash-stat-tile--alert' : ''}`}>
                  <div className="dash-stat-icon dash-stat-icon--alerts"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={lowStockItems.length > 0 ? 'var(--c-red)' : 'var(--c-emerald)'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></div>
                  <div className="dash-stat-body">
                    {productsLoading ? <div className="dash-stat-skel" style={{width:'30%'}} /> : <div className="dash-stat-value">{lowStockItems.length}</div>}
                    <div className="dash-stat-label">Stock Alerts</div>
                    {productsLoading ? <div className="dash-stat-skel" style={{width:'65%'}} /> : <div className="dash-stat-sub">{criticalItems.length > 0 ? `${criticalItems.length} out of stock` : lowStockItems.length === 0 ? 'All well-stocked' : 'low stock items'}</div>}
                  </div>
                </div>
              </div>
            </>
          );
        })()}

        <div className="pos-layout">
        <section className="pos-billing">
          <h2>Offline Billing</h2>
          <div className="barcode-row">
            <input
              ref={barcodeInputRef}
              placeholder="Scan barcode or enter SKU"
              autoFocus
              value={barcode}
              disabled={scanLoading}
              onChange={e => setBarcode(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && scanBarcode()}
            />
            <button onClick={scanBarcode} disabled={scanLoading}>{scanLoading ? 'Looking up…' : 'Add to Cart'}</button>
          </div>
          {scanError && <p className="error-msg">{scanError}</p>}

          <ul className="cart-list">
            {cart.length === 0 && <li className="cart-empty">No items in cart</li>}
            {cart.map((i, idx) => (
              <li key={idx}>
                <span className="cart-name">{i.name}</span>
                <div className="cart-controls">
                  <button className="qty-btn" onClick={() => updateQty(i.barcode, -1)}>−</button>
                  <span className="qty-num">{i.quantity}</span>
                  <button className="qty-btn" onClick={() => updateQty(i.barcode, 1)}>+</button>
                  <span className="cart-price">₹{(Number(i.price) * i.quantity).toFixed(2)}</span>
                  <button className="remove-btn" onClick={() => removeFromCart(i.barcode)}>✕</button>
                </div>
              </li>
            ))}
          </ul>

          {cart.length > 0 && (() => {
            const subtotal = cart.reduce((s, i) => s + Number(i.price) * i.quantity, 0);
            const discount = calcDiscount(subtotal);
            return (
              <>
                <div className="discount-row">
                  <span>Discount <em>optional</em></span>
                  <div className="discount-input-group">
                    <select value={discountType} onChange={e => setDiscountType(e.target.value)}>
                      <option value="AMOUNT">₹</option>
                      <option value="PERCENT">%</option>
                    </select>
                    <input type="number" min="0" max={discountType === 'PERCENT' ? 100 : subtotal} placeholder="0"
                      value={discountInput} onChange={e => setDiscountInput(e.target.value)} />
                  </div>
                </div>
                {discount > 0 && (
                  <div className="cart-total-row cart-subtotal-row">
                    <span>Subtotal</span>
                    <span>₹{subtotal.toFixed(2)}</span>
                  </div>
                )}
                {discount > 0 && (
                  <div className="cart-total-row cart-subtotal-row">
                    <span>Discount{discountType === 'PERCENT' ? ` (${Number(discountInput)||0}%)` : ''}</span>
                    <span>− ₹{discount.toFixed(2)}</span>
                  </div>
                )}
                <div className="cart-total-row">
                  <span>Total</span>
                  <strong>₹{(subtotal - discount).toFixed(2)}</strong>
                </div>
                {tenantInfo?.gstRegistered && (() => {
                  const grandTotal = subtotal - discount;
                  const isInter = tenantInfo?.supplyType === 'INTER';
                  // Round intermediate values to 2dp, mirroring backend BigDecimal arithmetic.
                  // This ensures the cart preview matches the saved receipt exactly.
                  const r2 = v => Math.round(v * 100) / 100;
                  let totalTaxable = 0, totalCgst = 0, totalSgst = 0, totalIgst = 0;
                  cart.forEach(i => {
                    const rate = i.gstRate ? Number(i.gstRate) : 0;
                    const effectiveLine = r2((Number(i.price) * i.quantity) * (subtotal > 0 ? grandTotal / subtotal : 1));
                    if (rate > 0) {
                      const taxable = r2(effectiveLine / (1 + rate / 100));
                      const gst = r2(effectiveLine - taxable);
                      totalTaxable = r2(totalTaxable + taxable);
                      if (isInter) {
                        totalIgst = r2(totalIgst + gst);
                      } else {
                        // Use floor for CGST (matches backend RoundingMode.FLOOR) so CGST+SGST=GST
                        const cgst = Math.floor(gst * 50) / 100;
                        const sgst = r2(gst - cgst);
                        totalCgst = r2(totalCgst + cgst);
                        totalSgst = r2(totalSgst + sgst);
                      }
                    } else {
                      totalTaxable = r2(totalTaxable + effectiveLine);
                    }
                  });
                  const totalGst = r2(totalCgst + totalSgst + totalIgst);
                  if (totalGst === 0) return null;
                  return (
                    <div className="gst-breakdown">
                      <div className="cart-total-row gst-row"><span>Taxable Value</span><span>₹{totalTaxable.toFixed(2)}</span></div>
                      {isInter
                        ? <div className="cart-total-row gst-row"><span>IGST</span><span>₹{totalIgst.toFixed(2)}</span></div>
                        : <><div className="cart-total-row gst-row"><span>CGST</span><span>₹{totalCgst.toFixed(2)}</span></div>
                           <div className="cart-total-row gst-row"><span>SGST</span><span>₹{totalSgst.toFixed(2)}</span></div></>
                      }
                      <div className="cart-total-row gst-row gst-total-row"><span>Total GST</span><span>₹{totalGst.toFixed(2)}</span></div>
                    </div>
                  );
                })()}
              </>
            );
          })()}

          <button disabled={!cart.length} onClick={() => { setCustNameInput(''); setCustMobileInput(''); setCustLookupFound(false); setPaymentType('CASH'); setSplitEntries([{ method: 'CASH', amount: '' }]); setSplitError(''); setCustModal(true); }}>Generate Bill</button>
          {billError && <p className="error-msg">{billError}</p>}

          {lastBill && (
            <div className="bill-result">
              <div className="bill-result-header">
                <span className="bill-result-title">Bill Generated</span>
                <button className="bill-result-dismiss" title="Dismiss" onClick={() => { setLastBill(null); setLastBillId(null); barcodeInputRef.current?.focus(); }}>×</button>
              </div>
              <div className="bill-result-row">
                <span>Bill No:</span><strong>{lastBill.billNo || '—'}</strong>
              </div>
              <div className="bill-result-row">
                <span>Total:</span><strong>₹{fmt(lastBill.grandTotal)}</strong>
              </div>
              <div className="bill-result-row">
                <span>Status:</span><span className="paid-badge">{lastBill.paymentStatus || 'PAID'}</span>
              </div>
              <button className="print-again-btn" onClick={() => printBillReceipt(lastBill, tenantInfo?.name, { phone: tenantInfo?.phoneNumber, address: tenantInfo?.shopAddress })}>
                🖨 Reprint Receipt
              </button>
              <button className="regenerate-bill-btn" onClick={() => printBillReceipt(lastBill, tenantInfo?.name, { phone: tenantInfo?.phoneNumber, address: tenantInfo?.shopAddress })}>
                ↺ Regenerate Bill
              </button>
            </div>
          )}
          {!lastBill && lastBillId && (
            <div className="bill-result bill-result-compact">
              <div className="bill-result-header">
                <span className="bill-result-title">Last bill saved</span>
                <button className="bill-result-dismiss" title="Clear" onClick={() => { setLastBillId(null); }}>×</button>
              </div>
              <button
                className="regenerate-bill-btn"
                disabled={regeneratingBill}
                onClick={async () => {
                  setRegeneratingBill(true);
                  setBillError('');
                  try {
                    const res = await axios.get(`${API}/bills/${lastBillId}`);
                    setLastBill(res.data);
                    printBillReceipt(res.data, tenantInfo?.name, { phone: tenantInfo?.phoneNumber, address: tenantInfo?.shopAddress });
                  } catch {
                    setBillError('Could not retrieve the bill. Please check your connection.');
                  } finally {
                    setRegeneratingBill(false);
                  }
                }}
              >
                {regeneratingBill ? 'Retrieving…' : '↺ Regenerate Bill'}
              </button>
            </div>
          )}
        </section>
        <div className="pos-left">
        <div className="add-product-bar">
          <button className="add-product-btn" onClick={() => setShowAddForm(true)}>+ Add Product</button>
        </div>
        {/* ── Quick Billing – Products catalogue ── */}
        {(() => {
          // Helpers (scoped to avoid polluting outer scope)
          const firstImgUrl = (p) => (p.imageUrl || '').split(',').filter(Boolean)[0] || null;
          const catalogCategories = [...new Set(products.filter(p => p.productType !== 'RENTAL' && p.sellingPrice).map(p => p.category).filter(Boolean))].sort();
          const q = catalogSearch.trim().toLowerCase();
          const catalogProducts = products.filter(p => {
            if (p.productType === 'RENTAL') return false;
            if (!p.sellingPrice) return false;
            if (catalogInStockOnly && p.trackStock !== false && (p.stockQty ?? 0) <= 0) return false;
            if (catalogCategoryFilter && p.category !== catalogCategoryFilter) return false;
            if (q && !p.name?.toLowerCase().includes(q) && !p.sku?.toLowerCase().includes(q) && !p.barcode?.toLowerCase().includes(q) && !variantLabel(p).toLowerCase().includes(q)) return false;
            return true;
          });
          // Detect variant siblings for a product (same base SKU + category, any attribute)
          const getColorSiblings = (p) => {
            const base = baseSkuOf(p.sku);
            return products.filter(x => x.id !== p.id && x.category === p.category && baseSkuOf(x.sku) === base);
          };
          // When a product card is clicked, either add directly or open variant picker for grouped variants
          const handleCatalogAdd = (p) => {
            const siblings = getColorSiblings(p);
            if (siblings.length > 0) {
              // Show all variants including current product
              const allVariants = [p, ...siblings].sort((a, b) => variantLabel(a).localeCompare(variantLabel(b)));
              setCatalogVariantModal({ canonical: p, variants: allVariants });
            } else {
              addProductToCart(p);
            }
          };
          // Collapse variant siblings (same category + base SKU) into one card — same grouping
          // convention as the Inventory table, generic across any attribute — so a product
          // with Blue/Black/White variants (or Size/Pages, etc.) shows once, not N times.
          // Choosing the variant happens via the existing picker (handleCatalogAdd above).
          const catalogFamilies = (() => {
            const seen = new Set();
            const result = [];
            for (const p of catalogProducts) {
              if (seen.has(p.id)) continue;
              seen.add(p.id);
              const base = baseSkuOf(p.sku);
              const siblings = catalogProducts.filter(x => x.category === p.category && baseSkuOf(x.sku) === base);
              if (siblings.length > 1) {
                siblings.forEach(s => seen.add(s.id));
                result.push([...siblings].sort((a, b) => {
                  // Prefer an in-stock sibling as the card's representative so the merged
                  // card isn't wrongly shown/disabled as sold-out when other variants aren't.
                  const aOos = (a.stockQty ?? 0) <= 0, bOos = (b.stockQty ?? 0) <= 0;
                  if (aOos !== bOos) return aOos ? 1 : -1;
                  return variantLabel(a).localeCompare(variantLabel(b));
                })[0]);
                continue;
              }
              result.push(p);
            }
            return result;
          })();
          return (
          <section style={{marginTop:24,paddingTop:20,borderTop:'1.5px solid #e5e7eb'}}>
            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12,flexWrap:'wrap',gap:8}}>
              <h2 style={{margin:0,fontSize:16,fontWeight:700}}>🛍 Quick Billing – Products</h2>
              <span style={{fontSize:12,color:'#6b7280'}}>{catalogFamilies.length} product{catalogFamilies.length !== 1 ? 's' : ''}</span>
            </div>
            {/* Filters */}
            <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:14,alignItems:'center'}}>
              <input
                className="cust-search"
                style={{flex:'1 1 180px',minWidth:0}}
                placeholder="🔍 Search by name, SKU, barcode…"
                value={catalogSearch}
                onChange={e => setCatalogSearch(e.target.value)}
              />
              {catalogCategories.length > 0 && (
                <select
                  style={{padding:'7px 10px',borderRadius:8,border:'1.5px solid #e5e7eb',fontSize:13,background:'#fff',color:'#374151',cursor:'pointer'}}
                  value={catalogCategoryFilter}
                  onChange={e => setCatalogCategoryFilter(e.target.value)}
                >
                  <option value="">All Categories</option>
                  {catalogCategories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              )}
              <label style={{display:'flex',alignItems:'center',gap:6,fontSize:13,color:'#374151',cursor:'pointer',userSelect:'none'}}>
                <input type="checkbox" checked={catalogInStockOnly} onChange={e => setCatalogInStockOnly(e.target.checked)} style={{accentColor:'var(--burgundy)',width:14,height:14}} />
                In stock only
              </label>
            </div>
            {/* Product grid */}
            {catalogProducts.length === 0 ? (
              <div style={{padding:'32px 0',textAlign:'center',color:'#9ca3af',fontSize:14}}>
                {products.filter(p => p.productType !== 'RENTAL' && p.sellingPrice).length === 0
                  ? 'No products yet. Add products in the Inventory section to use Quick Billing.'
                  : 'No products match the current filters.'}
              </div>
            ) : (
              <div className="catalog-grid">
                {catalogFamilies.map(p => {
                  const imgUrl = firstImgUrl(p);
                  const outOfStock = p.trackStock !== false && (p.stockQty ?? 0) <= 0;
                  const vLabel = variantLabel(p);
                  const hasSiblings = getColorSiblings(p).length > 0;
                  return (
                    <div key={p.id} className={`catalog-card${outOfStock ? ' catalog-card-oos' : ''}`} onClick={() => !outOfStock && handleCatalogAdd(p)} title={outOfStock ? `${p.name} — out of stock` : `Add ${p.name} to cart`}>
                      <div className="catalog-img-wrap">
                        {imgUrl
                          ? <img src={`${BACKEND}${imgUrl}`} alt={p.name} className="catalog-img" onError={e => { e.currentTarget.onerror = null; e.currentTarget.style.display = 'none'; e.currentTarget.nextSibling.style.display = 'flex'; }} />
                          : null}
                        <div className="catalog-img-placeholder" style={{display: imgUrl ? 'none' : 'flex'}}>📦</div>
                        {outOfStock && <div className="catalog-oos-badge">OUT OF STOCK</div>}
                        {!outOfStock && (p.stockQty ?? 0) <= 5 && <div className="catalog-low-badge">{p.stockQty} left</div>}
                      </div>
                      <div className="catalog-info">
                        <div className="catalog-name" title={p.name}>{p.name}</div>
                        {vLabel && <div className="catalog-variant">{vLabel}{hasSiblings ? ' ▾' : ''}</div>}
                        <div className="catalog-price">₹{Number(p.sellingPrice).toLocaleString('en-IN')}</div>
                      </div>
                      <button
                        className={`catalog-add-btn${outOfStock ? ' catalog-add-btn-disabled' : ''}`}
                        disabled={outOfStock}
                        onClick={e => { e.stopPropagation(); if (!outOfStock) handleCatalogAdd(p); }}
                      >
                        {hasSiblings ? 'Choose Variant' : '+ Add'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {/* Variant picker modal */}
            {catalogVariantModal && (
              <div className="modal-overlay" onClick={() => setCatalogVariantModal(null)}>
                <div className="modal-box" style={{maxWidth:400}} onClick={e => e.stopPropagation()}>
                  <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:16}}>
                    <h3 style={{margin:0,fontSize:15,fontWeight:700}}>Choose Variant</h3>
                    <button onClick={() => setCatalogVariantModal(null)} style={{background:'none',border:'none',fontSize:18,cursor:'pointer',color:'#6b7280'}}>×</button>
                  </div>
                  <div style={{fontSize:14,color:'#374151',marginBottom:12,fontWeight:600}}>{catalogVariantModal.canonical.name}</div>
                  <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(100px,1fr))',gap:10}}>
                    {catalogVariantModal.variants.map(v => {
                      const vImgUrl = firstImgUrl(v);
                      const vOos = (v.stockQty ?? 0) <= 0;
                      const vLabel = variantLabel(v) || v.sku;
                      return (
                        <button
                          key={v.id}
                          disabled={vOos}
                          onClick={() => { addProductToCart(v); setCatalogVariantModal(null); }}
                          style={{padding:0,border:`2px solid ${vOos ? '#e5e7eb' : 'var(--burgundy)'}`,borderRadius:10,background:vOos?'#f9fafb':'var(--burgundy-l)',cursor:vOos?'not-allowed':'pointer',opacity:vOos?0.55:1,overflow:'hidden',display:'flex',flexDirection:'column',alignItems:'stretch'}}
                          title={vOos ? `${vLabel} — out of stock` : vLabel}
                        >
                          {vImgUrl
                            ? <img src={`${BACKEND}${vImgUrl}`} alt={vLabel} style={{width:'100%',height:70,objectFit:'cover'}} onError={e=>{e.currentTarget.style.display='none';}} />
                            : <div style={{height:70,display:'flex',alignItems:'center',justifyContent:'center',fontSize:28,background:'#f3f4f6'}}>📦</div>}
                          <div style={{padding:'6px 4px',textAlign:'center'}}>
                            <div style={{fontSize:12,fontWeight:600,color:'#1f2937'}}>{vLabel}</div>
                            <div style={{fontSize:11,color:vOos?'#ef4444':'#059669',marginTop:2}}>{vOos ? 'Out of stock' : `${v.stockQty} in stock`}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </section>
          );
        })()}

        {/* ── Add Product modal ── */}
        {showAddForm && (
          <div className="modal-overlay" onClick={() => setShowAddForm(false)}>
            <div className="modal-box" style={{width:600,maxWidth:'95vw',maxHeight:'90vh',overflowY:'auto'}} onClick={e => e.stopPropagation()}>
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12}}>
                <h2 style={{margin:0}}>Add Product</h2>
                <button type="button" style={{background:'none',border:'none',fontSize:22,cursor:'pointer',color:'#666',lineHeight:1,padding:'0 4px'}} onClick={() => setShowAddForm(false)}>×</button>
              </div>
              <form onSubmit={createProduct}>

            {tenantInfo?.subdomain === 'gosuas' && (
              <>
                <label className="modal-label">Product Type</label>
                <select value={form.productType}
                  onChange={e => setForm(f => ({...f, productType: e.target.value}))}
                  style={{marginBottom:10}}>
                  <option value="OTHER">Other (Sell)</option>
                  <option value="RENTAL">Rental</option>
                </select>
              </>
            )}
            <input
              placeholder="Product Name"
              value={form.name}
              onChange={e => setForm({...form, name: e.target.value})}
              required
            />
            <input
              type="text"
              placeholder="Product Description (optional)"
              value={form.description}
              onChange={e => setForm({...form, description: e.target.value})}
            />
            {form.category === '__new__' ? (
              <div style={{background:'#faf7f2',border:'1.5px solid #d4b896',borderRadius:8,padding:'12px 14px',display:'flex',flexDirection:'column',gap:10}}>
                <div style={{fontWeight:600,fontSize:13,color:'var(--burgundy)'}}>New Category</div>
                <input autoFocus placeholder="Category name (e.g. T-Shirts, Bangles, Books)"
                  value={newCatDraft.name} onChange={e => setNewCatDraft(d => ({...d, name: e.target.value}))}
                  onKeyDown={e => { if (e.key === 'Escape') { setForm(f => ({...f, category:''})); setNewCatDraft({name:'',attributes:[]}); setNewAttrDraft({name:'',options:''}); }}}
                  style={{fontSize:14}} />

                {/* Attribute builder */}
                <div style={{fontSize:12,color:'#888'}}>Add attributes (e.g. Color, Size, Material, Genre, Pattern)</div>
                <div style={{display:'flex',gap:6,alignItems:'flex-start'}}>
                  <input placeholder="Attribute name" value={newAttrDraft.name}
                    onChange={e => setNewAttrDraft(d => ({...d, name: e.target.value}))}
                    style={{fontSize:13,width:'110px',flexShrink:0}} />
                  <div style={{flex:1}}>
                    <input placeholder="Options (comma-separated): Red, Blue, Green" value={newAttrDraft.options}
                      onChange={e => setNewAttrDraft(d => ({...d, options: e.target.value}))}
                      style={{fontSize:13,width:'100%'}} />
                    {/* Preset suggestions based on attribute name */}
                    {(() => {
                      const preset = Object.values(PRESET_ATTRS).find(p => p.match.test(newAttrDraft.name));
                      if (!preset || !newAttrDraft.name.trim()) return null;
                      const cur = newAttrDraft.options.split(',').map(x=>x.trim()).filter(Boolean);
                      return (
                        <div style={{marginTop:4,display:'flex',flexWrap:'wrap',gap:3}}>
                          {preset.options.filter(o => !cur.includes(o)).map(o => (
                            <span key={o} onClick={() => setNewAttrDraft(d => ({...d, options: [...cur, o].join(', ')}))}
                              style={{fontSize:11,padding:'2px 7px',background:'var(--burgundy-l)',borderRadius:10,cursor:'pointer',color:'var(--burgundy)'}}>+{o}</span>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                  <button type="button" onClick={() => {
                    const name = newAttrDraft.name.trim();
                    const opts = newAttrDraft.options.split(',').map(x=>x.trim()).filter(Boolean);
                    if (!name || opts.length === 0) return;
                    setNewCatDraft(d => ({...d, attributes: [...d.attributes, {name, options: opts}]}));
                    setNewAttrDraft({name:'', options:''});
                  }} style={{padding:'6px 10px',background:'#F5971E',color:'#111',border:'none',borderRadius:6,cursor:'pointer',fontWeight:700,fontSize:13,flexShrink:0}}>
                    + Add
                  </button>
                </div>

                {/* List of added attributes */}
                {newCatDraft.attributes.length > 0 && (
                  <div style={{background:'#fff8f0',borderRadius:6,padding:'8px 10px',display:'flex',flexDirection:'column',gap:5}}>
                    {newCatDraft.attributes.map((attr, i) => (
                      <div key={i} style={{display:'flex',alignItems:'center',gap:8,fontSize:13}}>
                        <span style={{fontWeight:600,color:'var(--burgundy)',minWidth:70}}>{attr.name}</span>
                        <span style={{color:'#666',flex:1,fontSize:12}}>{attr.options.join(', ')}</span>
                        <button type="button" onClick={() => setNewCatDraft(d => ({...d, attributes: d.attributes.filter((_,j)=>j!==i)}))}
                          style={{background:'none',border:'none',cursor:'pointer',color:'#c33',fontSize:18,padding:0,lineHeight:1}}>×</button>
                      </div>
                    ))}
                  </div>
                )}

                <div style={{display:'flex',gap:8}}>
                  <button type="button" onClick={() => {
                    const name = newCatDraft.name.trim();
                    if (!name) return;
                    const newCat = {name, attributes: newCatDraft.attributes};
                    const updated = [...tenantCategories, newCat];
                    setTenantCategories(updated);
                    saveTenantCategories(updated);
                    setForm(f => ({...f, category: name, variantGroups: [], combinations: []}));
                    setNewCatDraft({name:'', attributes:[]});
                    setNewAttrDraft({name:'', options:''});
                    showToast('Category Successfully added');
                  }} style={{padding:'6px 16px',background:'var(--burgundy)',color:'#fff',border:'none',borderRadius:6,cursor:'pointer',fontWeight:600,fontSize:13}}>
                    Add Category
                  </button>
                  <button type="button" onClick={() => { setForm(f => ({...f, category:''})); setNewCatDraft({name:'',attributes:[]}); setNewAttrDraft({name:'',options:''}); }}
                    style={{padding:'6px 12px',background:'#eee',border:'none',borderRadius:6,cursor:'pointer',fontSize:13}}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <select value={form.category}
                onChange={e => {
                  setForm(f => ({...f, category: e.target.value, variantGroups: [], combinations: []}));
                }} required>
                <option value="">Select Category</option>
                {tenantCategories.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                <option value="__new__">+ Add New Category</option>
              </select>
            )}

            {form.category && form.category !== '__new__' && (
              <VariantGroupsBuilder
                groups={form.variantGroups} setGroups={setFormGroups}
                combinations={form.combinations} setCombinations={setFormCombinations}
                baseSku={form.sku}
                basePricing={{ purchasePrice: form.purchasePrice, sellingPrice: form.sellingPrice, mrp: form.mrp, stockQty: form.stockQty, active: form.showToWebsite }}
                quickAdds={quickAddsForForm}
              />
            )}

            <input
              placeholder="SKU Code (base)"
              value={form.sku}
              onChange={e => setForm({...form, sku: e.target.value})}
              required
            />
            {(form.productType === 'RENTAL'
              ? ['purchasePrice','depositAmount','rentAmount']
              : ['purchasePrice','sellingPrice','mrp']
            ).map(k => (
              <input
                key={k}
                type="number"
                placeholder={FIELD_LABELS[k]}
                value={form[k]}
                onChange={e => setForm({...form, [k]: e.target.value})}
                min="0"
              />
            ))}
            <input
              type="number"
              placeholder="Stock Quantity"
              value={form.stockQty}
              onChange={e => setForm({...form, stockQty: e.target.value})}
              min="0"
              disabled={!form.trackStock}
              style={!form.trackStock ? {opacity:0.4, pointerEvents:'none'} : {}}
            />
            <label style={{display:'flex',alignItems:'center',gap:8,fontSize:13,color:'#64748B',cursor:'pointer',userSelect:'none',marginTop:-4}}>
              <input type="checkbox" checked={!form.trackStock} onChange={e => setForm({...form, trackStock: !e.target.checked, stockQty: e.target.checked ? '' : form.stockQty})} style={{width:15,height:15,cursor:'pointer'}} />
              Don't Track Stock
            </label>
            {tenantInfo?.gstRegistered && (
              <div style={{display:'flex',gap:8,marginTop:4}}>
                <input
                  placeholder="HSN / SAC Code (optional)"
                  value={form.hsnCode}
                  onChange={e => setForm({...form, hsnCode: e.target.value})}
                  style={{flex:2}}
                />
                <select value={form.gstRate} onChange={e => setForm({...form, gstRate: e.target.value})} style={{flex:1,padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14,background:'#fff',outline:'none'}}>
                  <option value="">GST Rate</option>
                  <option value="0">0% (Exempt)</option>
                  <option value="5">5%</option>
                  <option value="12">12%</option>
                  <option value="18">18%</option>
                  <option value="28">28%</option>
                </select>
              </div>
            )}
            <label className="modal-label">Product Images (up to {maxPhotosForPlan(tenantInfo?.plan)}) <span style={{fontWeight:400,color:'#9ca3af'}}>— {tenantInfo?.plan === 'PRO' ? 'PRO plan' : 'upgrade to PRO for up to 6 photos'}</span></label>
            <div className="edit-img-slots">
              {imageSlots.map((slot, idx) => (
                <div key={idx} className="edit-img-slot">
                  {slot.preview
                    ? <>
                        <img src={slot.preview} alt={`img${idx+1}`} className="edit-slot-thumb" />
                        <button type="button" className="edit-slot-remove"
                          onClick={() => setImageSlots(s => s.map((sl,i) => i===idx ? {file:null,preview:null} : sl))}>✕</button>
                      </>
                    : <label className="edit-slot-add">
                        <span>＋</span>
                        <small>Image {idx + 1}</small>
                        <input type="file" accept="image/*" style={{display:'none'}}
                          onChange={e => {
                            const f = e.target.files[0];
                            if (f) setImageSlots(s => s.map((sl,i) => i===idx ? {file:f,preview:URL.createObjectURL(f)} : sl));
                          }} />
                      </label>
                  }
                </div>
              ))}
            </div>
            <label className="edit-featured-toggle" style={{margin:'8px 0'}}>
              <input type="checkbox" checked={form.showToWebsite}
                onChange={e => setForm(f => ({...f, showToWebsite: e.target.checked}))} />
              <span>🌐 Show on Website</span>
            </label>
            <label className="edit-featured-toggle" style={{margin:'4px 0 8px'}}>
              <input type="checkbox" checked={form.festiveOffer || false}
                onChange={e => setForm(f => ({...f, festiveOffer: e.target.checked}))} />
              <span>🎉 Seasonal / Festive Offer</span>
            </label>
            {tenantInfo?.subdomain === 'gosuas' && (
              <label className="edit-featured-toggle" style={{margin:'4px 0 8px'}}>
                <input type="checkbox" checked={form.rentalAvailable || false}
                  onChange={e => setForm(f => ({...f, rentalAvailable: e.target.checked}))} />
                <span>🔑 Available for Rental</span>
              </label>
            )}
            <button>
              {form.combinations.filter(c => c.enabled).length > 1
                ? `Add ${form.combinations.filter(c => c.enabled).length} Products`
                : 'Add Product'}
            </button>

              </form>
            </div>
          </div>
        )}

          {/* ── Digital PDF Products ── */}
          {digitalProducts.length > 0 && (
            <section style={{marginTop:0}}>
              <h2 style={{display:'flex',alignItems:'center',gap:8}}>📄 Digital PDF Products</h2>
              <div style={{overflowX:'auto'}}>
                <table className="data-table">
                  <thead><tr><th>Title</th><th>Description</th><th>Price</th><th>Password</th><th>Action</th></tr></thead>
                  <tbody>
                    {digitalProducts.map(d => (
                      <tr key={d.id}>
                        <td><span style={{marginRight:6}}>{d.coverEmoji||'📄'}</span>{d.title}</td>
                        <td style={{maxWidth:200,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{d.description||'—'}</td>
                        <td>₹{d.price}</td>
                        <td>{d.passwordHash ? '🔒 Protected' : '—'}</td>
                        <td><button className="delete-btn" onClick={() => { if(window.confirm(`Delete "${d.title}"?`)) axios.delete(`${API}/digital-products/${d.id}`).then(() => { loadDigitalProducts(); showToast('Digital product deleted'); }).catch(err => showToast(err.response?.data?.error || 'Failed to delete.', 'error')); }}>🗑 Delete</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>{/* end pos-left */}
        </div>{/* end pos-layout */}

          <section className="inventory-section">
            <div className="inventory-header">
              <h2>Inventory</h2>
              <input className="search-input" placeholder="Search by name, SKU, colour or barcode..."
                value={inventorySearch} onChange={e => setInventorySearch(e.target.value)} />
              <button className="export-csv-btn" onClick={() => exportToCsv('inventory.csv', filteredProducts, [
                { label: 'Name', key: 'name' },
                { label: 'Category', key: 'category' },
                { label: 'Variant', key: r => variantLabel(r) },
                { label: 'SKU', key: 'sku' },
                { label: 'Barcode', key: 'barcode' },
                { label: 'Stock', key: 'stockQty' },
                { label: 'Price', key: 'sellingPrice' },
              ])}>⬇ Export CSV</button>
            </div>
            <div className="table-meta">
              <b>{uniqueProductCount}</b> product{uniqueProductCount !== 1 ? 's' : ''} · <b>{totalVariantCount}</b> variant{totalVariantCount !== 1 ? 's' : ''} total
              <span className="inv-meta-sep">—</span>
              {isSearching
                ? `${visibleFamilies.length} matching product${visibleFamilies.length !== 1 ? 's' : ''} found`
                : `Showing ${visibleFamilies.length === 0 ? 0 : (currentPage-1)*PAGE_SIZE+1}–${Math.min(currentPage*PAGE_SIZE, visibleFamilies.length)} of ${visibleFamilies.length} products`}
            </div>
            <div className="table-scroll-wrap">
            <table className="inv-table">
              <thead>
                <tr>
                  <th>SKU / Product Code</th><th>Name</th><th>Category</th><th>Variants</th>
                  <th className="inv-barcode-col">Barcode</th><th className="inv-stock-col">Stock</th>
                  <th className="inv-price-col">Price</th><th className="inv-action-col">Action</th>
                </tr>
              </thead>
              <tbody>
                {displayedFamilies.length === 0 && (
                  <tr><td colSpan={8} style={{textAlign:'center',color:'#888',padding:'16px'}}>No products found</td></tr>
                )}
                {displayedFamilies.map((family, familyIdx) => {
                  if (family.isSingle) {
                    const p = family.products[0];
                    const isLow = (p.stockQty ?? 0) < 5;
                    const isOut = p.stockQty === 0;
                    return (
                      <tr key={p.id} className={`inv-row${familyIdx % 2 === 1 ? ' inv-row-alt' : ''} ${isOut ? 'row-critical' : isLow ? 'row-warning' : ''}`}>
                        <td className="inv-sku">{p.sku}</td>
                        <td className="inv-name-cell">{p.name}</td>
                        <td className="inv-cat">{p.category}{p.subcategory ? <div className="inv-subcat">{p.subcategory}</div> : ''}</td>
                        <td className="inv-var">{variantLabel(p) || '—'}</td>
                        <td className="inv-barcode-cell">
                          <div className="inv-barcode-wrap">
                            <img className="inv-barcode-img" src={`${API}/barcodes/${p.barcode}`} alt={p.barcode} />
                            <span className="inv-barcode-num">{p.barcode}</span>
                          </div>
                        </td>
                        <td className="inv-stock-cell"><span className={isOut ? 'stock-out' : isLow ? 'stock-low' : ''}>{isOut ? 'OUT OF STOCK' : p.stockQty}</span></td>
                        <td className="inv-price-cell">{p.productType === 'RENTAL' ? `Dep ₹${p.depositAmount ?? 0} + Rent ₹${p.rentAmount ?? 0}` : `₹${p.sellingPrice}`}</td>
                        <td className="inv-action-cell">
                          <RowActionMenu id={`p-${p.id}`} openId={invMenuOpen} setOpenId={setInvMenuOpen} items={[
                            { icon: 'edit', label: 'Edit Product', onClick: () => openEdit(p) },
                            { icon: 'print', label: 'Print Label', onClick: () => setLabelModal({product:p, stickerType:'two-row', qty:1}) },
                            { icon: 'trash', label: 'Delete Product', onClick: () => { if(window.confirm(`Delete "${p.name}"?`)) axios.delete(`${API}/products/${p.id}`).then(() => { loadProducts(); showToast('Product deleted'); }).catch(err => showToast(err.response?.data?.error || 'Failed to delete product.', 'error')); } },
                          ]} />
                        </td>
                      </tr>
                    );
                  }
                  // Multi-colour variant family — one parent row grouped by category + base SKU
                  // (the product's parent identity, never its display name), expandable below.
                  const rep = family.products[0];
                  const famKey = `${rep.category ?? ''}|${baseSkuOf(rep.sku)}`;
                  const isExpanded = expandedFamilies.has(famKey) || isSearching;
                  const totalStock = family.products.reduce((s, v) => s + (v.stockQty ?? 0), 0);
                  const isFamLow = totalStock < 5;
                  const isFamOut = totalStock === 0;
                  const famPrices = family.products.map(v => Number(v.sellingPrice) || 0);
                  const famMinPrice = Math.min(...famPrices);
                  const famMaxPrice = Math.max(...famPrices);
                  const toggleFamily = () => setExpandedFamilies(prev => {
                    const n = new Set(prev);
                    n.has(famKey) ? n.delete(famKey) : n.add(famKey);
                    return n;
                  });
                  return (
                    <React.Fragment key={famKey}>
                      {/* Parent product row */}
                      <tr className={`inv-row inv-fam-row${familyIdx % 2 === 1 ? ' inv-row-alt' : ''} ${isFamOut ? 'row-critical' : isFamLow ? 'row-warning' : ''}`}>
                        <td className="inv-sku">{baseSkuOf(rep.sku)}</td>
                        <td className="inv-name-cell">
                          <button type="button" className="inv-name-toggle" onClick={toggleFamily} aria-expanded={isExpanded}
                            title={isExpanded ? 'Collapse colour variants' : 'Expand colour variants'}>
                            <span className={`inv-chevron${isExpanded ? ' open' : ''}`}><RowIcon name="chevron" /></span>
                            {rep.name}
                          </button>
                        </td>
                        <td className="inv-cat">{rep.category}</td>
                        <td className="inv-var">
                          <div className="inv-swatch-row">
                            {family.products.map(v => (
                              <span key={v.id} title={variantLabel(v)} style={{display:'inline-flex',alignItems:'center',gap:3,background:'#fff',border:'1px solid #e2e8f0',borderRadius:12,padding:'2px 7px',fontSize:11,fontWeight:600,whiteSpace:'nowrap'}}>
                                {v.color && <span style={{width:8,height:8,borderRadius:'50%',background:COLOR_CSS[v.color]||'#ccc',display:'inline-block',border:'1px solid #ccc',flexShrink:0}}></span>}
                                {variantLabel(v) || v.sku}
                              </span>
                            ))}
                          </div>
                          <div className="inv-var-count">{family.products.length} variants</div>
                        </td>
                        <td className="inv-barcode-cell" style={{color:'#9ca3af'}}>—</td>
                        <td className="inv-stock-cell"><span className={isFamOut ? 'stock-out' : isFamLow ? 'stock-low' : ''}>{isFamOut ? 'OUT OF STOCK' : `${totalStock} total`}</span></td>
                        <td className="inv-price-cell">{famMinPrice === famMaxPrice ? `₹${famMinPrice}` : `₹${famMinPrice} – ₹${famMaxPrice}`}</td>
                        <td className="inv-action-cell">
                          <RowActionMenu id={`f-${famKey}`} openId={invMenuOpen} setOpenId={setInvMenuOpen} items={[
                            { icon: 'print', label: 'Print Label', onClick: () => setCatalogVariantModal({ canonical: rep, variants: family.products }) },
                            { icon: 'trash', label: 'Delete All Variants', onClick: () => { if(window.confirm(`Delete all ${family.products.length} variants of "${rep.name}"?`)) Promise.all(family.products.map(v => axios.delete(`${API}/products/${v.id}`))).then(results => {
                              loadProducts();
                              const deactivated = results.filter(r => r.data?.deactivated).length;
                              showToast(deactivated > 0
                                ? `${results.length - deactivated} variant(s) deleted, ${deactivated} deactivated (has order history).`
                                : 'All variants deleted');
                            }).catch(err => showToast(err.response?.data?.error || 'Failed to delete.', 'error')); } },
                          ]} />
                        </td>
                      </tr>
                      {/* Expanded variant child rows — one per variant, no limit */}
                      {isExpanded && family.products.map(v => {
                        const isLowV = (v.stockQty ?? 0) < 5;
                        const isOutV = v.stockQty === 0;
                        return (
                          <tr key={v.id} className={`inv-row inv-subrow inv-row-anim${familyIdx % 2 === 1 ? ' inv-row-alt' : ''} ${isOutV ? 'row-critical' : isLowV ? 'row-warning' : ''}`}>
                            <td className="inv-sku">{v.sku}</td>
                            <td className="inv-name-cell inv-subcell">{v.name}</td>
                            <td className="inv-cat inv-subcell">{v.category}</td>
                            <td className="inv-var">
                              {v.color && <span style={{width:9,height:9,borderRadius:'50%',background:COLOR_CSS[v.color]||'#ccc',display:'inline-block',border:'1px solid #ccc',marginRight:6,verticalAlign:'middle',flexShrink:0}}></span>}
                              {variantLabel(v) || '—'}
                            </td>
                            <td className="inv-barcode-cell">
                              <div className="inv-barcode-wrap">
                                <img className="inv-barcode-img" src={`${API}/barcodes/${v.barcode}`} alt={v.barcode} />
                                <span className="inv-barcode-num">{v.barcode}</span>
                              </div>
                            </td>
                            <td className="inv-stock-cell"><span className={isOutV ? 'stock-out' : isLowV ? 'stock-low' : ''}>{isOutV ? 'OUT OF STOCK' : v.stockQty}</span></td>
                            <td className="inv-price-cell">₹{v.sellingPrice}</td>
                            <td className="inv-action-cell">
                              <RowActionMenu id={`v-${v.id}`} openId={invMenuOpen} setOpenId={setInvMenuOpen} items={[
                                { icon: 'edit', label: 'Edit Product', onClick: () => openEdit(v) },
                                { icon: 'print', label: 'Print Label', onClick: () => setLabelModal({product:v, stickerType:'two-row', qty:1}) },
                                { icon: 'trash', label: 'Delete Product', onClick: () => { if(window.confirm(`Delete "${v.name}" (${variantLabel(v) || v.sku})?`)) axios.delete(`${API}/products/${v.id}`).then(res => { loadProducts(); showToast(res.data?.deactivated ? 'Variant has order history — deactivated instead of deleted.' : 'Variant deleted'); }).catch(err => showToast(err.response?.data?.error || 'Failed to delete.', 'error')); } },
                              ]} />
                            </td>
                          </tr>
                        );
                      })}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
            </div>{/* end table-scroll-wrap */}
            {!isSearching && totalPages > 1 && (
              <div className="pagination">
                <button className="pg-btn" onClick={() => setCurrentPage(p=>Math.max(1,p-1))} disabled={currentPage===1}>‹ Prev</button>
                {pageNumbers.map((pg, i) => pg==='…'
                  ? <span key={`e${i}`} className="pg-ellipsis">…</span>
                  : <button key={pg} className={`pg-btn ${pg===currentPage?'pg-active':''}`} onClick={() => setCurrentPage(pg)}>{pg}</button>
                )}
                <button className="pg-btn" onClick={() => setCurrentPage(p=>Math.min(totalPages,p+1))} disabled={currentPage===totalPages}>Next ›</button>
              </div>
            )}
          </section>

        </div>}{/* end home page */}

        {/* ── REPORTS PAGE ── */}
        {activePage === 'reports' && <div className="page-content rpt-page">

          {/* ── Date Filter Bar ── */}
          <div className="rpt-filter-bar">
            <div className="rpt-range-btns">
              {[['all','All Time'],['today','Today'],['week','Last 7 Days'],['month','This Month'],['year','This Year'],['custom','Custom']].map(([k,l]) => (
                <button key={k} className={`rpt-range-btn ${rptRange===k?'rpt-range-active':''}`}
                  onClick={() => k !== 'custom' ? applyRange(k) : setRptRange('custom')}>
                  {l}
                </button>
              ))}
            </div>
            {rptRange === 'custom' && (
              <div className="rpt-custom-dates">
                <label>From <input type="date" className="rpt-date-inp" value={rptFrom} max={today}
                  onChange={e => setRptFrom(e.target.value)} /></label>
                <label>To <input type="date" className="rpt-date-inp" value={rptTo} max={today}
                  onChange={e => setRptTo(e.target.value)} /></label>
                <button className="rpt-apply-btn" onClick={() => loadReports(rptFrom, rptTo)}>Apply</button>
              </div>
            )}
            {rptLoading && <span className="rpt-loading">Loading…</span>}
          </div>

          {rptStats && (() => {
            const s = rptStats;
            const statCards = [
              { label:'Total Orders',       value: s.totalOrders,                        color:'#2563EB', sub: `${s.offlineOrders} POS · ${s.onlineOrders} Online · ${s.shopifyOrders} Shopify` },
              { label:'Total Revenue',      value: `₹${fmt(s.totalRevenue)}`,            color:'#059669', sub: 'All channels combined' },
              { label:'Offline (POS)',       value: `₹${fmt(s.offlineRevenue)}`,          color:'#7C3AED', sub: `${s.offlineOrders} bills` },
              { label:'Online Shop',        value: `₹${fmt(s.onlineRevenue)}`,           color:'#DB2777', sub: `${s.onlineOrders} orders` },
              { label:'Shopify Imported',   value: `₹${fmt(s.shopifyRevenue)}`,          color:'#0D9488', sub: `${s.shopifyOrders} orders` },
              { label:'Avg Order Value',    value: `₹${fmt(s.avgOrderValue)}`,           color:'#4F46E5', sub: 'Across all channels' },
              { label:'POS Discount Given', value: `₹${fmt(s.offlineDiscount)}`,         color:'#F97316', sub: 'Total discounts offline' },
              { label:'Refunds',            value: `₹${fmt(s.refundAmount)}`,            color:'#DC2626', sub: `${s.refundCount} orders refunded` },
              { label:'Cancelled Orders',   value: s.cancelledOnlineOrders || 0,         color:'#C2410C', sub: `₹${fmt(s.cancelledOnlineAmount)} — excluded from revenue above` },
              { label:'Online Refunds',     value: `₹${fmt(s.onlineRefundAmount)}`,      color:'#C2410C', sub: 'From cancelled online orders' },
              ...(tenantInfo?.subdomain === 'gosuas' ? [
                { label:'Rental Deposits Returned', value: `₹${fmt(s.rentalReturnAmount)}`, color:'#D97706',
                  sub: `${s.rentalReturnCount} returned · not counted in revenue${s.rentalDeductionAmount > 0 ? ` · ₹${fmt(s.rentalDeductionAmount)} deducted for damage` : ''}` },
              ] : []),
            ];
            const dailyData = (s.daily || []).slice(-30);
            const maxVal = Math.max(...dailyData.map(d => d.total), 1);
            const payMethods = Object.entries(s.paymentMethods || {});

            return <>
              {/* Stat cards */}
              <div className="rpt-stats-grid">
                {statCards.map(c => (
                  <div key={c.label} className="rpt-stat-card" style={{borderTop:`3px solid ${c.color}`}}>
                    <div className="rpt-stat-value" style={{color:c.color}}>{c.value}</div>
                    <div className="rpt-stat-label">{c.label}</div>
                    <div className="rpt-stat-sub">{c.sub}</div>
                  </div>
                ))}
              </div>

              {/* Revenue chart + breakdowns */}
              <div className="rpt-charts-row">
                {/* Daily revenue bar chart */}
                <div className="rpt-chart-card">
                  <div className="rpt-chart-title">Daily Revenue (₹)</div>
                  <div className="rpt-bar-chart">
                    {dailyData.map((d, i) => (
                      <div key={i} className="rpt-bar-col" title={`${d.label}: ₹${d.total}`}>
                        <div className="rpt-bar-stack" style={{height:'160px'}}>
                          {d.shopify > 0 && <div className="rpt-bar-seg rpt-bar-shopify" style={{height:`${(d.shopify/maxVal)*100}%`}} />}
                          {d.online > 0  && <div className="rpt-bar-seg rpt-bar-online"  style={{height:`${(d.online/maxVal)*100}%`}} />}
                          {d.pos > 0     && <div className="rpt-bar-seg rpt-bar-pos"     style={{height:`${(d.pos/maxVal)*100}%`}} />}
                        </div>
                        {(dailyData.length <= 14 || i % Math.ceil(dailyData.length/14) === 0) &&
                          <div className="rpt-bar-label">{d.label}</div>}
                      </div>
                    ))}
                  </div>
                  <div className="rpt-bar-legend">
                    <span><span className="rpt-leg-dot" style={{background:'var(--burgundy)'}}/>POS</span>
                    <span><span className="rpt-leg-dot" style={{background:'#DB2777'}}/>Online</span>
                    <span><span className="rpt-leg-dot" style={{background:'#059669'}}/>Shopify</span>
                  </div>
                </div>

                {/* Payment methods */}
                {payMethods.length > 0 && (
                  <div className="rpt-chart-card rpt-pay-card">
                    <div className="rpt-chart-title">Payment Methods (POS)</div>
                    {payMethods.sort((a,b)=>b[1]-a[1]).map(([pm, amt]) => {
                      const pct = s.offlineRevenue > 0 ? (amt / s.offlineRevenue * 100) : 0;
                      return (
                        <div key={pm} className="rpt-pay-row">
                          <span className="rpt-pay-label">{pm}</span>
                          <div className="rpt-pay-bar-wrap">
                            <div className="rpt-pay-bar" style={{width:`${pct}%`}} />
                          </div>
                          <span className="rpt-pay-amt">₹{fmt(amt)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* GST Summary */}
              {s.gstTotal > 0 && (
                <div className="rpt-chart-card" style={{marginTop:20}}>
                  <div className="rpt-chart-title">GST Summary (POS Bills)</div>
                  <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginTop:8}}>
                    <tbody>
                      <tr style={{borderBottom:'1px solid #e5e7eb'}}><td style={{padding:'6px 0',color:'#374151'}}>Taxable Value</td><td style={{textAlign:'right',fontWeight:600}}>₹{fmt(s.gstTaxableValue)}</td></tr>
                      {s.gstCgst > 0 && <tr style={{borderBottom:'1px solid #f3f4f6'}}><td style={{padding:'4px 0',color:'#6b7280'}}>CGST</td><td style={{textAlign:'right'}}>₹{fmt(s.gstCgst)}</td></tr>}
                      {s.gstSgst > 0 && <tr style={{borderBottom:'1px solid #f3f4f6'}}><td style={{padding:'4px 0',color:'#6b7280'}}>SGST</td><td style={{textAlign:'right'}}>₹{fmt(s.gstSgst)}</td></tr>}
                      {s.gstIgst > 0 && <tr style={{borderBottom:'1px solid #f3f4f6'}}><td style={{padding:'4px 0',color:'#6b7280'}}>IGST</td><td style={{textAlign:'right'}}>₹{fmt(s.gstIgst)}</td></tr>}
                      <tr><td style={{padding:'6px 0',fontWeight:700,color:'#0D9488',borderTop:'2px solid #0D9488'}}>Total GST</td><td style={{textAlign:'right',fontWeight:700,color:'#0D9488',borderTop:'2px solid #0D9488'}}>₹{fmt(s.gstTotal)}</td></tr>
                    </tbody>
                  </table>
                  <p style={{fontSize:11.5,color:'#9ca3af',margin:'8px 0 0',lineHeight:1.5}}>GST shown is the tax component embedded in POS bills. This is not a substitute for a formal GST return — consult your accountant for ITC claims, reversals, and final tax liability.</p>
                </div>
              )}

              {/* Top products */}
              {s.topProducts && s.topProducts.length > 0 && (
                <div className="rpt-chart-card" style={{marginTop:20}}>
                  <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12}}>
                    <div className="rpt-chart-title" style={{marginBottom:0}}>Top Selling Products</div>
                    <button className="export-csv-btn" onClick={() => exportToCsv('top-selling-products.csv', s.topProducts, [
                      { label: 'Rank', key: (_, i) => i + 1 },
                      { label: 'Product', key: 'name' },
                      { label: 'Qty Sold', key: 'qty' },
                      { label: 'Revenue', key: 'revenue' },
                    ])}>⬇ Export CSV</button>
                  </div>
                  <table className="report-table" style={{marginTop:14}}>
                    <thead><tr><th>#</th><th>Product</th><th>Qty Sold</th><th>Revenue</th></tr></thead>
                    <tbody>{s.topProducts.map((p,i) => (
                      <tr key={i}>
                        <td style={{color:'#aaa', width:30}}>{i+1}</td>
                        <td>{p.name}</td>
                        <td style={{textAlign:'center'}}>{p.qty}</td>
                        <td style={{textAlign:'right', fontWeight:600, color:'var(--burgundy)'}}>₹{fmt(p.revenue)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}

            {/* ── Profit & Loss Summary ── */}
            {(() => {
              const plGross    = Number(s.plGrossSales      ?? 0);
              const plDisc     = Number(s.plDiscounts       ?? 0);
              const plRef      = Number(s.plRefunds         ?? 0);
              const plNet      = Number(s.plNetSalesRevenue ?? 0);
              const plExp      = Number(s.plExpenses        ?? 0);
              const plResult   = Number(s.plNetResult       ?? 0);
              const plMargin   = s.plMarginPct;   // string or null
              const plStatus   = s.plStatus;      // "PROFIT" | "LOSS" | "BREAKEVEN"
              const inr = v => '₹' + Number(v).toLocaleString('en-IN', {minimumFractionDigits:2, maximumFractionDigits:2});
              const statusColor = plStatus === 'PROFIT' ? '#059669' : plStatus === 'LOSS' ? '#dc2626' : '#d97706';
              const statusLabel = plStatus === 'PROFIT' ? 'Profit' : plStatus === 'LOSS' ? 'Loss' : 'Break-even';
              return (
                <div style={{marginTop:'2rem'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'0.5rem',marginBottom:'1rem'}}>
                    <span style={{fontSize:'1.25rem'}}>📊</span>
                    <h3 style={{margin:0,fontSize:'1.1rem',fontWeight:700,color:'var(--text)'}}>Estimated Operating Profit / Loss</h3>
                  </div>
                  <div className="rpt-card" style={{marginBottom:'1rem'}}>
                    <p style={{fontSize:11.5,color:'#9ca3af',margin:'0 0 12px',lineHeight:1.5}}>
                      <strong>Formula:</strong> Net Sales Revenue = Gross Sales − Discounts − Refunds &nbsp;|&nbsp;
                      Estimated Operating Result = Net Sales Revenue − Recorded Expenses.
                      Cost of goods sold (inventory cost) and taxes are <em>not</em> included — consult your accountant for final profitability.
                    </p>
                    <div className="table-scroll-wrap">
                    <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,minWidth:420}}>
                      <tbody>
                        {[
                          { label:'Gross Sales',              value: inr(plGross),    note:'POS (pre-discount) + Online + Shopify (incl. refunded)', color:'#1f2937' },
                          { label:'− Discounts',              value: inr(plDisc),     note:'POS discounts applied',                                  color:'#f97316' },
                          { label:'− Refunds',                value: inr(plRef),      note:'Shopify refunded orders',                                color:'#f97316' },
                          { label:'Net Sales Revenue',        value: inr(plNet),      note:'Gross Sales − Discounts − Refunds',                      color:'var(--burgundy)', bold:true },
                          { label:'− Total Expenses',         value: inr(plExp),      note:'Recorded operating expenses (payment date in period)',    color:'#dc2626' },
                        ].map(row => (
                          <tr key={row.label} style={{borderBottom:'1px solid #f3f4f6'}}>
                            <td style={{padding:'7px 0',color: row.bold ? row.color : '#374151',fontWeight: row.bold ? 700 : 400}}>{row.label}</td>
                            <td style={{padding:'7px 0',color:'#6b7280',fontSize:11,paddingLeft:8}}>{row.note}</td>
                            <td style={{padding:'7px 0',textAlign:'right',fontWeight: row.bold ? 700 : 500,color: row.color,whiteSpace:'nowrap'}}>{row.value}</td>
                          </tr>
                        ))}
                        <tr style={{borderTop:'2px solid '+statusColor}}>
                          <td style={{padding:'10px 0',fontWeight:800,color:statusColor,fontSize:14}}>
                            Estimated Operating {statusLabel}
                          </td>
                          <td style={{padding:'10px 0',paddingLeft:8}}>
                            {plMargin != null && (
                              <span style={{fontSize:12,color:statusColor,fontWeight:600}}>Margin: {plMargin}%</span>
                            )}
                          </td>
                          <td style={{padding:'10px 0',textAlign:'right',fontWeight:800,color:statusColor,fontSize:15,whiteSpace:'nowrap'}}>
                            {inr(Math.abs(plResult))}
                            <span style={{fontSize:11,marginLeft:6,padding:'2px 8px',borderRadius:99,
                              background:statusColor+'18',color:statusColor,fontWeight:700,border:'1px solid '+statusColor+'44'}}>
                              {statusLabel.toUpperCase()}
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* ── Damage Stock Summary ── */}
            {(() => {
              const totalDamageQty = rptStats.totalDamageQty ?? 0;
              const totalDamageEntries = rptStats.totalDamageEntries ?? 0;
              const affectedSkuCount = rptStats.affectedSkuCount ?? 0;
              const damageValue = rptStats.damageValue ?? null;
              const damageByReason = rptStats.damageByReason ?? {};
              const damageByProduct = rptStats.damageByProduct ?? [];
              const damageEntries = rptStats.damageEntries ?? [];

              const maxReasonQty = Math.max(1, ...Object.values(damageByReason));

              function exportDamageByProductCsv() {
                const rows = [['SKU','Product','Qty','Est. Value']];
                damageByProduct.forEach(r => rows.push([r.sku, r.name, r.qty, r.value ?? '']));
                const csv = rows.map(r => r.map(c => '"' + String(c).replace(/"/g,'""') + '"').join(',')).join('\n');
                const a = document.createElement('a');
                a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
                a.download = 'damage_by_product.csv';
                a.click();
              }

              function exportDamageEntriesCsv() {
                const rows = [['Entry No','Date','SKU','Product','Qty','Reason','Note']];
                damageEntries.forEach(r => rows.push([r.damageNo, r.date, r.sku, r.productName, r.damageQty, r.reason, r.notes ?? '']));
                const csv = rows.map(r => r.map(c => '"' + String(c).replace(/"/g,'""') + '"').join(',')).join('\n');
                const a = document.createElement('a');
                a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
                a.download = 'damage_entries.csv';
                a.click();
              }

              return (
                <div style={{marginTop:'2rem'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'0.5rem',marginBottom:'1rem'}}>
                    <span style={{fontSize:'1.25rem'}}>&#x26A0;</span>
                    <h3 style={{margin:0,fontSize:'1.1rem',fontWeight:700,color:'var(--text)'}}>Damage Stock Summary</h3>
                  </div>

                  {totalDamageEntries === 0 ? (
                    <div className="rpt-card" style={{textAlign:'center',padding:'2rem',color:'var(--text-muted)'}}>
                      <div style={{fontSize:'2rem',marginBottom:'0.5rem'}}>&#x2714;</div>
                      <div style={{fontWeight:600}}>No damage entries in this period</div>
                      <div style={{fontSize:'0.85rem',marginTop:'0.25rem'}}>Record damage stock entries from the Damage Stock page.</div>
                    </div>
                  ) : (
                    <>
                      {/* Summary cards */}
                      <div className="rpt-row" style={{marginBottom:'1rem'}}>
                        <div className="rpt-card">
                          <div className="rpt-card-label">Total Damaged Units</div>
                          <div className="rpt-card-value">{totalDamageQty}</div>
                        </div>
                        <div className="rpt-card">
                          <div className="rpt-card-label">Damage Entries</div>
                          <div className="rpt-card-value">{totalDamageEntries}</div>
                        </div>
                        <div className="rpt-card">
                          <div className="rpt-card-label">Affected SKUs</div>
                          <div className="rpt-card-value">{affectedSkuCount}</div>
                        </div>
                        <div className="rpt-card">
                          <div className="rpt-card-label">Est. Damage Value</div>
                          <div className="rpt-card-value" style={{color:'var(--danger,#ef4444)'}}>
                            {damageValue != null ? '₹' + Number(damageValue).toLocaleString('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2}) : '—'}
                          </div>
                        </div>
                      </div>

                      {/* Damage by reason */}
                      {Object.keys(damageByReason).length > 0 && (
                        <div className="rpt-card" style={{marginBottom:'1rem'}}>
                          <div style={{fontWeight:600,marginBottom:'0.75rem',fontSize:'0.9rem'}}>Damage by Reason</div>
                          {Object.entries(damageByReason).sort((a,b)=>b[1]-a[1]).map(([reason, qty]) => (
                            <div key={reason} className="rpt-pay-row">
                              <span className="rpt-pay-label">{reason}</span>
                              <div className="rpt-pay-bar-wrap">
                                <div className="rpt-pay-bar" style={{width: Math.round((qty / maxReasonQty) * 100) + '%', background:'var(--danger,#ef4444)'}} />
                              </div>
                              <span className="rpt-pay-val">{qty} unit{qty !== 1 ? 's' : ''}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Damage by product table */}
                      {damageByProduct.length > 0 && (
                        <div className="rpt-card" style={{marginBottom:'1rem'}}>
                          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'0.75rem'}}>
                            <span style={{fontWeight:600,fontSize:'0.9rem'}}>Damage by Product / SKU</span>
                            <button className="rpt-export-btn" onClick={exportDamageByProductCsv}>Export CSV</button>
                          </div>
                          <div style={{overflowX:'auto'}}>
                            <table className="rpt-table">
                              <thead>
                                <tr>
                                  <th>SKU</th>
                                  <th>Product</th>
                                  <th style={{textAlign:'right'}}>Qty</th>
                                  <th style={{textAlign:'right'}}>Est. Value</th>
                                </tr>
                              </thead>
                              <tbody>
                                {damageByProduct.map((r,i) => (
                                  <tr key={i}>
                                    <td><code style={{fontSize:'0.8rem'}}>{r.sku}</code></td>
                                    <td>{r.name}</td>
                                    <td style={{textAlign:'right'}}>{r.qty}</td>
                                    <td style={{textAlign:'right',color:'var(--danger,#ef4444)'}}>
                                      {r.value != null ? '₹' + Number(r.value).toLocaleString('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2}) : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Damage entry log */}
                      {damageEntries.length > 0 && (
                        <div className="rpt-card">
                          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'0.75rem'}}>
                            <span style={{fontWeight:600,fontSize:'0.9rem'}}>Damage Entry Log</span>
                            <button className="rpt-export-btn" onClick={exportDamageEntriesCsv}>Export CSV</button>
                          </div>
                          <div style={{overflowX:'auto'}}>
                            <table className="rpt-table">
                              <thead>
                                <tr>
                                  <th>Entry No</th>
                                  <th>Date</th>
                                  <th>SKU</th>
                                  <th>Product</th>
                                  <th style={{textAlign:'right'}}>Qty</th>
                                  <th>Reason</th>
                                  <th>Note</th>
                                </tr>
                              </thead>
                              <tbody>
                                {damageEntries.map((r,i) => (
                                  <tr key={i}>
                                    <td><code style={{fontSize:'0.8rem'}}>{r.damageNo}</code></td>
                                    <td style={{whiteSpace:'nowrap'}}>{r.date}</td>
                                    <td><code style={{fontSize:'0.8rem'}}>{r.sku}</code></td>
                                    <td>{r.productName}</td>
                                    <td style={{textAlign:'right'}}>{r.damageQty}</td>
                                    <td>{r.reason}</td>
                                    <td style={{color:'var(--text-muted)',fontSize:'0.85rem'}}>{r.notes || '—'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {/* ── Expense Summary ── */}
            {(() => {
              const expenseTotal   = rptStats.expenseTotal    ?? 0;
              const expenseByCat   = rptStats.expenseByCat    ?? {};
              const expenseDaily   = rptStats.expenseDaily    ?? [];
              const expenseCount   = rptStats.expenseCount    ?? 0;
              const expTotalToday  = rptStats.expTotalToday   ?? 0;
              const expTotalWeek   = rptStats.expTotalWeek    ?? 0;
              const expTotalMonth  = rptStats.expTotalMonth   ?? 0;
              const expenseEntries = rptStats.expenseEntries  ?? [];

              const EXPENSE_CAT_LABELS = {
                DAILY_EXPENSE:'Daily Expense', RENT:'Rent', ELECTRICITY:'Electricity',
                WATER_BILL:'Water Bill', SALARY:'Salary', TRANSPORT:'Transport', OTHER_EXPENSE:'Other Expense',
              };
              const EXPENSE_CAT_COLORS = {
                DAILY_EXPENSE:'#7C3AED', RENT:'#2563EB', ELECTRICITY:'#D97706',
                WATER_BILL:'#0891B2', SALARY:'#059669', TRANSPORT:'#F97316', OTHER_EXPENSE:'#6B7280',
              };
              const catValues = Object.values(expenseByCat).map(v => Number(v));
              const maxCatAmt = Math.max(1, ...catValues);

              function exportExpenseCsv() {
                const rows = [['Category','Amount (INR)']];
                Object.entries(EXPENSE_CAT_LABELS).forEach(([k, label]) => {
                  rows.push([label, Number(expenseByCat[k] || 0).toFixed(2)]);
                });
                const csv = rows.map(r => r.map(c => '"' + String(c).replace(/"/g,'""') + '"').join(',')).join('\n');
                const a = document.createElement('a');
                a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
                a.download = 'expense_report.csv';
                a.click();
              }

              return (
                <div style={{marginTop:'2rem'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'0.5rem',marginBottom:'1rem'}}>
                    <span style={{fontSize:'1.25rem'}}>💸</span>
                    <h3 style={{margin:0,fontSize:'1.1rem',fontWeight:700,color:'var(--text)'}}>Expense Summary</h3>
                  </div>

                  <>
                      {expenseCount === 0 && (
                        <div style={{marginBottom:'0.75rem',padding:'8px 14px',background:'#f0fdf4',border:'1px solid #bbf7d0',borderRadius:8,fontSize:12.5,color:'#166534',display:'flex',alignItems:'center',gap:6}}>
                          <span>✔</span> No expenses in this period — <span style={{fontWeight:600,cursor:'pointer',textDecoration:'underline'}} onClick={()=>setActivePage('expenses')}>add from Expenses page</span>
                        </div>
                      )}
                      {/* Summary cards — fixed periods + selected period */}
                      <div className="rpt-row" style={{marginBottom:'1rem'}}>
                        {[
                          { label:'Today',        value: expTotalToday,  color:'#dc2626' },
                          { label:'This Week',     value: expTotalWeek,   color:'#d97706' },
                          { label:'This Month',    value: expTotalMonth,  color:'#7c3aed' },
                          { label:'This Period',   value: expenseTotal,   color:'#0891b2' },
                        ].map(c => (
                          <div key={c.label} className="rpt-card">
                            <div className="rpt-card-label">{c.label}</div>
                            <div className="rpt-card-value" style={{color:c.color}}>
                              {'₹' + Number(c.value).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                            </div>
                          </div>
                        ))}
                      </div>

                      {/* Expense Details table */}
                      <div className="rpt-card" style={{marginBottom:'1rem'}}>
                        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'0.75rem'}}>
                          <span style={{fontWeight:600,fontSize:'0.9rem'}}>Expense Details ({expenseEntries.length}{expenseEntries.length === 200 ? '+' : ''} entries)</span>
                          {expenseEntries.length > 0 && (
                            <button className="rpt-export-btn" onClick={() => exportToCsv('expense_details.csv', expenseEntries, [
                              { label:'Date',           key:'date' },
                              { label:'Category',       key:'category' },
                              { label:'Description',    key:'description' },
                              { label:'Payment Method', key:'paymentMethod' },
                              { label:'Reference',      key:'referenceNumber' },
                              { label:'Amount (INR)',   key: r => Number(r.amount || 0).toFixed(2) },
                            ])}>Export CSV</button>
                          )}
                        </div>
                        {expenseEntries.length === 0 ? (
                          <div style={{textAlign:'center',padding:'1rem',color:'var(--text-muted)',fontSize:13}}>No expense records in this period.</div>
                        ) : (
                          <div style={{overflowX:'auto'}}>
                            <table className="rpt-table">
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th>Category</th>
                                  <th>Description</th>
                                  <th>Payment</th>
                                  <th>Reference</th>
                                  <th style={{textAlign:'right'}}>Amount (₹)</th>
                                </tr>
                              </thead>
                              <tbody>
                                {expenseEntries.map((e,i) => (
                                  <tr key={e.id || i}>
                                    <td style={{whiteSpace:'nowrap'}}>{e.date ? new Date(e.date + 'T00:00:00').toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}) : '—'}</td>
                                    <td>
                                      <span style={{display:'inline-block',padding:'2px 8px',borderRadius:10,fontSize:11,fontWeight:700,
                                        background:(EXPENSE_CAT_COLORS[e.category]||'#6B7280')+'18',
                                        color:EXPENSE_CAT_COLORS[e.category]||'#6B7280',
                                        border:'1px solid '+(EXPENSE_CAT_COLORS[e.category]||'#6B7280')+'44'}}>
                                        {EXPENSE_CAT_LABELS[e.category] || e.category}
                                      </span>
                                    </td>
                                    <td style={{maxWidth:180,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',color:'#4b5563'}}>{e.description || '—'}</td>
                                    <td style={{color:'#6b7280',fontSize:12}}>{e.paymentMethod || '—'}</td>
                                    <td style={{color:'#9ca3af',fontSize:12,fontFamily:'monospace'}}>{e.referenceNumber || '—'}</td>
                                    <td style={{textAlign:'right',fontWeight:700,color:'#dc2626',whiteSpace:'nowrap'}}>
                                      {'₹' + Number(e.amount || 0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                              <tfoot>
                                <tr style={{background:'#f9fafb',fontWeight:700}}>
                                  <td colSpan={5} style={{textAlign:'right',padding:'8px 12px',color:'#374151',fontSize:12}}>
                                    Total ({expenseEntries.length} entries):
                                  </td>
                                  <td style={{textAlign:'right',padding:'8px 12px',color:'#dc2626',fontWeight:800}}>
                                    {'₹' + expenseEntries.reduce((s,e) => s + parseFloat(e.amount||0), 0)
                                      .toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                                  </td>
                                </tr>
                              </tfoot>
                            </table>
                          </div>
                        )}
                      </div>

                      {/* Category breakdown */}
                      <div className="rpt-card" style={{marginBottom:'1rem'}}>
                        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'0.75rem'}}>
                          <span style={{fontWeight:600,fontSize:'0.9rem'}}>Category Breakdown</span>
                          <button className="rpt-export-btn" onClick={exportExpenseCsv}>Export CSV</button>
                        </div>
                        {Object.entries(EXPENSE_CAT_LABELS).map(([key, label]) => {
                          const amt = Number(expenseByCat[key] || 0);
                          return (
                            <div key={key} className="rpt-pay-row">
                              <span className="rpt-pay-label">{label}</span>
                              <div className="rpt-pay-bar-wrap">
                                <div className="rpt-pay-bar" style={{
                                  width: amt > 0 ? Math.round((amt/maxCatAmt)*100)+'%' : '0%',
                                  background: EXPENSE_CAT_COLORS[key] || '#6b7280'
                                }} />
                              </div>
                              <span className="rpt-pay-val">
                                {'₹' + amt.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                              </span>
                            </div>
                          );
                        })}
                      </div>

                      {/* Daily breakdown */}
                      {expenseDaily.length > 0 && (
                        <div className="rpt-card">
                          <div style={{fontWeight:600,fontSize:'0.9rem',marginBottom:'0.75rem'}}>Daily Expense Breakdown</div>
                          <div style={{overflowX:'auto'}}>
                            <table className="rpt-table">
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th style={{textAlign:'right'}}>Amount (₹)</th>
                                </tr>
                              </thead>
                              <tbody>
                                {expenseDaily.map((r,i) => (
                                  <tr key={i}>
                                    <td>{r.date}</td>
                                    <td style={{textAlign:'right',color:'var(--danger,#ef4444)',fontWeight:600}}>
                                      {'₹' + Number(r.amount).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                  </>
                </div>
              );
            })()}

            </>;
          })()}

          {!rptStats && !rptLoading && (
            <p className="no-data" style={{marginTop:40}}>Select a date range or click "All Time" to load statistics.</p>
          )}
        </div>}{/* end reports page */}

        {/* ── STOCK ALERTS PAGE ── */}
        {activePage === 'alerts' && <div className="page-content">
          {lowStockItems.length === 0
            ? <p className="no-data" style={{color:'#2e7d32',marginTop:40}}>✓ All products are well-stocked (≥5 units)</p>
            : <>
                {criticalItems.length > 0 && (
                  <div className="alert-block critical-block">
                    <div className="alert-block-title">Out of Stock — Restock Immediately <span className="alert-count-badge">{criticalItems.length}</span></div>
                    <div className="alert-items-grid">
                      {criticalItems.map(p => (
                        <div key={p.id} className="alert-product-card critical-card">
                          <div className="apc-name">{p.name}</div>
                          {variantLabel(p) && <div className="apc-detail">{variantLabel(p)}</div>}
                          <div className="apc-stock out">OUT OF STOCK</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {warningItems.length > 0 && (
                  <div className="alert-block warning-block" style={{marginTop:20}}>
                    <div className="alert-block-title">Low Stock — Less than 5 units <span className="alert-count-badge" style={{background:'#fff3e0',color:'#e65100'}}>{warningItems.length}</span></div>
                    <div className="alert-items-grid">
                      {warningItems.map(p => (
                        <div key={p.id} className="alert-product-card warning-card">
                          <div className="apc-name">{p.name}</div>
                          {variantLabel(p) && <div className="apc-detail">{variantLabel(p)}</div>}
                          <div className="apc-stock low">{p.stockQty} unit{p.stockQty!==1?'s':''} left</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>}
        </div>}{/* end alerts page */}

        {/* ── PRINT LABELS PAGE ── */}
        {activePage === 'print-labels' && (() => {
          const allCats = [...new Set([...tenantCategories.map(c => c.name), ...products.map(p => p.category).filter(Boolean)])].sort();
          const bq = bulkSearch.trim().toLowerCase();
          const bulkFiltered = products.filter(p => {
            const matchCat = !bulkCategoryFilter || p.category === bulkCategoryFilter;
            const matchSearch = !bq ||
              p.name?.toLowerCase().includes(bq) ||
              p.sku?.toLowerCase().includes(bq) ||
              p.barcode?.toLowerCase().includes(bq) ||
              p.color?.toLowerCase().includes(bq) ||
              p.category?.toLowerCase().includes(bq) ||
              p.subcategory?.toLowerCase().includes(bq);
            return matchCat && matchSearch;
          });
          const bulkTotalPages = Math.max(1, Math.ceil(bulkFiltered.length / BULK_PAGE_SIZE));
          const safeBulkPage = Math.min(bulkPage, bulkTotalPages);
          const bulkDisplayed = bulkFiltered.slice((safeBulkPage - 1) * BULK_PAGE_SIZE, safeBulkPage * BULK_PAGE_SIZE);
          const allSelected = bulkFiltered.length > 0 && bulkFiltered.every(p => bulkSelectedIds.has(p.id));
          const toggleAll = () => {
            if (allSelected) {
              setBulkSelectedIds(prev => { const s = new Set(prev); bulkFiltered.forEach(p => s.delete(p.id)); return s; });
            } else {
              setBulkSelectedIds(prev => { const s = new Set(prev); bulkFiltered.forEach(p => s.add(p.id)); return s; });
            }
          };
          const selectedProducts = products.filter(p => bulkSelectedIds.has(p.id));
          const totalLabelCount = selectedProducts.reduce((sum, p) => sum + (bulkQtyMap[p.id] || 1), 0);
          return (
            <div className="page-content">
              {/* Search bar */}
              <div style={{position:'relative',marginBottom:'12px'}}>
                <span style={{position:'absolute',left:'10px',top:'50%',transform:'translateY(-50%)',color:'#aaa',fontSize:'16px',pointerEvents:'none'}}>🔍</span>
                <input
                  placeholder="Search by name, SKU, colour, barcode, category..."
                  value={bulkSearch}
                  onChange={e => { setBulkSearch(e.target.value); setBulkPage(1); }}
                  style={{width:'100%',padding:'8px 12px 8px 34px',borderRadius:'8px',border:'1px solid #ddd',fontSize:'14px',boxSizing:'border-box'}}
                />
                {bulkSearch && (
                  <button onClick={() => { setBulkSearch(''); setBulkPage(1); }}
                    style={{position:'absolute',right:'10px',top:'50%',transform:'translateY(-50%)',background:'none',border:'none',cursor:'pointer',color:'#aaa',fontSize:'16px'}}>✕</button>
                )}
              </div>

              {/* Controls bar */}
              <div style={{display:'flex',flexWrap:'wrap',gap:'10px',alignItems:'center',marginBottom:'12px'}}>
                <select value={bulkCategoryFilter} onChange={e => { setBulkCategoryFilter(e.target.value); setBulkPage(1); }}
                  style={{padding:'7px 10px',borderRadius:'6px',border:'1px solid #ddd',fontSize:'14px',minWidth:'170px'}}>
                  <option value="">All Categories</option>
                  {allCats.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <select value={bulkStickerType} onChange={e => setBulkStickerType(e.target.value)}
                  style={{padding:'7px 10px',borderRadius:'6px',border:'1px solid #ddd',fontSize:'14px'}}>
                  {STICKER_TYPES.map(s => <option key={s.id} value={s.id}>{s.label} ({s.size})</option>)}
                </select>
                <button onClick={toggleAll}
                  style={{padding:'7px 14px',borderRadius:'6px',border:'1px solid var(--burgundy)',background:'#fff',color:'var(--burgundy)',cursor:'pointer',fontSize:'13px'}}>
                  {allSelected ? 'Deselect All' : 'Select All'}
                </button>
                {bulkSelectedIds.size > 0 && (
                  <button onClick={() => setBulkSelectedIds(new Set())}
                    style={{padding:'7px 14px',borderRadius:'6px',border:'1px solid #ccc',background:'#fff',color:'#666',cursor:'pointer',fontSize:'13px'}}>
                    Clear ({bulkSelectedIds.size})
                  </button>
                )}
                <button
                  disabled={bulkSelectedIds.size === 0}
                  onClick={() => {
                    if (bulkStickerType === 'four-row' && !confirmFourRowStock()) return;
                    printBulkLabels(selectedProducts.map(p => ({product:p, qty: bulkQtyMap[p.id] || 1})), bulkStickerType, tenantInfo?.name);
                  }}
                  style={{padding:'7px 18px',borderRadius:'6px',border:'none',background: bulkSelectedIds.size ? 'var(--burgundy)' : '#ccc',color:'#fff',cursor: bulkSelectedIds.size ? 'pointer' : 'default',fontSize:'14px',fontWeight:600,marginLeft:'auto'}}>
                  🖨 Print {bulkSelectedIds.size > 0 ? `${totalLabelCount} Label${totalLabelCount!==1?'s':''} (${bulkSelectedIds.size} product${bulkSelectedIds.size>1?'s':''})` : 'Labels'}
                </button>
              </div>

              {/* Table meta */}
              <div className="table-meta" style={{marginBottom:'6px'}}>
                {bq || bulkCategoryFilter
                  ? `${bulkFiltered.length} result${bulkFiltered.length !== 1 ? 's' : ''} found`
                  : `Showing ${bulkFiltered.length === 0 ? 0 : (safeBulkPage-1)*BULK_PAGE_SIZE+1}–${Math.min(safeBulkPage*BULK_PAGE_SIZE, bulkFiltered.length)} of ${bulkFiltered.length} products`}
                {bulkSelectedIds.size > 0 && <span style={{marginLeft:'12px',color:'var(--burgundy)',fontWeight:600}}>{bulkSelectedIds.size} selected · {totalLabelCount} labels total</span>}
              </div>

              {/* Table */}
              <div className="table-scroll-wrap">
                <table>
                  <thead>
                    <tr>
                      <th style={{width:'36px'}}>
                        <input type="checkbox" checked={allSelected} onChange={toggleAll}
                          style={{width:'16px',height:'16px',cursor:'pointer'}} />
                      </th>
                      <th>Name</th><th>Category</th><th>Colour</th><th>SKU</th><th>Barcode</th><th>Stock</th><th>Price</th>
                      <th style={{width:'90px',textAlign:'center'}}>Label Qty</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bulkDisplayed.length === 0 && (
                      <tr><td colSpan={9} style={{textAlign:'center',color:'#888',padding:'20px'}}>No products found</td></tr>
                    )}
                    {bulkDisplayed.map(p => {
                      const checked = bulkSelectedIds.has(p.id);
                      const pQty = bulkQtyMap[p.id] || 1;
                      return (
                        <tr key={p.id} style={{background: checked ? '#EEF4FF' : '', cursor:'pointer'}}
                          onClick={() => setBulkSelectedIds(prev => { const s = new Set(prev); checked ? s.delete(p.id) : s.add(p.id); return s; })}>
                          <td onClick={e => e.stopPropagation()}>
                            <input type="checkbox" checked={checked}
                              onChange={() => setBulkSelectedIds(prev => { const s = new Set(prev); checked ? s.delete(p.id) : s.add(p.id); return s; })}
                              style={{width:'16px',height:'16px',cursor:'pointer'}} />
                          </td>
                          <td>{p.name}</td>
                          <td>{p.category}{p.subcategory ? <div style={{fontSize:'11px',color:'#888'}}>{p.subcategory}</div> : ''}</td>
                          <td>{p.color || '—'}</td>
                          <td>{p.sku}</td>
                          <td>{p.barcode}</td>
                          <td><span className={p.stockQty===0?'stock-out':p.stockQty<5?'stock-low':''}>{p.stockQty===0?'⚠ OUT':p.stockQty}</span></td>
                          <td>{p.productType === 'RENTAL' ? `Dep ₹${p.depositAmount ?? 0} + Rent ₹${p.rentAmount ?? 0}` : `₹${p.sellingPrice}`}</td>
                          <td onClick={e => e.stopPropagation()} style={{textAlign:'center'}}>
                            <input
                              type="number" min="1" max="500"
                              value={pQty}
                              disabled={!checked}
                              onChange={e => {
                                const v = Math.max(1, parseInt(e.target.value)||1);
                                setBulkQtyMap(prev => ({...prev, [p.id]: v}));
                              }}
                              style={{
                                width:'64px', padding:'5px 6px', borderRadius:'6px',
                                border: checked ? '1.5px solid var(--burgundy)' : '1px solid #ddd',
                                fontSize:'14px', textAlign:'center',
                                background: checked ? '#fff' : '#f5f5f5',
                                color: checked ? 'var(--burgundy)' : '#aaa',
                                fontWeight: checked ? 700 : 400
                              }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {bulkTotalPages > 1 && (
                <div className="pagination">
                  <button className="pg-btn" onClick={() => setBulkPage(p => Math.max(1, p-1))} disabled={safeBulkPage === 1}>‹ Prev</button>
                  {Array.from({length: bulkTotalPages}, (_, i) => i + 1)
                    .filter(pg => pg === 1 || pg === bulkTotalPages || Math.abs(pg - safeBulkPage) <= 2)
                    .reduce((acc, pg, i, arr) => {
                      if (i > 0 && pg - arr[i-1] > 1) acc.push('…');
                      acc.push(pg);
                      return acc;
                    }, [])
                    .map((pg, i) => pg === '…'
                      ? <span key={`e${i}`} className="pg-ellipsis">…</span>
                      : <button key={pg} className={`pg-btn ${pg === safeBulkPage ? 'pg-active' : ''}`} onClick={() => setBulkPage(pg)}>{pg}</button>
                    )}
                  <button className="pg-btn" onClick={() => setBulkPage(p => Math.min(bulkTotalPages, p+1))} disabled={safeBulkPage === bulkTotalPages}>Next ›</button>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── CUSTOMERS PAGE ── */}
        {activePage === 'customers' && (() => {
          const q = custSearch.toLowerCase();
          const filtered = customers.filter(c =>
            !q || [c.firstName, c.lastName, c.phone, c.email].join(' ').toLowerCase().includes(q));
          const totalCustPages = Math.max(1, Math.ceil(filtered.length / PAGE_ROWS));
          const safeCustPage = Math.min(custPage, totalCustPages);
          const custSlice = filtered.slice((safeCustPage-1)*PAGE_ROWS, safeCustPage*PAGE_ROWS);

          const openView = async (id) => {
            setCustViewId(id); setCustViewLoading(true);
            // Pre-populate with list data so basic info shows even if detail API fails
            const listData = customers.find(c => c.id === id) || null;
            setCustViewData(listData);
            try {
              const r = await axios.get(`${API}/admin/customers/${id}`);
              setCustViewData(r.data);
            } catch(e) { /* keep list data as fallback */ }
            finally { setCustViewLoading(false); }
          };

          const saveCustomerEdit = async () => {
            if (!custEditModal) return;
            setCustEditError(''); setCustEditLoading(true);
            try {
              await axios.put(`${API}/admin/customers/${custEditModal.id}`, {
                firstName: custEditModal.firstName,
                lastName:  custEditModal.lastName,
                phone:     custEditModal.phone,
              });
              setCustomers(cs => cs.map(c => c.id === custEditModal.id
                ? { ...c, firstName: custEditModal.firstName, lastName: custEditModal.lastName, phone: custEditModal.phone }
                : c));
              if (custViewData?.id === custEditModal.id) {
                setCustViewData(v => v ? { ...v, firstName: custEditModal.firstName, lastName: custEditModal.lastName, phone: custEditModal.phone } : v);
              }
              setCustEditModal(null);
              showToast('Customer updated');
            } catch(e) {
              setCustEditError(e.response?.data?.error || 'Failed to update customer');
            } finally { setCustEditLoading(false); }
          };

          const deleteCust = (c) => setConfirmDialog({
            title: 'Delete Customer',
            message: `Delete ${[c.firstName,c.lastName].filter(Boolean).join(' ') || c.phone}? Their billing history is preserved.`,
            onConfirm: async () => {
              setConfirmDialog(null);
              try {
                await axios.delete(`${API}/admin/customers/${c.id}`);
                setCustomers(cs => cs.filter(x => x.id !== c.id));
                if (custViewId === c.id) setCustViewId(null);
                showToast('Customer deleted');
              } catch(e) {
                showToast('Failed to delete customer', 'error');
              }
            }
          });

          return (
          <div className="page-content">
            <div style={{fontSize:13,color:'#6b7280',marginBottom:16}}>
              Customer records are created automatically when a phone number is entered during POS billing, and are updated on each purchase.
            </div>
            <div className="cust-toolbar">
              <input className="cust-search" placeholder="🔍 Search name or phone…"
                value={custSearch} onChange={e => { setCustSearch(e.target.value); setCustPage(1); }} />
              <span className="cust-count">{filtered.length} customers</span>
              <button className="export-csv-btn" onClick={() => exportToCsv('customers.csv', filtered, [
                { label: '#',                   key: (_, i) => i + 1 },
                { label: 'Name',               key: r => [r.firstName, r.lastName].filter(Boolean).join(' ') },
                { label: 'Phone',              key: 'phone' },
                { label: 'Email',              key: 'email' },
                { label: 'Total Orders',       key: 'totalOrders' },
                { label: 'Total Spent (₹)',    key: r => Number(r.totalSpent || 0).toFixed(2) },
                { label: 'Last Purchase Date', key: r => r.lastPurchaseDate || '' },
              ])}>⬇ Export CSV</button>
            </div>
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Customer Name</th>
                    <th>Phone Number</th>
                    <th style={{textAlign:'center'}}>Total Orders</th>
                    <th style={{textAlign:'right'}}>Total Purchase (₹)</th>
                    <th>Last Purchase</th>
                    <th style={{textAlign:'center'}}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {custSlice.length === 0 ? (
                    <tr><td colSpan={7} style={{textAlign:'center',padding:'32px',color:'#9ca3af'}}>
                      {customers.length === 0
                        ? 'No customers yet. Customer records are saved automatically when a phone number is provided during billing.'
                        : 'No customers match the search.'}
                    </td></tr>
                  ) : custSlice.map((c, i) => {
                    const fullName = [c.firstName, c.lastName].filter(Boolean).join(' ') || '—';
                    const isExpanded = custViewId === c.id;
                    return (
                      <React.Fragment key={c.id}>
                        <tr style={{cursor:'pointer'}} onClick={() => isExpanded ? setCustViewId(null) : openView(c.id)}>
                          <td className="td-num">{(safeCustPage-1)*PAGE_ROWS + i + 1}</td>
                          <td className="td-name" style={{fontWeight:600}}>{fullName}</td>
                          <td>{c.phone || '—'}</td>
                          <td style={{textAlign:'center'}}>{c.totalOrders || 0}</td>
                          <td style={{textAlign:'right',fontWeight:600,color:'#059669'}}>
                            ₹{Number(c.totalSpent||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                          </td>
                          <td style={{color:'#6b7280',fontSize:12}}>
                            {c.lastPurchaseDate
                              ? new Date(c.lastPurchaseDate + 'T00:00:00').toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})
                              : '—'}
                          </td>
                          <td style={{textAlign:'center',whiteSpace:'nowrap'}} onClick={e => e.stopPropagation()}>
                            <button className="btn-secondary" style={{fontSize:11,padding:'3px 8px',marginRight:4}}
                              onClick={() => isExpanded ? setCustViewId(null) : openView(c.id)}>
                              {isExpanded ? '▲ Hide' : '▼ View'}
                            </button>
                            <button className="btn-secondary" style={{fontSize:11,padding:'3px 8px',marginRight:4}}
                              onClick={() => { setCustEditModal({id:c.id,firstName:c.firstName||'',lastName:c.lastName||'',phone:c.phone||''}); setCustEditError(''); }}>
                              Edit
                            </button>
                            <button style={{fontSize:11,padding:'3px 8px',background:'#fef2f2',color:'#dc2626',border:'1.5px solid #fecaca',borderRadius:6,cursor:'pointer',fontWeight:600}}
                              onClick={() => deleteCust(c)}>
                              Delete
                            </button>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr>
                            <td colSpan={7} style={{padding:0,background:'#f9fafb',borderBottom:'2px solid #e5e7eb'}}>
                              <div style={{padding:'16px 20px'}}>
                                {custViewLoading ? (
                                  <div style={{color:'#6b7280',fontSize:13,padding:'8px 0'}}>Loading…</div>
                                ) : custViewData ? (
                                  <>
                                    <div style={{display:'flex',gap:24,flexWrap:'wrap',marginBottom:12,fontSize:13,color:'#374151'}}>
                                      <div><span style={{color:'#9ca3af'}}>Name:</span> <strong>{[custViewData.firstName,custViewData.lastName].filter(Boolean).join(' ')||'—'}</strong></div>
                                      <div><span style={{color:'#9ca3af'}}>Phone:</span> <strong>{custViewData.phone||'—'}</strong></div>
                                      {custViewData.email && <div><span style={{color:'#9ca3af'}}>Email:</span> {custViewData.email}</div>}
                                      <div><span style={{color:'#9ca3af'}}>Total Orders:</span> <strong>{custViewData.totalOrders||0}</strong></div>
                                      <div><span style={{color:'#9ca3af'}}>Total Spent:</span> <strong style={{color:'#059669'}}>₹{Number(custViewData.totalSpent||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}</strong></div>
                                    </div>
                                    {custViewData.bills && custViewData.bills.length > 0 ? (
                                      <>
                                        <div style={{fontWeight:600,fontSize:12,color:'#1f2937',marginBottom:6}}>POS Bill History ({custViewData.bills.length})</div>
                                        <table className="admin-table" style={{fontSize:12}}>
                                          <thead><tr><th>Bill No</th><th>Date</th><th>Items</th><th style={{textAlign:'right'}}>Amount (₹)</th><th>Payment</th></tr></thead>
                                          <tbody>
                                            {custViewData.bills.map(b => (
                                              <tr key={b.id}>
                                                <td style={{fontFamily:'monospace',fontSize:11}}>{b.billNo}</td>
                                                <td style={{whiteSpace:'nowrap'}}>{b.date ? new Date(b.date+'T00:00:00').toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}) : '—'}</td>
                                                <td style={{textAlign:'center'}}>{b.itemCount}</td>
                                                <td style={{textAlign:'right',fontWeight:600}}>₹{Number(b.total||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}</td>
                                                <td>{b.paymentMode||'—'}</td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </>
                                    ) : (
                                      <div style={{fontSize:12,color:'#9ca3af'}}>No POS bill history found for this phone number.</div>
                                    )}
                                  </>
                                ) : (
                                  <div style={{color:'#dc2626',fontSize:13}}>Failed to load customer details.</div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {totalCustPages > 1 && (
              <div className="tbl-pagination">
                <button className="tbl-pg-btn" onClick={() => setCustPage(p=>Math.max(1,p-1))} disabled={safeCustPage===1}>‹ Prev</button>
                <span className="tbl-pg-info">Page {safeCustPage} of {totalCustPages}</span>
                <button className="tbl-pg-btn" onClick={() => setCustPage(p=>Math.min(totalCustPages,p+1))} disabled={safeCustPage===totalCustPages}>Next ›</button>
              </div>
            )}

            {/* Edit customer modal */}
            {custEditModal && (
              <div className="modal-overlay" onClick={() => setCustEditModal(null)}>
                <div className="modal-box" style={{maxWidth:420}} onClick={e => e.stopPropagation()}>
                  <h3 style={{margin:'0 0 16px',fontSize:16}}>Edit Customer</h3>
                  <div style={{display:'grid',gap:12}}>
                    <div>
                      <label className="modal-label">First Name</label>
                      <input value={custEditModal.firstName}
                        onChange={e => setCustEditModal(m => ({...m, firstName: e.target.value}))}
                        placeholder="First name" style={{marginTop:4}} />
                    </div>
                    <div>
                      <label className="modal-label">Last Name</label>
                      <input value={custEditModal.lastName}
                        onChange={e => setCustEditModal(m => ({...m, lastName: e.target.value}))}
                        placeholder="Last name" style={{marginTop:4}} />
                    </div>
                    <div>
                      <label className="modal-label">Phone Number</label>
                      <input value={custEditModal.phone}
                        onChange={e => setCustEditModal(m => ({...m, phone: e.target.value}))}
                        placeholder="Phone number" style={{marginTop:4}} />
                    </div>
                  </div>
                  {custEditError && <div style={{fontSize:13,color:'#dc2626',marginTop:10}}>{custEditError}</div>}
                  <div style={{marginTop:16,display:'flex',gap:10,justifyContent:'flex-end'}}>
                    <button className="btn-secondary" onClick={() => setCustEditModal(null)}>Cancel</button>
                    <button className="btn-primary" disabled={custEditLoading} onClick={saveCustomerEdit}>
                      {custEditLoading ? 'Saving…' : 'Save Changes'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        );})()}{/* end customers page */}

        {/* ── ORDERS PAGE ── */}
        {activePage === 'orders' && (() => {
          const q = orderSearch.toLowerCase();
          const srcFiltered = orders.filter(o => orderSourceFilter==='ALL' || o.source===orderSourceFilter);
          const statusFiltered = srcFiltered.filter(o => orderStatusFilter==='ALL' || (o.fulfillmentStatus||'').toLowerCase()==='cancelled');
          const filtered = statusFiltered.filter(o => !q || [o.orderNumber,o.customerName,o.customerContact,o.city].join(' ').toLowerCase().includes(q));
          const cancelledCount = srcFiltered.filter(o => (o.fulfillmentStatus||'').toLowerCase()==='cancelled').length;
          const totalOrdPages = Math.max(1, Math.ceil(filtered.length / PAGE_ROWS));
          const safeOrdPage = Math.min(orderPage, totalOrdPages);
          const ordSlice = filtered.slice((safeOrdPage-1)*PAGE_ROWS, safeOrdPage*PAGE_ROWS);
          const sourceCounts = { ALL: orders.length, SHOPIFY: orders.filter(o=>o.source==='SHOPIFY').length, POS: orders.filter(o=>o.source==='POS').length, ONLINE: orders.filter(o=>o.source==='ONLINE').length };

          // Online order stats
          const onlineOrders = orders.filter(o => o.source === 'ONLINE');
          const onlineCounts = { pending: 0, confirmed: 0, shipped: 0, delivered: 0, cancelled: 0 };
          let onlineRevenue = 0;
          onlineOrders.forEach(o => {
            const s = (o.fulfillmentStatus||'pending').toLowerCase();
            if (onlineCounts[s] !== undefined) onlineCounts[s]++;
            onlineRevenue += Number(o.total||0);
          });

          const statusSelectClass = (st) => {
            const s = (st||'pending').toLowerCase();
            return `ord-status-select st-${['pending','confirmed','shipped','delivered','cancelled'].includes(s) ? s : 'pending'}`;
          };

          return (
          <div className="page-content">
            {/* Online order stats cards */}
            {(orderSourceFilter === 'ALL' || orderSourceFilter === 'ONLINE') && onlineOrders.length > 0 && (
              <div className="ord-stats-row">
                <div className="ord-stat-card ord-stat-pending">
                  <div className="osc-label">Pending</div>
                  <div className="osc-val">{onlineCounts.pending}</div>
                  <div className="osc-sub">awaiting confirmation</div>
                </div>
                <div className="ord-stat-card ord-stat-confirmed">
                  <div className="osc-label">Confirmed</div>
                  <div className="osc-val">{onlineCounts.confirmed}</div>
                  <div className="osc-sub">being prepared</div>
                </div>
                <div className="ord-stat-card ord-stat-shipped">
                  <div className="osc-label">Shipped</div>
                  <div className="osc-val">{onlineCounts.shipped}</div>
                  <div className="osc-sub">in transit</div>
                </div>
                <div className="ord-stat-card ord-stat-delivered">
                  <div className="osc-label">Delivered</div>
                  <div className="osc-val">{onlineCounts.delivered}</div>
                  <div className="osc-sub">completed</div>
                </div>
                <div className="ord-stat-card">
                  <div className="osc-label">Online Revenue</div>
                  <div className="osc-val" style={{fontSize:18}}>₹{onlineRevenue.toLocaleString('en-IN',{maximumFractionDigits:0})}</div>
                  <div className="osc-sub">{onlineOrders.length} web orders</div>
                </div>
              </div>
            )}

            <div className="cust-toolbar">
              <input className="cust-search" placeholder="Search order #, customer, city..."
                value={orderSearch} onChange={e => { setOrderSearch(e.target.value); setOrderPage(1); }} />
              <div className="order-src-filters">
                {['ALL','SHOPIFY','POS','ONLINE'].map(src => (
                  <button key={src} className={`src-filter-btn ${orderSourceFilter===src?'src-active':''}`}
                    onClick={() => { setOrderSourceFilter(src); setOrderPage(1); }}>
                    {src==='ALL'?'All':src==='SHOPIFY'?'Shopify':src==='POS'?'Offline':'Online Shop'}
                    <span className="src-count">{sourceCounts[src]}</span>
                  </button>
                ))}
              </div>
              <div className="order-src-filters">
                {['ALL','CANCELLED'].map(st => (
                  <button key={st} className={`src-filter-btn ${orderStatusFilter===st?'src-active':''}`}
                    onClick={() => { setOrderStatusFilter(st); setOrderPage(1); }}>
                    {st==='ALL'?'All Statuses':'Cancelled'}
                    {st==='CANCELLED' && <span className="src-count">{cancelledCount}</span>}
                  </button>
                ))}
              </div>
              <span className="cust-count">{filtered.length} orders</span>
              <button onClick={refreshOrders} className="export-csv-btn" disabled={ordersLoading} style={{marginLeft:'auto'}}>
                {ordersLoading ? '...' : '↻ Refresh'}
              </button>
            </div>

            {ordersLoading ? (
              <div style={{textAlign:'center',padding:'56px 0',color:'var(--text-muted)',fontSize:15}}>Loading orders…</div>
            ) : (
            <div className="data-table-wrap">
              <table className="data-table">
                <thead><tr><th>Source</th><th>Order #</th><th>Customer</th><th>Date</th><th>Items</th><th>Total</th><th>Payment</th><th>Status</th><th></th><th></th></tr></thead>
                <tbody>
                  {ordSlice.map(o => (
                    <React.Fragment key={o.id}>
                      <tr className={`order-row ${expandedOrder===o.id?'order-row-open':''}`}
                        onClick={() => setExpandedOrder(expandedOrder===o.id ? null : o.id)}
                        style={{cursor:'pointer'}}>
                        <td><span className={`src-badge src-${o.source}`}>{o.source==='SHOPIFY'?'Shopify':o.source==='POS'?'POS':'Online'}</span></td>
                        <td className="td-ordnum">{o.orderNumber}</td>
                        <td className="td-name">{o.source==='POS' ? 'Walk-in' : (o.customerName || o.customerContact || '—')}</td>
                        <td className="td-date">{o.orderedAt ? o.orderedAt.slice(0,10) : '—'}</td>
                        <td className="td-center">{o.items?.length || 0}</td>
                        <td className="td-amt">₹{Number(o.total||0).toLocaleString('en-IN',{maximumFractionDigits:2})}</td>
                        <td><span className="pay-badge">{o.paymentMethod || '—'}</span></td>
                        <td onClick={e => e.stopPropagation()}>
                          {(o.fulfillmentStatus||'').toLowerCase() === 'cancelled' ? (
                            <span className="status-badge status-cancelled">Cancelled</span>
                          ) : o.source === 'ONLINE' ? (
                            <select
                              value={(o.fulfillmentStatus||'pending').toUpperCase()}
                              onChange={e => updateOrderStatus(o.id, e.target.value)}
                              className={statusSelectClass(o.fulfillmentStatus)}>
                              {['PENDING','CONFIRMED','SHIPPED','DELIVERED'].map(s => (
                                <option key={s} value={s}>{s.charAt(0)+s.slice(1).toLowerCase()}</option>
                              ))}
                            </select>
                          ) : (
                            <>
                              <span className={`status-badge status-${(o.financialStatus||'').toLowerCase()}`}>{o.financialStatus}</span>
                              {o.fulfillmentStatus && <span className={`status-badge status-${(o.fulfillmentStatus||'').toLowerCase()}`} style={{marginLeft:4}}>{o.fulfillmentStatus}</span>}
                            </>
                          )}
                        </td>
                        <td className="td-expand">{expandedOrder===o.id?'▲':'▼'}</td>
                        <td onClick={e => e.stopPropagation()}>
                          <RowActionMenu id={`ord-${o.id}`} openId={orderMenuOpen} setOpenId={setOrderMenuOpen} items={[
                            ...(o.source === 'ONLINE' && o.cancellable ? [
                              { icon: 'cancel', label: 'Cancel Order', onClick: () => openCancelOrderModal(o) },
                            ] : []),
                            { icon: 'trash', label: 'Delete Order', onClick: () => deleteOrder(o) },
                          ]} />
                        </td>
                      </tr>
                      {expandedOrder===o.id && (
                        <tr className="order-items-row">
                          <td colSpan={10}>
                            <div className="order-items-wrap">
                              {/* Delivery address block */}
                              {(() => {
                                const fullAddr = o.source === 'ONLINE'
                                  ? [o.houseNo, o.street, o.city, o.pincode, o.state, o.country].filter(Boolean).join(', ')
                                  : o.shippingAddress
                                    ? [o.shippingAddress, o.city].filter(Boolean).join(', ')
                                    : o.city || '';
                                return (
                                  <div style={{ display:'flex', gap:24, flexWrap:'wrap', marginBottom:10, padding:'12px 16px', background:'var(--burgundy-l)', borderRadius:8, border:'1px solid #F0CDD5' }}>
                                    <div style={{ minWidth:220 }}>
                                      <div style={{ fontSize:11, fontWeight:700, color:'var(--burgundy)', letterSpacing:0.5, marginBottom:6 }}>DELIVERY ADDRESS</div>
                                      {o.source === 'ONLINE' ? (
                                        <div style={{ fontSize:13, color:'#1f2937', lineHeight:2 }}>
                                          {o.houseNo && <div><span style={{color:'#6B7280',fontSize:11}}>House/Flat:</span> {o.houseNo}</div>}
                                          {o.street   && <div><span style={{color:'#6B7280',fontSize:11}}>Street:</span> {o.street}</div>}
                                          {o.city     && <div><span style={{color:'#6B7280',fontSize:11}}>City/District:</span> {o.city}</div>}
                                          {o.pincode  && <div><span style={{color:'#6B7280',fontSize:11}}>PIN Code:</span> {o.pincode}</div>}
                                          {o.state    && <div><span style={{color:'#6B7280',fontSize:11}}>State:</span> {o.state}</div>}
                                          {o.country  && <div><span style={{color:'#6B7280',fontSize:11}}>Country:</span> {o.country}</div>}
                                          {!o.houseNo && !o.street && !o.city && !o.pincode && !o.state && <span style={{color:'#9CA3AF'}}>No address provided</span>}
                                        </div>
                                      ) : (
                                        <div style={{ fontSize:13, color:'#1f2937', lineHeight:1.6 }}>
                                          {fullAddr || <span style={{color:'#9CA3AF'}}>No address provided</span>}
                                        </div>
                                      )}
                                    </div>
                                    <div>
                                      <div style={{ fontSize:11, fontWeight:700, color:'var(--burgundy)', letterSpacing:0.5, marginBottom:6 }}>CONTACT</div>
                                      <div style={{ fontSize:13, color:'#1f2937' }}>
                                        {o.phone || o.customerContact || <span style={{color:'#9CA3AF'}}>—</span>}
                                      </div>
                                    </div>
                                    {o.customerName && (
                                      <div>
                                        <div style={{ fontSize:11, fontWeight:700, color:'var(--burgundy)', letterSpacing:0.5, marginBottom:6 }}>CUSTOMER</div>
                                        <div style={{ fontSize:13, color:'#1f2937' }}>{o.customerName}</div>
                                      </div>
                                    )}
                                    <div style={{marginLeft:'auto',alignSelf:'flex-start'}}>
                                      <button onClick={e => { e.stopPropagation(); printOrderShippingLabel(o, tenantInfo?.name, tenantInfo?.shopAddress); }}
                                        title="Print Shipping Label"
                                        style={{background:'var(--burgundy)',color:'#fff',border:'none',borderRadius:8,padding:'7px 14px',fontSize:12,fontWeight:700,cursor:'pointer',whiteSpace:'nowrap'}}>
                                        Print Label
                                      </button>
                                    </div>
                                  </div>
                                );
                              })()}
                              {(o.fulfillmentStatus||'').toLowerCase() === 'cancelled' && (
                                <div style={{ display:'flex', gap:24, flexWrap:'wrap', marginBottom:10, padding:'12px 16px', background:'#FFF7ED', borderRadius:8, border:'1px solid #FED7AA' }}>
                                  <div style={{ minWidth:200 }}>
                                    <div style={{ fontSize:11, fontWeight:700, color:'#C2410C', letterSpacing:0.5, marginBottom:6 }}>CANCELLATION</div>
                                    <div style={{ fontSize:13, color:'#1f2937', lineHeight:1.8 }}>
                                      <div><span style={{color:'#6B7280',fontSize:11}}>Reason:</span> {formatCancelReason(o.cancellationReason)}</div>
                                      {o.cancellationRemarks && <div><span style={{color:'#6B7280',fontSize:11}}>Remarks:</span> {o.cancellationRemarks}</div>}
                                      <div><span style={{color:'#6B7280',fontSize:11}}>Cancelled by:</span> {o.cancelledByRole || '—'}</div>
                                      <div><span style={{color:'#6B7280',fontSize:11}}>Cancelled at:</span> {o.cancelledAt ? new Date(o.cancelledAt).toLocaleString('en-IN') : '—'}</div>
                                      <div><span style={{color:'#6B7280',fontSize:11}}>Stock restored:</span> {o.stockRestored ? 'Yes' : 'No'}</div>
                                    </div>
                                  </div>
                                  {o.refundStatus && (
                                    <div style={{ minWidth:160 }}>
                                      <div style={{ fontSize:11, fontWeight:700, color:'#C2410C', letterSpacing:0.5, marginBottom:6 }}>REFUND</div>
                                      <div style={{ fontSize:13, color:'#1f2937', lineHeight:1.8 }}>
                                        <div>
                                          <span style={{color:'#6B7280',fontSize:11}}>Status:</span>{' '}
                                          <span className={`status-badge status-${o.refundStatus.toLowerCase()==='completed' ? 'refunded' : o.refundStatus.toLowerCase()}`}>{o.refundStatus}</span>
                                        </div>
                                        {o.refundAmount != null && <div><span style={{color:'#6B7280',fontSize:11}}>Amount:</span> ₹{Number(o.refundAmount).toFixed(2)}</div>}
                                      </div>
                                      {o.refundStatus === 'PROCESSING' && (
                                        <button onClick={e => { e.stopPropagation(); syncRefundStatus(o); }}
                                          disabled={refundSyncingId === o.id}
                                          style={{marginTop:8,background:'#fff',color:'#C2410C',border:'1.5px solid #FED7AA',borderRadius:8,padding:'6px 12px',fontSize:12,fontWeight:700,cursor:'pointer'}}>
                                          {refundSyncingId === o.id ? 'Checking…' : '🔄 Check Refund Status'}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                              <table className="order-items-table">
                                <thead><tr><th>Product</th><th>SKU / Barcode</th><th>Variant</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead>
                                <tbody>
                                  {(o.items||[]).map((item,idx) => {
                                    let comboDetail = null;
                                    if (item.comboContents) {
                                      try {
                                        const parts = JSON.parse(item.comboContents);
                                        comboDetail = (
                                          <ul className="combo-item-list">
                                            {parts.map((p,pi) => (
                                              <li key={pi}>{p.productName} ({p.barcode}) x{p.qty}</li>
                                            ))}
                                          </ul>
                                        );
                                      } catch {}
                                    }
                                    return (
                                      <tr key={idx}>
                                        <td>{item.productName}{comboDetail}</td>
                                        <td className="td-sku">{item.sku||'—'}</td>
                                        <td className="td-sku">{variantLabel(item)||'—'}</td>
                                        <td className="td-center">{item.quantity}</td>
                                        <td className="td-amt">₹{Number(item.price||0).toFixed(2)}</td>
                                        <td className="td-amt">₹{(Number(item.quantity||0)*Number(item.price||0)).toFixed(2)}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                              {/* Order-level discount totals — POS bills only */}
                              {o.source === 'POS' && (
                                <div style={{display:'flex',justifyContent:'flex-end',marginTop:10}}>
                                  <div style={{minWidth:260,fontSize:13}}>
                                    {Number(o.discountAmount||0) > 0 && (
                                      <>
                                        <div style={{display:'flex',justifyContent:'space-between',padding:'3px 0',color:'#374151'}}>
                                          <span>Subtotal</span>
                                          <span>₹{Number(o.subTotal||0).toFixed(2)}</span>
                                        </div>
                                        <div style={{display:'flex',justifyContent:'space-between',padding:'3px 0',color:'#dc2626',fontWeight:600}}>
                                          <span>Discount</span>
                                          <span>- ₹{Number(o.discountAmount||0).toFixed(2)}</span>
                                        </div>
                                      </>
                                    )}
                                    {Number(o.totalGst||0) > 0 && (
                                      <>
                                        <div style={{display:'flex',justifyContent:'space-between',padding:'2px 0',color:'#6b7280',fontSize:12}}>
                                          <span>Taxable Value</span>
                                          <span>₹{Number(o.taxableAmount||0).toFixed(2)}</span>
                                        </div>
                                        {Number(o.cgst||0) > 0 && <div style={{display:'flex',justifyContent:'space-between',padding:'2px 0',color:'#6b7280',fontSize:12}}><span>CGST</span><span>₹{Number(o.cgst||0).toFixed(2)}</span></div>}
                                        {Number(o.sgst||0) > 0 && <div style={{display:'flex',justifyContent:'space-between',padding:'2px 0',color:'#6b7280',fontSize:12}}><span>SGST</span><span>₹{Number(o.sgst||0).toFixed(2)}</span></div>}
                                        {Number(o.igst||0) > 0 && <div style={{display:'flex',justifyContent:'space-between',padding:'2px 0',color:'#6b7280',fontSize:12}}><span>IGST</span><span>₹{Number(o.igst||0).toFixed(2)}</span></div>}
                                        <div style={{display:'flex',justifyContent:'space-between',padding:'2px 0',color:'#6b7280',fontSize:12,fontWeight:600}}>
                                          <span>Total GST</span><span>₹{Number(o.totalGst||0).toFixed(2)}</span>
                                        </div>
                                      </>
                                    )}
                                    <div style={{display:'flex',justifyContent:'space-between',padding:'5px 0',borderTop:'2px solid var(--burgundy)',marginTop:2,fontWeight:700,fontSize:14,color:'var(--burgundy)'}}>
                                      <span>Total</span>
                                      <span>₹{Number(o.total||0).toFixed(2)}</span>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            )}
            {totalOrdPages > 1 && !ordersLoading && (
              <div className="tbl-pagination">
                <button className="tbl-pg-btn" onClick={() => setOrderPage(p=>Math.max(1,p-1))} disabled={safeOrdPage===1}>Prev</button>
                <span className="tbl-pg-info">Page {safeOrdPage} of {totalOrdPages}</span>
                <button className="tbl-pg-btn" onClick={() => setOrderPage(p=>Math.min(totalOrdPages,p+1))} disabled={safeOrdPage===totalOrdPages}>Next</button>
              </div>
            )}
          </div>
        );})()}{/* end orders page */}

        {/* ── RENTAL PAGE (Gosuas tenant only) ── */}
        {activePage === 'rental' && tenantInfo?.subdomain === 'gosuas' && (
          <div className="page-content">
            <section>
              <h2>New Rental</h2>
              <div className="barcode-row">
                <input
                  ref={rentalCodeRef}
                  placeholder="Scan barcode or enter product code"
                  autoFocus
                  value={rentalCode}
                  onChange={e => setRentalCode(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && lookupRentalProduct()}
                />
                <button onClick={lookupRentalProduct}>Find Product</button>
              </div>
              {rentalError && <p className="error-msg">{rentalError}</p>}
              {rentalProduct && (
                <div className="rental-product-preview">
                  <strong>{rentalProduct.name}</strong>
                  <span>SKU: {rentalProduct.sku || '—'} · Barcode: {rentalProduct.barcode} · Total stock: {rentalProduct.stockQty}</span>
                </div>
              )}

              <div className="rental-form-grid">
                <div>
                  <label className="modal-label">Booking Date</label>
                  <input type="date" value={rentalBookingDate}
                    onChange={e => setRentalBookingDate(e.target.value)} />
                </div>
                <div>
                  <label className="modal-label">Event Period (days)</label>
                  <input type="number" min="1" value={rentalEventDays}
                    onChange={e => setRentalEventDays(Math.max(1, Number(e.target.value) || 1))} />
                </div>
                <div>
                  <label className="modal-label">Quantity</label>
                  <input type="number" min="1" value={rentalQty}
                    onChange={e => setRentalQty(Math.max(1, Number(e.target.value) || 1))} />
                </div>
                <div>
                  <label className="modal-label">Advance Amount (₹)</label>
                  <input type="number" min="0" placeholder="0" value={rentalAdvance}
                    onChange={e => setRentalAdvance(e.target.value)} />
                </div>
                <div>
                  <label className="modal-label">Deposit Amount (₹)</label>
                  <input type="number" min="0" placeholder="0" value={rentalDeposit}
                    onChange={e => setRentalDeposit(e.target.value)} />
                </div>
                <div>
                  <label className="modal-label">Rent (₹)</label>
                  <input type="number" min="0" placeholder="0" value={rentalRent}
                    onChange={e => setRentalRent(e.target.value)} />
                </div>
                <div>
                  <label className="modal-label">Total (₹)</label>
                  <input type="text" disabled value={((Number(rentalAdvance) || 0) + (Number(rentalDeposit) || 0) + (Number(rentalRent) || 0)).toFixed(2)} />
                </div>
                <div>
                  <label className="modal-label">Customer Name <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                  <input placeholder="Walk-in Customer" value={rentalCustName}
                    onChange={e => setRentalCustName(e.target.value)} />
                </div>
                <div>
                  <label className="modal-label">Mobile Number <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                  <input placeholder="Optional" value={rentalCustMobile}
                    onChange={e => setRentalCustMobile(e.target.value)} />
                </div>
              </div>

              <button disabled={!rentalProduct || !rentalBookingDate} onClick={createRental}>Generate Rental</button>
            </section>

            <section style={{marginTop:20}}>
              <h2>Rental History</h2>
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Rental #</th><th>Product</th><th>Qty</th><th>Customer</th><th>Contact</th>
                      <th>Booking Window</th><th>Advance</th><th>Deposit</th><th>Rent</th><th>Total</th><th>Status</th><th></th><th></th><th></th><th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rentals.length === 0 && (
                      <tr><td colSpan={15} style={{textAlign:'center',color:'#888',padding:'16px'}}>No rentals yet</td></tr>
                    )}
                    {rentals.map(r => (
                      <tr key={r.id}>
                        <td className="td-ordnum">{r.rentalNo}</td>
                        <td className="td-name">{r.productName}</td>
                        <td className="td-center">{r.quantity}</td>
                        <td className="td-name">{r.customerName || '—'}</td>
                        <td>{r.customerMobile || '—'}</td>
                        <td className="td-date">{r.bookingDate || '—'}{r.bookingEndDate && r.bookingEndDate !== r.bookingDate ? ` → ${r.bookingEndDate}` : ''}{r.eventPeriodDays ? ` (${r.eventPeriodDays}d)` : ''}</td>
                        <td className="td-amt">₹{Number(r.advanceAmount || 0).toFixed(2)}</td>
                        <td className="td-amt">
                          ₹{Number(r.depositAmount || 0).toFixed(2)}
                          {r.status === 'RETURNED' && (
                            <div className="rental-refund-note">
                              {Number(r.deductionAmount || 0) > 0 && <span className="rental-deduction">− ₹{Number(r.deductionAmount).toFixed(2)} damage</span>}
                              <span className="rental-refunded">Refunded ₹{Number(r.refundAmount ?? r.depositAmount ?? 0).toFixed(2)}</span>
                            </div>
                          )}
                        </td>
                        <td className="td-amt">₹{Number(r.rentAmount || 0).toFixed(2)}</td>
                        <td className="td-amt">₹{Number(r.totalAmount || 0).toFixed(2)}</td>
                        <td>
                          <span className={`status-badge status-${(r.status || '').toLowerCase()}`}>{r.status}</span>
                          {r.status === 'RETURNED' && r.returnedAt && <div className="td-date" style={{marginTop:4}}>{r.returnedAt.slice(0,10)}</div>}
                        </td>
                        <td>
                          {r.status !== 'RETURNED' && (
                            <button className="rental-return-btn" onClick={() => openReturnModal(r)}>Return</button>
                          )}
                        </td>
                        <td><button className="rental-edit-btn" onClick={() => openRentalEdit(r)}>✎ Edit</button></td>
                        <td><button className="rental-edit-btn" onClick={() => printRentalReceipt(r, tenantInfo?.name)}>🖨 Receipt</button></td>
                        <td><button className="delete-btn" onClick={() => deleteRental(r)}>🗑</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}{/* end rental page */}

        {/* ── PLAN PAGE ── */}
        {activePage === 'plan' && (() => {
          const plan = tenantInfo?.plan || 'FREE';
          const billingCycle = tenantInfo?.billingCycle || null;
          const planExpiresAt = tenantInfo?.planExpiresAt || null;
          const isPaid = plan === 'STARTER' || plan === 'PRO';
          const isLegacyPro = plan === 'PRO';
          const productCount = products.length;
          const FREE_LIMIT = 50;
          const usagePct = !isPaid ? Math.min(100, Math.round((productCount / FREE_LIMIT) * 100)) : null;
          const planIconClass = { FREE: 'plan-icon-free', STARTER: 'plan-icon-starter', PRO: 'plan-icon-pro' }[plan] || 'plan-icon-free';

          const expiryDate = planExpiresAt ? new Date(planExpiresAt) : null;
          const daysLeft = expiryDate ? Math.ceil((expiryDate - Date.now()) / (1000*60*60*24)) : null;
          const expiryDisplay = expiryDate ? expiryDate.toLocaleDateString('en-IN', { year:'numeric', month:'short', day:'numeric' }) : null;
          const isExpiringSoon = daysLeft !== null && daysLeft <= 30 && daysLeft > 0;
          const isExpired = daysLeft !== null && daysLeft <= 0;

          return (
            <div className="page-content" style={{maxWidth:700,margin:'0 auto'}}>
              {/* ── Current plan card ── */}
              <div className="plan-current-card">
                <div style={{display:'flex',alignItems:'center',gap:14,marginBottom:14}}>
                  <div className={`${planIconClass}`} style={{width:50,height:50,borderRadius:12,display:'flex',alignItems:'center',justifyContent:'center',fontSize:24,flexShrink:0}}>
                    {isLegacyPro ? '👑' : isPaid ? '⭐' : '🆓'}
                  </div>
                  <div style={{flex:1}}>
                    <div style={{fontSize:19,fontWeight:700,color:'var(--text)'}}>
                      {isLegacyPro ? 'PRO Plan (Legacy)' : isPaid ? 'ShopClaude Plan' : 'Free Plan'}
                    </div>
                    <div style={{fontSize:13,fontWeight:600,marginTop:2,color: isExpired ? '#dc2626' : tenantInfo?.status==='ACTIVE' ? '#16a34a' : '#dc2626'}}>
                      {isExpired ? '⚠ Expired' : tenantInfo?.status==='ACTIVE' ? '✓ Active' : (tenantInfo?.status || '—')}
                    </div>
                  </div>
                  {isPaid && billingCycle && (
                    <span className={`plan-cycle-badge ${billingCycle==='YEARLY' ? 'plan-cycle-yearly' : 'plan-cycle-monthly'}`}>
                      {billingCycle === 'YEARLY' ? 'Yearly' : 'Monthly'}
                    </span>
                  )}
                </div>

                {isPaid && expiryDisplay && (
                  <div style={{padding:'10px 14px',borderRadius:8,marginBottom:14,background: isExpired?'#fef2f2':isExpiringSoon?'#fef3c7':'#f0fdf4',border:`1px solid ${isExpired?'#fecaca':isExpiringSoon?'#fcd34d':'#bbf7d0'}`}}>
                    <span style={{fontSize:13,fontWeight:600,color: isExpired?'#dc2626':isExpiringSoon?'#92400e':'#166534'}}>
                      {isExpired ? '⚠ Expired on ' : isExpiringSoon ? '⚡ Expires soon — ' : '📅 Active until '}
                      <strong>{expiryDisplay}</strong>
                      {daysLeft !== null && daysLeft > 0 && <span style={{fontWeight:400}}> ({daysLeft} day{daysLeft!==1?'s':''} left)</span>}
                    </span>
                  </div>
                )}

                {!isPaid && (
                  <div style={{marginBottom:16}}>
                    <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
                      <span style={{fontSize:14,color:'#4b5563',fontWeight:600}}>Product usage</span>
                      <span style={{fontSize:14,color: productCount>=FREE_LIMIT?'#dc2626':'#374151',fontWeight:700}}>{productCount} / {FREE_LIMIT}</span>
                    </div>
                    <div className="usage-bar-wrap">
                      <div className={`usage-bar-fill ${usagePct>=90?'usage-bar-crit':usagePct>=70?'usage-bar-warn':'usage-bar-ok'}`} style={{width:`${usagePct}%`}} />
                    </div>
                    {productCount >= FREE_LIMIT && (
                      <div style={{marginTop:8,padding:'8px 12px',background:'#fef2f2',borderRadius:8,fontSize:13,color:'#dc2626',fontWeight:600}}>
                        ⚠ Product limit reached. Upgrade to add more products.
                      </div>
                    )}
                  </div>
                )}

                <div style={{borderTop:'1px solid #f3f4f6',paddingTop:14}}>
                  <div style={{fontSize:13,fontWeight:600,color:'#374151',marginBottom:9}}>What's included</div>
                  <ul style={{margin:0,padding:0,listStyle:'none',display:'flex',flexDirection:'column',gap:6}}>
                    {(isLegacyPro
                      ? ['Everything in STARTER','Custom domain','White-label','Dedicated support']
                      : isPaid
                      ? ['Unlimited products','POS billing','Online shop','Full reports','Priority support']
                      : ['Up to 50 products','POS billing','Online shop','Basic reports']
                    ).map(f => (
                      <li key={f} style={{display:'flex',gap:8,fontSize:13,color:'#374151'}}><span style={{color:'#16a34a',flexShrink:0}}>✓</span>{f}</li>
                    ))}
                    {!isPaid && ['Unlimited products','Priority support'].map(f => (
                      <li key={f} style={{display:'flex',gap:8,fontSize:13,color:'#9ca3af'}}><span style={{flexShrink:0}}>✗</span>{f}</li>
                    ))}
                  </ul>
                </div>
              </div>

              {upgradeError && (
                <div style={{marginBottom:16,padding:'10px 16px',background:'#fef2f2',border:'1.5px solid #fecaca',borderRadius:10,fontSize:13,color:'#dc2626',fontWeight:600}}>
                  {upgradeError}
                </div>
              )}

              {/* ── Upgrade / Renew cards (not for legacy PRO) ── */}
              {!isLegacyPro && (
                <div>
                  <div style={{fontSize:14,fontWeight:700,color:'var(--text)',marginBottom:14,textAlign:'center'}}>
                    {isPaid ? 'Renew or extend your plan' : 'Upgrade to unlock everything'}
                  </div>
                  <div className="plan-upgrade-grid">
                    {/* Monthly */}
                    <div className="plan-card-monthly">
                      <div style={{fontSize:11,fontWeight:800,color:'var(--text-muted)',letterSpacing:1,marginBottom:8,textTransform:'uppercase'}}>Monthly</div>
                      <div style={{fontSize:34,fontWeight:800,color:'var(--text)',lineHeight:1}}>₹999</div>
                      <div style={{fontSize:12,color:'var(--text-muted)',marginBottom:12}}>per month</div>
                      <div style={{fontSize:12,color:'var(--text-muted)',marginBottom:18,lineHeight:1.5}}>1 month access<br/>renew anytime</div>
                      <button className="plan-btn-monthly" onClick={() => upgradeToPlan('MONTHLY')} disabled={!!upgradingPlan}>
                        {upgradingPlan==='MONTHLY' ? 'Processing…' : isPaid ? 'Renew Monthly' : 'Subscribe Monthly'}
                      </button>
                    </div>
                    {/* Yearly — best value */}
                    <div className="plan-card-yearly">
                      <div className="plan-card-badge">BEST VALUE</div>
                      <div style={{fontSize:11,fontWeight:800,color:'rgba(255,255,255,0.65)',letterSpacing:1,marginBottom:8,textTransform:'uppercase',position:'relative',zIndex:1}}>Yearly</div>
                      <div style={{fontSize:34,fontWeight:800,color:'#fff',lineHeight:1,position:'relative',zIndex:1}}>₹9,588</div>
                      <div style={{fontSize:12,color:'rgba(255,255,255,0.6)',marginBottom:8,position:'relative',zIndex:1}}>per year</div>
                      <div style={{background:'rgba(255,255,255,0.15)',borderRadius:12,padding:'2px 10px',marginBottom:10,fontSize:11,color:'#F5D78E',fontWeight:700,position:'relative',zIndex:1}}>3 months free — 15 months total</div>
                      <div style={{fontSize:12,color:'rgba(255,255,255,0.65)',marginBottom:18,position:'relative',zIndex:1}}>₹799/month effective</div>
                      <button className="plan-btn-yearly" onClick={() => upgradeToPlan('YEARLY')} disabled={!!upgradingPlan} style={{position:'relative',zIndex:1}}>
                        {upgradingPlan==='YEARLY' ? 'Processing…' : isPaid ? 'Renew Yearly' : 'Subscribe Yearly'}
                      </button>
                    </div>
                  </div>
                  <div style={{textAlign:'center',fontSize:12,color:'var(--text-muted)'}}>
                    Secure payment via Razorpay. Questions? Email <a href="mailto:support@theshopclaude.com" style={{color:'var(--text-muted)'}}>support@theshopclaude.com</a>
                  </div>
                </div>
              )}
              {isLegacyPro && (
                <div style={{background:'#f0fdf4',border:'1.5px solid #bbf7d0',borderRadius:12,padding:'20px 32px',textAlign:'center',fontSize:14,color:'#166534'}}>
                  <strong>👑 You're on our legacy PRO plan.</strong> For billing or renewal, email <a href="mailto:support@theshopclaude.com" style={{color:'#166534'}}>support@theshopclaude.com</a>
                </div>
              )}
            </div>
          );
        })()}{/* end plan page */}

        {/* ── PDF Store page ── */}
        {activePage === 'pdf-store' && <PdfStorePage tenantInfo={tenantInfo} />}

        {/* ── Sales Returns page ── */}
        {activePage === 'returns' && (() => {
          const STATUS_COLORS = { PENDING:'#b45309', APPROVED:'var(--burgundy)', REJECTED:'#dc2626', COMPLETED:'#15803d', CANCELLED:'#6b7280' };
          const q = returnSearch.toLowerCase();
          const filtered = salesReturns.filter(r =>
            (returnStatusFilter === 'ALL' || r.status === returnStatusFilter) &&
            (!q || [r.returnNo, r.sourceBillNo, r.customerName, r.customerMobile].join(' ').toLowerCase().includes(q))
          );
          const totalRetPages = Math.max(1, Math.ceil(filtered.length / PAGE_ROWS));
          const safeRetPage = Math.min(returnPage, totalRetPages);
          const retSlice = filtered.slice((safeRetPage-1)*PAGE_ROWS, safeRetPage*PAGE_ROWS);

          const lookupPreview = async () => {
            if (!returnPreviewRef.ref.trim()) return;
            setReturnPreviewLoading(true); setReturnPreviewError(''); setReturnPreview(null);
            try {
              const res = await axios.get(`${API}/returns/preview`, {
                params: { sourceType: returnPreviewRef.sourceType, ref: returnPreviewRef.ref.trim() }
              });
              setReturnPreview(res.data);
              setReturnFormItems(res.data.items.map(i => ({
                barcode: i.barcode, productName: i.productName, unitPrice: i.unitPrice,
                returnableQty: i.returnableQty, originalQty: i.originalQty,
                returnedQty: 0, restockable: true,
              })));
              setReturnFormMeta({ returnReason: '', remarks: '', refundMode: 'CASH' });
              setReturnSubmitError('');
            } catch (err) {
              setReturnPreviewError(err.response?.data?.error || 'Sale not found. Check the reference number.');
            } finally { setReturnPreviewLoading(false); }
          };

          const submitReturn = async () => {
            const itemsToReturn = returnFormItems.filter(i => i.returnedQty > 0);
            if (!itemsToReturn.length) { setReturnSubmitError('Enter a return quantity for at least one item.'); return; }
            setReturnSubmitLoading(true); setReturnSubmitError('');
            try {
              await axios.post(`${API}/returns`, {
                sourceType: returnPreview.sourceType,
                sourceBillId: returnPreview.sourceBillId,
                returnReason: returnFormMeta.returnReason || null,
                remarks: returnFormMeta.remarks || null,
                refundMode: returnFormMeta.refundMode || null,
                items: itemsToReturn.map(i => ({
                  barcode: i.barcode, returnedQty: i.returnedQty, restockable: i.restockable
                })),
              });
              setShowCreateReturn(false); setReturnPreview(null); setReturnPreviewRef({ sourceType:'POS', ref:'' });
              loadSalesReturns(); showToast('Return created successfully');
            } catch (err) {
              setReturnSubmitError(err.response?.data?.error || 'Failed to create return.');
            } finally { setReturnSubmitLoading(false); }
          };

          const applyStatus = async (retId, newStatus) => {
            if (returnStatusBusy) return;
            setReturnStatusBusy(retId);
            try {
              await axios.put(`${API}/returns/${retId}/status`, { status: newStatus });
              await loadSalesReturns();
              // Approve / cancel move stock — refresh inventory so Home and Stock Alerts match the DB
              if (newStatus === 'APPROVED' || newStatus === 'CANCELLED') await loadProducts();
              showToast(`Return ${newStatus.toLowerCase()}`);
            } catch (err) {
              showToast(err.response?.data?.error || 'Failed to update status. Check your connection and try again.', 'error');
              loadSalesReturns();
            } finally { setReturnStatusBusy(null); }
          };

          // Status changes that move stock need an explicit confirmation first.
          const changeStatus = (ret, newStatus) => {
            const restockQty = (ret.items || []).filter(i => i.restockable).reduce((s, i) => s + (i.returnedQty || 0), 0);
            if (newStatus === 'APPROVED') {
              setConfirmDialog({
                title: `Approve ${ret.returnNo}?`,
                message: restockQty > 0
                  ? `${restockQty} unit(s) marked Restock will be added back to inventory.`
                  : 'No items are marked Restock, so inventory will not change.',
                confirmLabel: 'Approve',
                onConfirm: () => { setConfirmDialog(null); applyStatus(ret.id, newStatus); },
              });
            } else if (newStatus === 'CANCELLED' && ret.stockRestored) {
              setConfirmDialog({
                title: `Cancel ${ret.returnNo}?`,
                message: `${restockQty} unit(s) already restocked by this return will be removed from inventory again.`,
                confirmLabel: 'Cancel Return',
                onConfirm: () => { setConfirmDialog(null); applyStatus(ret.id, newStatus); },
              });
            } else {
              applyStatus(ret.id, newStatus);
            }
          };

          const lookupDirectProduct = async () => {
            if (!returnDirectSku.trim()) return;
            setReturnDirectLoading(true); setReturnDirectError(''); setReturnDirectProduct(null);
            try {
              const res = await axios.get(`${API}/returns/product-lookup`, { params: { sku: returnDirectSku.trim() } });
              setReturnDirectProduct({ ...res.data, returnedQty: 1, restockable: true });
            } catch (err) {
              setReturnDirectError(err.response?.data?.error || 'Product not found. Check the SKU or barcode.');
            } finally { setReturnDirectLoading(false); }
          };

          const addDirectItem = () => {
            if (!returnDirectProduct) return;
            if (returnDirectProduct.returnedQty < 1) { setReturnDirectError('Quantity must be at least 1.'); return; }
            const barcode = returnDirectProduct.barcode;
            const existing = returnDirectItems.find(i => i.barcode === barcode);
            if (existing) {
              setReturnDirectItems(prev => prev.map(i => i.barcode === barcode
                ? { ...i, returnedQty: i.returnedQty + returnDirectProduct.returnedQty } : i));
            } else {
              setReturnDirectItems(prev => [...prev, {
                productId: returnDirectProduct.productId,
                productName: returnDirectProduct.productName,
                barcode: returnDirectProduct.barcode,
                unitPrice: returnDirectProduct.sellingPrice || 0,
                returnedQty: returnDirectProduct.returnedQty,
                restockable: returnDirectProduct.restockable,
              }]);
            }
            setReturnDirectProduct(null); setReturnDirectSku(''); setReturnDirectError('');
          };

          const submitDirectReturn = async () => {
            if (!returnDirectItems.length) { setReturnSubmitError('Add at least one item.'); return; }
            setReturnSubmitLoading(true); setReturnSubmitError('');
            try {
              await axios.post(`${API}/returns`, {
                sourceType: 'DIRECT',
                sourceBillId: null,
                customerName: returnDirectCustomer.name || null,
                customerMobile: returnDirectCustomer.mobile || null,
                returnReason: returnFormMeta.returnReason || null,
                remarks: returnFormMeta.remarks || null,
                refundMode: returnFormMeta.refundMode || null,
                items: returnDirectItems.map(i => ({
                  barcode: i.barcode, returnedQty: i.returnedQty, restockable: i.restockable
                })),
              });
              setShowCreateReturn(false); setReturnPreview(null); setReturnPreviewRef({ sourceType:'POS', ref:'' });
              setReturnDirectSku(''); setReturnDirectProduct(null); setReturnDirectItems([]);
              setReturnDirectCustomer({ name: '', mobile: '' });
              loadSalesReturns(); showToast('Return created successfully');
            } catch (err) {
              setReturnSubmitError(err.response?.data?.error || 'Failed to create return.');
            } finally { setReturnSubmitLoading(false); }
          };

          return (
            <div className="page-content">
              {/* Toolbar */}
              <div className="cust-toolbar" style={{marginBottom:12}}>
                <input className="cust-search" placeholder="🔍 Search return #, bill #, customer…"
                  value={returnSearch} onChange={e => { setReturnSearch(e.target.value); setReturnPage(1); }} />
                <div className="order-src-filters">
                  {['ALL','PENDING','APPROVED','REJECTED','COMPLETED','CANCELLED'].map(s => (
                    <button key={s} className={`src-filter-btn ${returnStatusFilter===s?'src-active':''}`}
                      onClick={() => { setReturnStatusFilter(s); setReturnPage(1); }}>
                      {s === 'ALL' ? 'All' : s.charAt(0) + s.slice(1).toLowerCase()}
                      <span className="src-count">{s==='ALL' ? salesReturns.length : salesReturns.filter(r=>r.status===s).length}</span>
                    </button>
                  ))}
                </div>
                <button className="btn-primary" style={{marginLeft:'auto'}} onClick={() => {
                  setShowCreateReturn(true); setReturnPreview(null);
                  setReturnPreviewRef({ sourceType:'POS', ref:'' }); setReturnPreviewError('');
                  setReturnMode('bill');
                  setReturnDirectSku(''); setReturnDirectProduct(null); setReturnDirectError('');
                  setReturnDirectItems([]); setReturnDirectCustomer({ name: '', mobile: '' });
                  setReturnFormMeta({ returnReason: '', remarks: '', refundMode: 'CASH' });
                  setReturnSubmitError('');
                }}>+ New Return</button>
              </div>

              {salesReturnsError && (
                <div style={{padding:'10px 14px',background:'#fef2f2',border:'1px solid #fecaca',borderRadius:8,fontSize:13,color:'#dc2626',marginBottom:12,display:'flex',alignItems:'center',gap:12}}>
                  {salesReturnsError}
                  <button className="btn-secondary" style={{fontSize:12,padding:'4px 12px'}} onClick={loadSalesReturns}>Retry</button>
                </div>
              )}

              {/* Returns table */}
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead><tr><th>Return #</th><th>Source</th><th>Bill / Order #</th><th>Customer</th><th>Date</th><th>Amount</th><th>Refund Mode</th><th>Refund</th><th>Status</th><th></th></tr></thead>
                  <tbody>
                    {retSlice.length === 0 && (
                      <tr><td colSpan={10} style={{textAlign:'center',padding:'32px',color:'#9ca3af'}}>No returns found.</td></tr>
                    )}
                    {retSlice.map(r => (
                      <React.Fragment key={r.id}>
                        <tr className={`order-row ${expandedReturn===r.id?'order-row-open':''}`}
                          onClick={() => setExpandedReturn(expandedReturn===r.id ? null : r.id)}
                          style={{cursor:'pointer'}}>
                          <td className="td-ordnum">{r.returnNo}</td>
                          <td><span className={`src-badge src-${r.sourceType}`}>{r.sourceType}</span></td>
                          <td>{r.sourceBillNo}</td>
                          <td className="td-name">{r.customerName || '—'}</td>
                          <td className="td-date">{r.returnDate || (r.createdAt?.slice(0,10) ?? '—')}</td>
                          <td className="td-amt">₹{Number(r.totalReturnAmount||0).toFixed(2)}</td>
                          <td>{r.refundMode || '—'}</td>
                          <td><span style={{fontSize:12,fontWeight:600,color:r.refundStatus==='REFUNDED'?'#15803d':'#b45309'}}>{r.refundStatus}</span></td>
                          <td><span style={{fontSize:12,fontWeight:700,color:STATUS_COLORS[r.status]||'#374151'}}>{r.status}</span></td>
                          <td className="td-expand">{expandedReturn===r.id?'▲':'▼'}</td>
                        </tr>
                        {expandedReturn===r.id && (
                          <tr className="order-items-row">
                            <td colSpan={10}>
                              <div className="order-items-wrap">
                                {r.returnReason && <div style={{marginBottom:8,fontSize:13}}><strong>Reason:</strong> {r.returnReason}{r.remarks ? ` — ${r.remarks}` : ''}</div>}
                                <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginBottom:12}}>
                                  <thead><tr style={{background:'#f9fafb'}}>
                                    <th style={{padding:'6px 8px',textAlign:'left'}}>Product</th>
                                    <th style={{padding:'6px 8px',textAlign:'left'}}>Barcode</th>
                                    <th style={{padding:'6px 8px',textAlign:'right'}}>Qty</th>
                                    <th style={{padding:'6px 8px',textAlign:'right'}}>Unit Price</th>
                                    <th style={{padding:'6px 8px',textAlign:'right'}}>Line Total</th>
                                    <th style={{padding:'6px 8px',textAlign:'center'}}>Restockable</th>
                                  </tr></thead>
                                  <tbody>
                                    {(r.items||[]).map((item,idx) => (
                                      <tr key={idx} style={{borderTop:'1px solid #f3f4f6'}}>
                                        <td style={{padding:'6px 8px'}}>{item.productName}</td>
                                        <td style={{padding:'6px 8px',fontFamily:'monospace',fontSize:12}}>{item.barcode}</td>
                                        <td style={{padding:'6px 8px',textAlign:'right'}}>{item.returnedQty}</td>
                                        <td style={{padding:'6px 8px',textAlign:'right'}}>₹{Number(item.unitPrice||0).toFixed(2)}</td>
                                        <td style={{padding:'6px 8px',textAlign:'right'}}>₹{Number(item.lineTotal||0).toFixed(2)}</td>
                                        <td style={{padding:'6px 8px',textAlign:'center'}}>{item.restockable ? '✓' : '✗'}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                                {/* Status action buttons */}
                                <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                                  {r.status === 'PENDING' && <>
                                    <button className="btn-primary" style={{fontSize:13,padding:'6px 14px'}} disabled={returnStatusBusy === r.id}
                                      onClick={e => { e.stopPropagation(); changeStatus(r, 'APPROVED'); }}>Approve</button>
                                    <button className="btn-secondary" style={{fontSize:13,padding:'6px 14px',color:'#dc2626',borderColor:'#fca5a5'}} disabled={returnStatusBusy === r.id}
                                      onClick={e => { e.stopPropagation(); changeStatus(r, 'REJECTED'); }}>Reject</button>
                                    <button className="btn-secondary" style={{fontSize:13,padding:'6px 14px'}} disabled={returnStatusBusy === r.id}
                                      onClick={e => { e.stopPropagation(); changeStatus(r, 'CANCELLED'); }}>Cancel</button>
                                  </>}
                                  {r.status === 'APPROVED' && <>
                                    <button className="btn-primary" style={{fontSize:13,padding:'6px 14px'}} disabled={returnStatusBusy === r.id}
                                      onClick={e => { e.stopPropagation(); changeStatus(r, 'COMPLETED'); }}>Mark Completed</button>
                                    <button className="btn-secondary" style={{fontSize:13,padding:'6px 14px'}} disabled={returnStatusBusy === r.id}
                                      onClick={e => { e.stopPropagation(); changeStatus(r, 'CANCELLED'); }}>Cancel</button>
                                  </>}
                                  {returnStatusBusy === r.id && <span style={{fontSize:13,color:'#6b7280',alignSelf:'center'}}>Updating…</span>}
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {totalRetPages > 1 && (
                <div className="pagination">
                  {Array.from({length:totalRetPages},(_,i)=>i+1).map(p => (
                    <button key={p} className={`page-btn ${safeRetPage===p?'page-active':''}`}
                      onClick={() => setReturnPage(p)}>{p}</button>
                  ))}
                </div>
              )}

              {/* Create Return Modal */}
              {showCreateReturn && (
                <div className="modal-overlay" onClick={() => setShowCreateReturn(false)}>
                  <div className="modal-box" style={{width:680,maxWidth:'95vw',maxHeight:'90vh',overflowY:'auto'}}
                    onClick={e => e.stopPropagation()}>
                    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16}}>
                      <h3 style={{margin:0}}>New Sales Return</h3>
                      <button type="button" style={{background:'none',border:'none',fontSize:22,cursor:'pointer',color:'#666',lineHeight:1}} onClick={() => setShowCreateReturn(false)}>×</button>
                    </div>

                    {/* Mode tabs */}
                    <div style={{display:'flex',borderRadius:8,overflow:'hidden',border:'1.5px solid #e5e7eb',marginBottom:18}}>
                      <button type="button" style={{flex:1,padding:'9px',fontSize:13,fontWeight:600,background:returnMode==='bill'?'#1E3A5F':'#fff',color:returnMode==='bill'?'#fff':'#374151',border:'none',cursor:'pointer'}}
                        onClick={() => { setReturnMode('bill'); setReturnPreview(null); setReturnPreviewRef({sourceType:'POS',ref:''}); setReturnPreviewError(''); setReturnSubmitError(''); }}>
                        By Bill / Order #
                      </button>
                      <button type="button" style={{flex:1,padding:'9px',fontSize:13,fontWeight:600,background:returnMode==='direct'?'#1E3A5F':'#fff',color:returnMode==='direct'?'#fff':'#374151',border:'none',cursor:'pointer',borderLeft:'1px solid #e5e7eb'}}
                        onClick={() => { setReturnMode('direct'); setReturnSubmitError(''); }}>
                        By SKU / Direct
                      </button>
                    </div>

                    {/* ── Bill / Order mode ── */}
                    {returnMode === 'bill' && (
                      <>
                        {!returnPreview && (
                          <div>
                            <div style={{display:'flex',gap:10,marginBottom:8}}>
                              <select value={returnPreviewRef.sourceType}
                                onChange={e => setReturnPreviewRef(r => ({...r, sourceType: e.target.value}))}
                                style={{padding:'9px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14,background:'#fff'}}>
                                <option value="POS">POS / Offline Bill</option>
                                <option value="ONLINE">Online Order</option>
                              </select>
                              <input style={{flex:1,padding:'9px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14}}
                                placeholder={returnPreviewRef.sourceType==='POS' ? 'Bill number, e.g. GOS-20241013-0001' : 'Order number, e.g. WEB-20241013-0001'}
                                value={returnPreviewRef.ref}
                                onChange={e => setReturnPreviewRef(r => ({...r, ref: e.target.value}))}
                                onKeyDown={e => e.key==='Enter' && lookupPreview()} />
                              <button className="btn-primary" onClick={lookupPreview} disabled={returnPreviewLoading}>
                                {returnPreviewLoading ? '…' : 'Look Up'}
                              </button>
                            </div>
                            {returnPreviewError && <div style={{padding:'10px',background:'#fef2f2',borderRadius:8,fontSize:13,color:'#dc2626',marginBottom:8}}>{returnPreviewError}</div>}
                            <div style={{fontSize:13,color:'#6b7280'}}>Enter the original bill or order number to load its items.</div>
                          </div>
                        )}

                        {returnPreview && (
                          <div>
                            <div style={{background:'#f0fdf4',border:'1px solid #bbf7d0',borderRadius:8,padding:'10px 14px',marginBottom:14,fontSize:13}}>
                              <strong>{returnPreview.sourceBillNo}</strong> · {returnPreview.customerName || 'Walk-in'}
                              {returnPreview.customerMobile ? ` · ${returnPreview.customerMobile}` : ''}
                              <button style={{marginLeft:12,fontSize:12,color:'#6b7280',background:'none',border:'none',cursor:'pointer',textDecoration:'underline'}}
                                onClick={() => { setReturnPreview(null); setReturnPreviewRef(r => ({...r, ref:''})); }}>Change</button>
                            </div>

                            <div style={{overflowX:'auto',marginBottom:14}}>
                              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                                <thead><tr style={{background:'#f9fafb',borderBottom:'2px solid #e5e7eb'}}>
                                  <th style={{padding:'8px',textAlign:'left'}}>Product</th>
                                  <th style={{padding:'8px',textAlign:'right'}}>Returnable</th>
                                  <th style={{padding:'8px',textAlign:'right',width:90}}>Return Qty</th>
                                  <th style={{padding:'8px',textAlign:'center',width:80}}>Restock?</th>
                                  <th style={{padding:'8px',textAlign:'right'}}>Subtotal</th>
                                </tr></thead>
                                <tbody>
                                  {returnFormItems.map((item, idx) => (
                                    <tr key={idx} style={{borderBottom:'1px solid #f3f4f6'}}>
                                      <td style={{padding:'8px'}}>
                                        <div style={{fontWeight:600}}>{item.productName}</div>
                                        <div style={{fontSize:11,color:'#9ca3af',fontFamily:'monospace'}}>{item.barcode}</div>
                                      </td>
                                      <td style={{padding:'8px',textAlign:'right',color:'#6b7280'}}>{item.returnableQty}</td>
                                      <td style={{padding:'8px',textAlign:'right'}}>
                                        <input type="number" min="0" step="1" max={item.returnableQty}
                                          style={{width:70,padding:'5px',border:'1.5px solid #e5e7eb',borderRadius:6,textAlign:'right',fontSize:13}}
                                          value={item.returnedQty}
                                          onChange={e => {
                                            // Whole units only — the backend field is an integer and would silently truncate 2.5
                                            const v = Math.min(item.returnableQty, Math.max(0, Math.floor(Number(e.target.value)||0)));
                                            setReturnFormItems(prev => prev.map((x,i) => i===idx ? {...x, returnedQty: v} : x));
                                          }} />
                                      </td>
                                      <td style={{padding:'8px',textAlign:'center'}}>
                                        <input type="checkbox" checked={item.restockable}
                                          onChange={e => setReturnFormItems(prev => prev.map((x,i) => i===idx ? {...x, restockable: e.target.checked} : x))} />
                                      </td>
                                      <td style={{padding:'8px',textAlign:'right'}}>
                                        ₹{(Number(item.unitPrice||0) * item.returnedQty).toFixed(2)}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                                <tfoot>
                                  <tr style={{borderTop:'2px solid #e5e7eb',fontWeight:700}}>
                                    <td colSpan={4} style={{padding:'8px',textAlign:'right'}}>Total Return Amount</td>
                                    <td style={{padding:'8px',textAlign:'right'}}>
                                      ₹{returnFormItems.reduce((s,i) => s + Number(i.unitPrice||0)*i.returnedQty, 0).toFixed(2)}
                                    </td>
                                  </tr>
                                </tfoot>
                              </table>
                            </div>

                            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:12}}>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Return Reason</label>
                                <select value={returnFormMeta.returnReason}
                                  onChange={e => setReturnFormMeta(m => ({...m, returnReason: e.target.value}))}
                                  style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff'}}>
                                  <option value="">— Select reason —</option>
                                  <option value="DEFECTIVE">Defective / Damaged</option>
                                  <option value="SIZE_ISSUE">Wrong Size</option>
                                  <option value="WRONG_ITEM">Wrong Item Delivered</option>
                                  <option value="CHANGE_OF_MIND">Change of Mind</option>
                                  <option value="OTHER">Other</option>
                                </select>
                              </div>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Refund Mode</label>
                                <select value={returnFormMeta.refundMode}
                                  onChange={e => setReturnFormMeta(m => ({...m, refundMode: e.target.value}))}
                                  style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff'}}>
                                  <option value="CASH">Cash</option>
                                  <option value="UPI">UPI</option>
                                  <option value="BANK_TRANSFER">Bank Transfer</option>
                                  <option value="STORE_CREDIT">Store Credit</option>
                                  <option value="ONLINE">Online (Razorpay)</option>
                                </select>
                              </div>
                            </div>
                            <div style={{marginBottom:14}}>
                              <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Remarks (optional)</label>
                              <textarea rows={2} style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,resize:'vertical',boxSizing:'border-box'}}
                                placeholder="Additional notes about this return…"
                                value={returnFormMeta.remarks}
                                onChange={e => setReturnFormMeta(m => ({...m, remarks: e.target.value}))} />
                            </div>

                            {returnSubmitError && <div style={{padding:'10px',background:'#fef2f2',borderRadius:8,fontSize:13,color:'#dc2626',marginBottom:10}}>{returnSubmitError}</div>}
                            <div style={{display:'flex',gap:10,justifyContent:'flex-end'}}>
                              <button className="btn-secondary" onClick={() => setShowCreateReturn(false)}>Cancel</button>
                              <button className="btn-primary" onClick={submitReturn} disabled={returnSubmitLoading}>
                                {returnSubmitLoading ? 'Saving…' : 'Create Return'}
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    {/* ── Direct / SKU mode ── */}
                    {returnMode === 'direct' && (
                      <div>
                        {/* SKU / barcode lookup */}
                        <div style={{display:'flex',gap:8,marginBottom:8}}>
                          <input style={{flex:1,padding:'9px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14}}
                            placeholder="Enter product SKU or scan barcode…"
                            value={returnDirectSku}
                            onChange={e => { setReturnDirectSku(e.target.value); setReturnDirectError(''); setReturnDirectProduct(null); }}
                            onKeyDown={e => e.key==='Enter' && lookupDirectProduct()} />
                          <button className="btn-primary" onClick={lookupDirectProduct} disabled={returnDirectLoading}>
                            {returnDirectLoading ? '…' : 'Look Up'}
                          </button>
                        </div>
                        {returnDirectError && <div style={{padding:'10px',background:'#fef2f2',borderRadius:8,fontSize:13,color:'#dc2626',marginBottom:8}}>{returnDirectError}</div>}

                        {/* Product card */}
                        {returnDirectProduct && (
                          <div style={{background:'#f0fdf4',border:'1px solid #bbf7d0',borderRadius:8,padding:'12px 14px',marginBottom:14}}>
                            <div style={{fontWeight:700,fontSize:15,marginBottom:4}}>{returnDirectProduct.productName}</div>
                            <div style={{fontSize:12,color:'#6b7280',marginBottom:10}}>
                              SKU: {returnDirectProduct.sku} · Barcode: {returnDirectProduct.barcode}
                              {returnDirectProduct.color ? ` · Colour: ${returnDirectProduct.color}` : ''}
                              {returnDirectProduct.size ? ` · Size: ${returnDirectProduct.size}` : ''}
                              {' '}· Current stock: <strong>{returnDirectProduct.stockQty}</strong> · ₹{Number(returnDirectProduct.sellingPrice||0).toFixed(2)}
                            </div>
                            <div style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
                              <label style={{fontSize:13,fontWeight:600,display:'flex',alignItems:'center',gap:6}}>
                                Qty to Return:
                                <input type="number" min="1" step="1"
                                  style={{width:70,padding:'5px',border:'1.5px solid #e5e7eb',borderRadius:6,textAlign:'right',fontSize:13}}
                                  value={returnDirectProduct.returnedQty}
                                  onChange={e => setReturnDirectProduct(p => ({...p, returnedQty: Math.max(1, Math.floor(Number(e.target.value)||1))}))} />
                              </label>
                              <label style={{fontSize:13,display:'flex',alignItems:'center',gap:5,cursor:'pointer'}}>
                                <input type="checkbox" checked={returnDirectProduct.restockable}
                                  onChange={e => setReturnDirectProduct(p => ({...p, restockable: e.target.checked}))} />
                                Restock to inventory
                              </label>
                              <button className="btn-primary" style={{fontSize:13,padding:'6px 14px'}} onClick={addDirectItem}>+ Add to Return</button>
                            </div>
                          </div>
                        )}

                        {/* Items added so far */}
                        {returnDirectItems.length > 0 && (
                          <div style={{marginBottom:14}}>
                            <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                              <thead><tr style={{background:'#f9fafb',borderBottom:'2px solid #e5e7eb'}}>
                                <th style={{padding:'8px',textAlign:'left'}}>Product</th>
                                <th style={{padding:'8px',textAlign:'right'}}>Qty</th>
                                <th style={{padding:'8px',textAlign:'right'}}>Unit Price</th>
                                <th style={{padding:'8px',textAlign:'right'}}>Subtotal</th>
                                <th style={{padding:'8px',textAlign:'center'}}>Restock?</th>
                                <th style={{padding:'8px'}}></th>
                              </tr></thead>
                              <tbody>
                                {returnDirectItems.map((item, idx) => (
                                  <tr key={idx} style={{borderBottom:'1px solid #f3f4f6'}}>
                                    <td style={{padding:'8px'}}>
                                      <div style={{fontWeight:600}}>{item.productName}</div>
                                      <div style={{fontSize:11,color:'#9ca3af',fontFamily:'monospace'}}>{item.barcode}</div>
                                    </td>
                                    <td style={{padding:'8px',textAlign:'right'}}>{item.returnedQty}</td>
                                    <td style={{padding:'8px',textAlign:'right'}}>₹{Number(item.unitPrice||0).toFixed(2)}</td>
                                    <td style={{padding:'8px',textAlign:'right'}}>₹{(Number(item.unitPrice||0)*item.returnedQty).toFixed(2)}</td>
                                    <td style={{padding:'8px',textAlign:'center'}}>{item.restockable ? '✓' : '✗'}</td>
                                    <td style={{padding:'8px',textAlign:'center'}}>
                                      <button type="button" style={{background:'none',border:'none',color:'#dc2626',cursor:'pointer',fontSize:18,lineHeight:1}} onClick={() => setReturnDirectItems(prev => prev.filter((_,i) => i!==idx))}>×</button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                              <tfoot>
                                <tr style={{borderTop:'2px solid #e5e7eb',fontWeight:700}}>
                                  <td colSpan={3} style={{padding:'8px',textAlign:'right'}}>Total</td>
                                  <td style={{padding:'8px',textAlign:'right'}}>₹{returnDirectItems.reduce((s,i) => s + Number(i.unitPrice||0)*i.returnedQty, 0).toFixed(2)}</td>
                                  <td colSpan={2}></td>
                                </tr>
                              </tfoot>
                            </table>
                          </div>
                        )}

                        {returnDirectItems.length > 0 && (
                          <div>
                            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:12}}>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Customer Name (optional)</label>
                                <input style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,boxSizing:'border-box'}}
                                  placeholder="Walk-in customer"
                                  value={returnDirectCustomer.name}
                                  onChange={e => setReturnDirectCustomer(c => ({...c, name: e.target.value}))} />
                              </div>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Mobile (optional)</label>
                                <input style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,boxSizing:'border-box'}}
                                  placeholder="e.g. 9876543210"
                                  value={returnDirectCustomer.mobile}
                                  onChange={e => setReturnDirectCustomer(c => ({...c, mobile: e.target.value}))} />
                              </div>
                            </div>
                            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:12}}>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Return Reason</label>
                                <select value={returnFormMeta.returnReason}
                                  onChange={e => setReturnFormMeta(m => ({...m, returnReason: e.target.value}))}
                                  style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff'}}>
                                  <option value="">— Select reason —</option>
                                  <option value="DEFECTIVE">Defective / Damaged</option>
                                  <option value="SIZE_ISSUE">Wrong Size</option>
                                  <option value="WRONG_ITEM">Wrong Item Delivered</option>
                                  <option value="CHANGE_OF_MIND">Change of Mind</option>
                                  <option value="OTHER">Other</option>
                                </select>
                              </div>
                              <div>
                                <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Refund Mode</label>
                                <select value={returnFormMeta.refundMode}
                                  onChange={e => setReturnFormMeta(m => ({...m, refundMode: e.target.value}))}
                                  style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff'}}>
                                  <option value="CASH">Cash</option>
                                  <option value="UPI">UPI</option>
                                  <option value="BANK_TRANSFER">Bank Transfer</option>
                                  <option value="STORE_CREDIT">Store Credit</option>
                                  <option value="ONLINE">Online (Razorpay)</option>
                                </select>
                              </div>
                            </div>
                            <div style={{marginBottom:14}}>
                              <label style={{display:'block',fontSize:12,fontWeight:600,color:'#374151',marginBottom:4}}>Remarks (optional)</label>
                              <textarea rows={2} style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,resize:'vertical',boxSizing:'border-box'}}
                                placeholder="Additional notes about this return…"
                                value={returnFormMeta.remarks}
                                onChange={e => setReturnFormMeta(m => ({...m, remarks: e.target.value}))} />
                            </div>
                            {returnSubmitError && <div style={{padding:'10px',background:'#fef2f2',borderRadius:8,fontSize:13,color:'#dc2626',marginBottom:10}}>{returnSubmitError}</div>}
                            <div style={{display:'flex',gap:10,justifyContent:'flex-end'}}>
                              <button className="btn-secondary" onClick={() => setShowCreateReturn(false)}>Cancel</button>
                              <button className="btn-primary" onClick={submitDirectReturn} disabled={returnSubmitLoading}>
                                {returnSubmitLoading ? 'Saving…' : 'Create Return'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── Damage Stock page ── */}
        {activePage === 'damage' && (() => {
          const DAMAGE_REASONS = [
            { value:'DAMAGED_IN_TRANSIT', label:'Damaged in Transit' },
            { value:'EXPIRED',            label:'Expired' },
            { value:'MANUFACTURING_DEFECT', label:'Manufacturing Defect' },
            { value:'WATER_DAMAGE',       label:'Water Damage' },
            { value:'BREAKAGE',           label:'Breakage' },
            { value:'OTHER',              label:'Other' },
          ];
          const ITEMS_PER_PAGE = 15;
          const dq = damageSearch.toLowerCase();
          const filtered = damages.filter(d =>
            !dq ||
            (d.damageNo || '').toLowerCase().includes(dq) ||
            (d.productName || '').toLowerCase().includes(dq) ||
            (d.sku || '').toLowerCase().includes(dq) ||
            (d.reason || '').toLowerCase().includes(dq)
          );
          const totalDamagePages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
          const pageDamages = filtered.slice((damagePage - 1) * ITEMS_PER_PAGE, damagePage * ITEMS_PER_PAGE);

          const lookupDamageProduct = async () => {
            if (!damageSku.trim()) return;
            setDamageSkuError(''); setDamageSkuLoading(true); setDamageProduct(null);
            try {
              const res = await axios.get(`${API}/damage/product-lookup?sku=${encodeURIComponent(damageSku.trim())}`);
              setDamageProduct(res.data);
            } catch (e) {
              setDamageSkuError(e.response?.data?.error || e.response?.data || 'Product not found');
            } finally { setDamageSkuLoading(false); }
          };

          const submitDamage = async () => {
            if (!damageProduct) { setDamageSubmitError('Look up a product first'); return; }
            const qty = parseInt(damageForm.qty, 10);
            if (!qty || qty <= 0) { setDamageSubmitError('Enter a valid damage quantity'); return; }
            if (qty > damageProduct.stockQty) { setDamageSubmitError(`Quantity ${qty} exceeds current stock of ${damageProduct.stockQty}`); return; }
            setDamageSubmitError(''); setDamageSubmitLoading(true);
            try {
              await axios.post(`${API}/damage`, {
                sku: damageProduct.sku || damageSku.trim(),
                damageQty: qty,
                reason: damageForm.reason,
                notes: damageForm.notes || null,
              });
              await loadDamages();
              setShowDamageForm(false);
              setDamageSku(''); setDamageProduct(null);
              setDamageForm({ qty: '', reason: 'OTHER', notes: '' });
              showToast('Damage entry recorded');
            } catch (e) {
              setDamageSubmitError(e.response?.data?.error || e.response?.data || 'Failed to record damage');
            } finally { setDamageSubmitLoading(false); }
          };

          return (
            <div className="page-content">
              {/* Header row */}
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:20,flexWrap:'wrap',gap:12}}>
                <div>
                  <div style={{fontSize:13,color:'#6b7280'}}>Record products removed from sellable inventory due to damage, expiry, or defects.</div>
                </div>
                <button className="btn-primary" onClick={() => { setShowDamageForm(v=>!v); setDamageSkuError(''); setDamageSubmitError(''); }}>
                  {showDamageForm ? '✕ Cancel' : '+ Record Damage'}
                </button>
              </div>

              {/* Entry form */}
              {showDamageForm && (
                <div style={{background:'#f9fafb',border:'1.5px solid #e5e7eb',borderRadius:12,padding:'20px 24px',marginBottom:24}}>
                  <h3 style={{margin:'0 0 16px',fontSize:16,color:'#1f2937'}}>New Damage Entry</h3>

                  {/* SKU lookup */}
                  <div style={{display:'flex',gap:10,alignItems:'flex-end',marginBottom:16}}>
                    <div style={{flex:1}}>
                      <label className="modal-label">SKU or Barcode</label>
                      <input placeholder="Enter SKU or scan barcode"
                        value={damageSku}
                        onChange={e => { setDamageSku(e.target.value); setDamageProduct(null); setDamageSkuError(''); }}
                        onKeyDown={e => e.key === 'Enter' && lookupDamageProduct()}
                        style={{marginTop:4}} />
                    </div>
                    <button className="btn-secondary" onClick={lookupDamageProduct} disabled={damageSkuLoading || !damageSku.trim()}
                      style={{whiteSpace:'nowrap'}}>
                      {damageSkuLoading ? 'Looking up…' : 'Look Up'}
                    </button>
                  </div>
                  {damageSkuError && <div style={{fontSize:13,color:'#dc2626',marginBottom:12}}>{damageSkuError}</div>}

                  {/* Product card */}
                  {damageProduct && (
                    <div style={{display:'flex',alignItems:'center',gap:14,background:'#fff',border:'1.5px solid #d1fae5',borderRadius:10,padding:'12px 16px',marginBottom:16}}>
                      {damageProduct.imageUrl && (
                        <img src={`${BACKEND}${damageProduct.imageUrl}`} alt=""
                          style={{width:56,height:56,objectFit:'cover',borderRadius:8,flexShrink:0,background:'#f3f4f6'}} />
                      )}
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontWeight:700,fontSize:15,color:'#111827',marginBottom:2}}>{damageProduct.productName}</div>
                        <div style={{fontSize:12,color:'#6b7280',fontFamily:'monospace'}}>SKU: {damageProduct.sku} &nbsp;|&nbsp; Barcode: {damageProduct.barcode}</div>
                        {damageProduct.color && <div style={{fontSize:12,color:'#6b7280'}}>Colour: {damageProduct.color}</div>}
                        <div style={{fontSize:13,fontWeight:600,color:'#1d4ed8',marginTop:4}}>Stock: {damageProduct.stockQty}</div>
                      </div>
                    </div>
                  )}

                  {/* Form fields */}
                  {damageProduct && (
                    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:14}}>
                      <div>
                        <label className="modal-label">Damage Quantity <span style={{color:'#dc2626'}}>*</span></label>
                        <input type="number" min="1" max={damageProduct.stockQty} placeholder="e.g. 2"
                          value={damageForm.qty}
                          onChange={e => setDamageForm(f => ({...f, qty: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                      <div>
                        <label className="modal-label">Reason</label>
                        <select value={damageForm.reason}
                          onChange={e => setDamageForm(f => ({...f, reason: e.target.value}))}
                          style={{marginTop:4,width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none'}}>
                          {DAMAGE_REASONS.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                        </select>
                      </div>
                      <div style={{gridColumn:'1 / -1'}}>
                        <label className="modal-label">Notes <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                        <input placeholder="e.g. Fell off shelf during restocking"
                          value={damageForm.notes}
                          onChange={e => setDamageForm(f => ({...f, notes: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                    </div>
                  )}

                  {damageSubmitError && <div style={{fontSize:13,color:'#dc2626',marginTop:12}}>{damageSubmitError}</div>}

                  {damageProduct && (
                    <div style={{marginTop:16,display:'flex',gap:10,justifyContent:'flex-end'}}>
                      <button className="btn-secondary" onClick={() => { setShowDamageForm(false); setDamageSku(''); setDamageProduct(null); setDamageForm({ qty:'', reason:'OTHER', notes:'' }); }}>
                        Cancel
                      </button>
                      <button className="btn-primary" onClick={submitDamage} disabled={damageSubmitLoading}>
                        {damageSubmitLoading ? 'Recording…' : '✓ Confirm Damage'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Search */}
              <div style={{marginBottom:16}}>
                <input placeholder="Search by damage no, product, SKU or reason…"
                  value={damageSearch}
                  onChange={e => { setDamageSearch(e.target.value); setDamagePage(1); }}
                  style={{width:'100%',padding:'9px 14px',border:'1.5px solid #e5e7eb',borderRadius:9,fontSize:13,outline:'none',boxSizing:'border-box'}} />
              </div>

              {/* Error */}
              {damageError && (
                <div style={{padding:'12px 16px',background:'#fef2f2',borderRadius:8,color:'#dc2626',fontSize:13,marginBottom:16,display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                  {damageError}
                  <button className="btn-secondary" style={{fontSize:12,padding:'4px 12px'}} onClick={loadDamages}>Retry</button>
                </div>
              )}

              {/* History table */}
              <div className="table-scroll-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Damage No</th>
                      <th>Product</th>
                      <th>SKU</th>
                      <th style={{textAlign:'right'}}>Qty</th>
                      <th style={{textAlign:'right'}}>Before</th>
                      <th style={{textAlign:'right'}}>After</th>
                      <th>Reason</th>
                      <th>Notes</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pageDamages.length === 0 ? (
                      <tr><td colSpan={9} style={{textAlign:'center',padding:'32px',color:'#9ca3af'}}>
                        {damages.length === 0 ? 'No damage entries yet. Use "Record Damage" to log damaged stock.' : 'No entries match your search.'}
                      </td></tr>
                    ) : pageDamages.map(d => (
                      <tr key={d.id}>
                        <td style={{fontFamily:'monospace',fontWeight:600,color:'#1d4ed8'}}>{d.damageNo}</td>
                        <td style={{fontWeight:600}}>{d.productName}</td>
                        <td style={{fontFamily:'monospace',fontSize:12,color:'#6b7280'}}>{d.sku}</td>
                        <td style={{textAlign:'right',fontWeight:700,color:'#dc2626'}}>{d.damageQty}</td>
                        <td style={{textAlign:'right',color:'#6b7280'}}>{d.stockBefore ?? '—'}</td>
                        <td style={{textAlign:'right',color:'#374151'}}>{d.stockAfter ?? '—'}</td>
                        <td>
                          <span style={{display:'inline-block',padding:'2px 8px',borderRadius:12,fontSize:11,fontWeight:600,
                            background: d.reason === 'EXPIRED' ? '#fef9c3' : d.reason === 'BREAKAGE' ? '#fee2e2' : '#f3f4f6',
                            color: d.reason === 'EXPIRED' ? '#92400e' : d.reason === 'BREAKAGE' ? '#991b1b' : '#374151'}}>
                            {(DAMAGE_REASONS.find(r => r.value === d.reason)?.label) || d.reason || '—'}
                          </span>
                        </td>
                        <td style={{color:'#6b7280',fontSize:12,maxWidth:180,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{d.notes || '—'}</td>
                        <td style={{fontSize:12,color:'#9ca3af',whiteSpace:'nowrap'}}>
                          {d.createdAt ? new Date(d.createdAt).toLocaleDateString('en-IN', {day:'2-digit',month:'short',year:'numeric'}) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {totalDamagePages > 1 && (
                <div style={{display:'flex',justifyContent:'center',gap:6,marginTop:16}}>
                  <button className="btn-secondary" disabled={damagePage === 1} onClick={() => setDamagePage(p => p - 1)}>‹ Prev</button>
                  <span style={{padding:'6px 12px',fontSize:13,color:'#374151'}}>Page {damagePage} of {totalDamagePages}</span>
                  <button className="btn-secondary" disabled={damagePage === totalDamagePages} onClick={() => setDamagePage(p => p + 1)}>Next ›</button>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── Expenses page ── */}
        {activePage === 'expenses' && (() => {
          const EXPENSE_CAT_LABELS = {
            DAILY_EXPENSE:'Daily Expense', RENT:'Rent', ELECTRICITY:'Electricity',
            WATER_BILL:'Water Bill', SALARY:'Salary', TRANSPORT:'Transport', OTHER_EXPENSE:'Other Expense',
          };
          const EXPENSE_CAT_COLORS = {
            DAILY_EXPENSE:'#7C3AED', RENT:'#2563EB', ELECTRICITY:'#D97706',
            WATER_BILL:'#0891B2', SALARY:'#059669', TRANSPORT:'#F97316', OTHER_EXPENSE:'#6B7280',
          };
          const ITEMS_PER_PAGE = 15;

          const lq = expenseSearch.toLowerCase();
          const filtered = expenses.filter(ex => {
            if (expenseCategoryFilter && ex.category !== expenseCategoryFilter) return false;
            if (expensePaymentFilter && ex.paymentMethod !== expensePaymentFilter) return false;
            if (expenseDateFilter && ex.expenseDate !== expenseDateFilter) return false;
            if (lq && !(
              (ex.description || '').toLowerCase().includes(lq) ||
              (EXPENSE_CAT_LABELS[ex.category] || '').toLowerCase().includes(lq) ||
              (ex.referenceNumber || '').toLowerCase().includes(lq)
            )) return false;
            return true;
          });

          const totalExpPages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
          const pageExps = filtered.slice((expensePage - 1) * ITEMS_PER_PAGE, expensePage * ITEMS_PER_PAGE);

          return (
            <div className="page-content">
              {/* Header */}
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:20,flexWrap:'wrap',gap:12}}>
                <div style={{fontSize:13,color:'#6b7280'}}>Manage your daily, recurring, and one-time business expenses.</div>
                <button className="btn-primary" onClick={() => {
                  if (showExpenseForm && !expenseEditId) {
                    setShowExpenseForm(false);
                  } else {
                    setExpenseForm(EXPENSE_FORM_EMPTY); setExpenseEditId(null); setExpenseFormError(''); setShowExpenseForm(true);
                  }
                }}>
                  {showExpenseForm && !expenseEditId ? '✕ Cancel' : '+ Add Expense'}
                </button>
              </div>

              {/* Summary cards */}
              {expenseSummary && (
                <div style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:20}}>
                  {[
                    { label:'Today',       value: expenseSummary.totalToday,    color:'#dc2626' },
                    { label:'This Week',   value: expenseSummary.totalWeek,     color:'#d97706' },
                    { label:'This Month',  value: expenseSummary.totalMonth,    color:'#7c3aed' },
                    { label:'This Period', value: expenseSummary.totalForRange, color:'#0891b2' },
                  ].map(c => (
                    <div key={c.label} className="rpt-card" style={{flex:'1 1 130px',minWidth:0,borderTop:`3px solid ${c.color}`}}>
                      <div className="rpt-card-label">{c.label}</div>
                      <div className="rpt-card-value" style={{color:c.color}}>
                        {'₹' + Number(c.value || 0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Add / Edit form */}
              {(showExpenseForm || expenseEditId) && (
                <div style={{background:'#f9fafb',border:'1.5px solid #e5e7eb',borderRadius:12,padding:'20px 24px',marginBottom:24}}>
                  <h3 style={{margin:'0 0 16px',fontSize:16,color:'#1f2937'}}>
                    {expenseEditId ? 'Edit Expense' : 'New Expense'}
                  </h3>
                  <form onSubmit={saveExpense}>
                    <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill, minmax(200px, 1fr))',gap:14}}>
                      <div>
                        <label className="modal-label">Category <span style={{color:'#dc2626'}}>*</span></label>
                        <select value={expenseForm.category}
                          onChange={e => setExpenseForm(f => ({...f, category: e.target.value}))}
                          style={{marginTop:4,width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none'}}>
                          <option value="">Select category…</option>
                          {EXPENSE_CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="modal-label">Amount (₹) <span style={{color:'#dc2626'}}>*</span></label>
                        <input type="number" min="0.01" step="0.01" placeholder="e.g. 1500.00"
                          value={expenseForm.amount}
                          onChange={e => setExpenseForm(f => ({...f, amount: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                      <div>
                        <label className="modal-label">Payment Date <span style={{color:'#dc2626'}}>*</span></label>
                        <input type="date"
                          value={expenseForm.expenseDate}
                          onChange={e => setExpenseForm(f => ({...f, expenseDate: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                      <div>
                        <label className="modal-label">Payment Method</label>
                        <select value={expenseForm.paymentMethod}
                          onChange={e => setExpenseForm(f => ({...f, paymentMethod: e.target.value}))}
                          style={{marginTop:4,width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none'}}>
                          {EXPENSE_PAYMENT_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                        </select>
                      </div>
                      <div style={{gridColumn:'1 / -1'}}>
                        <label className="modal-label">Description <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                        <input placeholder="e.g. Monthly shop rent for October"
                          value={expenseForm.description}
                          onChange={e => setExpenseForm(f => ({...f, description: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                      <div>
                        <label className="modal-label">Reference No. <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                        <input placeholder="e.g. REC-001"
                          value={expenseForm.referenceNumber}
                          onChange={e => setExpenseForm(f => ({...f, referenceNumber: e.target.value}))}
                          style={{marginTop:4}} />
                      </div>
                    </div>
                    {expenseFormError && <div style={{fontSize:13,color:'#dc2626',marginTop:12}}>{expenseFormError}</div>}
                    <div style={{marginTop:16,display:'flex',gap:10,justifyContent:'flex-end'}}>
                      <button type="button" className="btn-secondary" onClick={() => {
                        setShowExpenseForm(false); setExpenseForm(EXPENSE_FORM_EMPTY); setExpenseEditId(null); setExpenseFormError('');
                      }}>
                        Cancel
                      </button>
                      <button type="submit" className="btn-primary" disabled={expenseFormLoading}>
                        {expenseFormLoading ? 'Saving…' : (expenseEditId ? '✓ Update Expense' : '✓ Save Expense')}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {/* Filters */}
              <div style={{display:'flex',gap:10,marginBottom:16,flexWrap:'wrap',alignItems:'center'}}>
                <input placeholder="Search description, category, reference…"
                  value={expenseSearch}
                  onChange={e => { setExpenseSearch(e.target.value); setExpensePage(1); }}
                  style={{flex:'1 1 200px',padding:'8px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,outline:'none'}} />
                <select value={expenseCategoryFilter}
                  onChange={e => { setExpenseCategoryFilter(e.target.value); setExpensePage(1); }}
                  style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none',flexShrink:0}}>
                  <option value="">All Categories</option>
                  {EXPENSE_CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
                <select value={expensePaymentFilter}
                  onChange={e => { setExpensePaymentFilter(e.target.value); setExpensePage(1); }}
                  style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none',flexShrink:0}}>
                  <option value="">All Payment Methods</option>
                  {EXPENSE_PAYMENT_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
                <input type="date" value={expenseDateFilter}
                  onChange={e => { setExpenseDateFilter(e.target.value); setExpensePage(1); }}
                  title="Filter by payment date"
                  style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,outline:'none',flexShrink:0}} />
                {expenseDateFilter && (
                  <button className="btn-secondary" style={{fontSize:12,padding:'6px 12px',flexShrink:0}}
                    onClick={() => { setExpenseDateFilter(''); setExpensePage(1); }}>
                    Clear
                  </button>
                )}
              </div>

              {/* Error */}
              {expenseError && (
                <div style={{padding:'12px 16px',background:'#fef2f2',borderRadius:8,color:'#dc2626',fontSize:13,marginBottom:16,display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                  {expenseError}
                  <button className="btn-secondary" style={{fontSize:12,padding:'4px 12px'}} onClick={loadExpenses}>Retry</button>
                </div>
              )}

              {/* Loading */}
              {expenseLoading && (
                <div style={{textAlign:'center',padding:'32px',color:'#6b7280',fontSize:14}}>Loading expenses…</div>
              )}

              {/* Table */}
              {!expenseLoading && (
                <div className="table-scroll-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Category</th>
                        <th>Description</th>
                        <th>Payment</th>
                        <th>Reference</th>
                        <th style={{textAlign:'right'}}>Amount (₹)</th>
                        <th style={{textAlign:'center'}}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageExps.length === 0 ? (
                        <tr><td colSpan={7} style={{textAlign:'center',padding:'32px',color:'#9ca3af'}}>
                          {expenses.length === 0
                            ? 'No expenses yet. Click "+ Add Expense" to record your first expense.'
                            : 'No expenses match the current filters.'}
                        </td></tr>
                      ) : pageExps.map(ex => (
                        <tr key={ex.id}>
                          <td style={{whiteSpace:'nowrap',color:'#374151'}}>
                            {ex.expenseDate
                              ? new Date(ex.expenseDate + 'T00:00:00').toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})
                              : '—'}
                          </td>
                          <td>
                            <span style={{display:'inline-block',padding:'2px 10px',borderRadius:12,fontSize:11,fontWeight:700,
                              background:(EXPENSE_CAT_COLORS[ex.category]||'#6B7280')+'18',
                              color:EXPENSE_CAT_COLORS[ex.category]||'#6B7280',
                              border:'1px solid '+(EXPENSE_CAT_COLORS[ex.category]||'#6B7280')+'44'}}>
                              {EXPENSE_CAT_LABELS[ex.category] || ex.category}
                            </span>
                          </td>
                          <td style={{color:'#4b5563',maxWidth:200,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                            {ex.description || '—'}
                          </td>
                          <td style={{color:'#6b7280',fontSize:12}}>{ex.paymentMethod || 'CASH'}</td>
                          <td style={{color:'#9ca3af',fontSize:12,fontFamily:'monospace'}}>{ex.referenceNumber || '—'}</td>
                          <td style={{textAlign:'right',fontWeight:700,color:'#dc2626',whiteSpace:'nowrap'}}>
                            {'₹' + Number(ex.amount).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                          </td>
                          <td style={{textAlign:'center',whiteSpace:'nowrap'}}>
                            <button className="btn-secondary" style={{fontSize:11,padding:'3px 10px',marginRight:4}}
                              onClick={() => {
                                setExpenseEditId(ex.id);
                                setExpenseForm({
                                  category: ex.category,
                                  amount: String(ex.amount),
                                  expenseDate: ex.expenseDate,
                                  description: ex.description || '',
                                  paymentMethod: ex.paymentMethod || 'CASH',
                                  referenceNumber: ex.referenceNumber || '',
                                });
                                setShowExpenseForm(true);
                                setExpenseFormError('');
                                window.scrollTo({top:0,behavior:'smooth'});
                              }}>
                              Edit
                            </button>
                            <button style={{fontSize:11,padding:'3px 10px',background:'#fef2f2',color:'#dc2626',border:'1.5px solid #fecaca',borderRadius:6,cursor:'pointer',fontWeight:600}}
                              onClick={() => deleteExpense(ex.id, ex.category)}>
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    {pageExps.length > 0 && (
                      <tfoot>
                        <tr style={{background:'#f9fafb',fontWeight:700}}>
                          <td colSpan={5} style={{textAlign:'right',padding:'10px 16px',color:'#374151',fontSize:13}}>
                            {filtered.length < expenses.length
                              ? `Filtered Total (${filtered.length} entries):`
                              : `Total (${expenses.length} entries):`}
                          </td>
                          <td style={{textAlign:'right',padding:'10px 16px',color:'#dc2626',fontWeight:800}}>
                            {'₹' + filtered.reduce((s,ex) => s + parseFloat(ex.amount||0), 0)
                              .toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
                          </td>
                          <td />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}

              {/* Pagination */}
              {totalExpPages > 1 && (
                <div style={{display:'flex',justifyContent:'center',gap:6,marginTop:16}}>
                  <button className="btn-secondary" disabled={expensePage === 1} onClick={() => setExpensePage(p => p - 1)}>‹ Prev</button>
                  <span style={{padding:'6px 12px',fontSize:13,color:'#374151'}}>Page {expensePage} of {totalExpPages}</span>
                  <button className="btn-secondary" disabled={expensePage === totalExpPages} onClick={() => setExpensePage(p => p + 1)}>Next ›</button>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── Offers & Combos page ── */}
        {activePage === 'offers' && (() => {
          const STATUS_BADGE_STYLES = {
            ACTIVE:    { bg:'#dcfce7', color:'#15803d', label:'Active' },
            INACTIVE:  { bg:'#f3f4f6', color:'#6b7280', label:'Inactive' },
            SCHEDULED: { bg:'#dbeafe', color:'#1d4ed8', label:'Scheduled' },
            EXPIRED:   { bg:'#fee2e2', color:'#dc2626', label:'Expired' },
            DRAFT:     { bg:'#fef9c3', color:'#a16207', label:'Draft' },
          };

          const filteredOffers = offers.filter(o => {
            const s = offerSearch.toLowerCase();
            const matchSearch = !s || o.name.toLowerCase().includes(s);
            const matchStatus = offerStatusFilter === 'ALL' || o.status === offerStatusFilter;
            return matchSearch && matchStatus;
          });

          const openCreateForm = () => {
            setOfferForm(OFFER_FORM_EMPTY);
            setOfferEditId(null);
            setOfferFormError('');
            setOfferPosterPreview(null);
            setOfferProductSearch('');
            setOfferFormOpen(true);
          };

          const openEditForm = (o) => {
            setOfferForm({
              name: o.name || '',
              description: o.description || '',
              offerType: o.offerType || 'CUSTOMER_SELECT',
              requiredQty: o.requiredQty || 1,
              comboPrice: o.comboPrice != null ? String(o.comboPrice) : '',
              startDateTime: o.startDateTime ? o.startDateTime.slice(0,16) : '',
              endDateTime: o.endDateTime ? o.endDateTime.slice(0,16) : '',
              active: o.active !== false,
              showOnHome: o.showOnHome !== false,
              allowRepeat: !!o.allowRepeat,
              posterUrl: o.posterUrl || '',
              eligibleProducts: (o.eligibleProducts || []).map(ep => ({...ep})),
            });
            setOfferEditId(o.id);
            setOfferFormError('');
            setOfferPosterPreview(o.posterUrl ? `${BACKEND}${o.posterUrl}` : null);
            setOfferProductSearch('');
            setOfferFormOpen(true);
          };

          const handleDeleteOffer = async (id) => {
            try {
              await axios.delete(`${API}/offers/${id}`);
              setOffers(prev => prev.filter(o => o.id !== id));
              setOfferDeleteConfirm(null);
            } catch { alert('Failed to delete offer.'); }
          };

          const toggleOfferActive = async (o) => {
            try {
              const res = await axios.patch(`${API}/offers/${o.id}/toggle-active`);
              setOffers(prev => prev.map(x => x.id === o.id ? res.data : x));
            } catch { alert('Failed to update offer.'); }
          };

          const handlePosterUpload = async (file) => {
            setOfferPosterUploading(true);
            try {
              const fd = new FormData(); fd.append('file', file);
              const res = await axios.post(`${API}/upload`, fd);
              const url = res.data.url;
              setOfferForm(f => ({...f, posterUrl: url}));
              setOfferPosterPreview(`${BACKEND}${url}`);
            } catch { alert('Poster upload failed.'); }
            finally { setOfferPosterUploading(false); }
          };

          const isProductSelected = (productId) =>
            offerForm.eligibleProducts.some(ep => ep.productId === productId);

          const toggleProductSelection = (p) => {
            if (isProductSelected(p.id)) {
              setOfferForm(f => ({...f, eligibleProducts: f.eligibleProducts.filter(ep => ep.productId !== p.id)}));
            } else {
              setOfferForm(f => ({...f, eligibleProducts: [...f.eligibleProducts, {
                productId: p.id, productName: p.name, barcode: p.barcode, sku: p.sku,
                imageUrl: p.imageUrl, sellingPrice: p.sellingPrice, stockQty: p.stockQty,
                trackStock: p.trackStock, quantity: 1,
              }]}));
            }
          };

          const updateFixedQty = (productId, qty) => {
            setOfferForm(f => ({...f, eligibleProducts: f.eligibleProducts.map(ep =>
              ep.productId === productId ? {...ep, quantity: Math.max(1, parseInt(qty)||1)} : ep
            )}));
          };

          const saveOffer = async () => {
            setOfferFormError('');
            if (!offerForm.name.trim()) { setOfferFormError('Offer name is required.'); return; }
            if (!offerForm.comboPrice || isNaN(Number(offerForm.comboPrice)) || Number(offerForm.comboPrice) < 0) {
              setOfferFormError('Enter a valid combo price.'); return;
            }
            if (offerForm.offerType === 'CUSTOMER_SELECT' && (!offerForm.requiredQty || offerForm.requiredQty < 1)) {
              setOfferFormError('Required quantity must be at least 1.'); return;
            }
            if (offerForm.startDateTime && offerForm.endDateTime && offerForm.endDateTime < offerForm.startDateTime) {
              setOfferFormError('End date must be after start date.'); return;
            }
            const payload = {
              name: offerForm.name.trim(),
              description: offerForm.description,
              offerType: offerForm.offerType,
              requiredQty: offerForm.offerType === 'CUSTOMER_SELECT' ? parseInt(offerForm.requiredQty) : null,
              comboPrice: parseFloat(offerForm.comboPrice),
              startDateTime: offerForm.startDateTime || null,
              endDateTime: offerForm.endDateTime || null,
              active: offerForm.active,
              showOnHome: offerForm.showOnHome,
              allowRepeat: offerForm.allowRepeat,
              posterUrl: offerForm.posterUrl || null,
              eligibleProducts: offerForm.eligibleProducts.map(ep => ({
                productId: ep.productId, productName: ep.productName, barcode: ep.barcode,
                sku: ep.sku, imageUrl: ep.imageUrl, sellingPrice: ep.sellingPrice,
                stockQty: ep.stockQty, trackStock: ep.trackStock,
                quantity: offerForm.offerType === 'FIXED_COMBO' ? (ep.quantity || 1) : null,
              })),
            };
            setOfferFormLoading(true);
            try {
              let res;
              if (offerEditId) {
                res = await axios.put(`${API}/offers/${offerEditId}`, payload);
                setOffers(prev => prev.map(o => o.id === offerEditId ? res.data : o));
              } else {
                res = await axios.post(`${API}/offers`, payload);
                setOffers(prev => [res.data, ...prev]);
              }
              setOfferFormOpen(false);
            } catch (e) {
              setOfferFormError(e.response?.data?.message || e.response?.data || 'Failed to save offer.');
            } finally { setOfferFormLoading(false); }
          };

          const eligiblePoolForSearch = products.filter(p => Boolean(p.active));
          const offerSearchedProducts = eligiblePoolForSearch.filter(p => {
            const s = offerProductSearch.toLowerCase();
            return !s || p.name.toLowerCase().includes(s) || (p.sku||'').toLowerCase().includes(s) || (p.barcode||'').toLowerCase().includes(s);
          });

          // Regular price total estimate for CUSTOMER_SELECT (if ≥ requiredQty products selected)
          const regTotalEstimate = (() => {
            if (offerForm.offerType !== 'CUSTOMER_SELECT' || !offerForm.requiredQty) return null;
            const sorted = [...offerForm.eligibleProducts]
              .sort((a,b) => Number(a.sellingPrice||0) - Number(b.sellingPrice||0))
              .slice(0, parseInt(offerForm.requiredQty));
            if (sorted.length < parseInt(offerForm.requiredQty)) return null;
            return sorted.reduce((s,p) => s + Number(p.sellingPrice||0), 0);
          })();
          const savings = regTotalEstimate != null && offerForm.comboPrice
            ? regTotalEstimate - Number(offerForm.comboPrice) : null;

          return (
          <div className="page-content">
            {/* Header bar */}
            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:10,marginBottom:20}}>
              <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
                <input placeholder="Search offers…" value={offerSearch}
                  onChange={e => setOfferSearch(e.target.value)}
                  style={{padding:'8px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,width:220,outline:'none'}} />
                <select value={offerStatusFilter} onChange={e => setOfferStatusFilter(e.target.value)}
                  style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none'}}>
                  <option value="ALL">All Statuses</option>
                  {['ACTIVE','INACTIVE','SCHEDULED','EXPIRED','DRAFT'].map(s =>
                    <option key={s} value={s}>{s.charAt(0)+s.slice(1).toLowerCase()}</option>)}
                </select>
              </div>
              <button className="btn-primary" onClick={openCreateForm}>+ Create Offer / Combo</button>
            </div>

            {/* Offers list */}
            {offersLoading ? (
              <div style={{textAlign:'center',padding:40,color:'#9ca3af'}}>Loading offers…</div>
            ) : filteredOffers.length === 0 ? (
              <div style={{textAlign:'center',padding:48,color:'#9ca3af'}}>
                {offers.length === 0 ? 'No offers yet. Click "Create Offer / Combo" to get started.' : 'No offers match your search.'}
              </div>
            ) : (
              <div className="offer-list">
                {filteredOffers.map(o => {
                  const st = STATUS_BADGE_STYLES[o.status] || STATUS_BADGE_STYLES.INACTIVE;
                  const posterSrc = o.posterUrl ? `${BACKEND}${o.posterUrl}` : null;
                  const eligCount = (o.eligibleProducts||[]).length;
                  return (
                    <div key={o.id} className="offer-card">
                      {/* Poster thumbnail */}
                      <div className="offer-card-poster">
                        {posterSrc
                          ? <img src={posterSrc} alt={o.name} />
                          : <div className="offer-card-poster-ph">🎁</div>}
                      </div>
                      <div className="offer-card-body">
                        <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:4}}>
                          <span className="offer-card-name">{o.name}</span>
                          <span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:99,background:st.bg,color:st.color}}>{st.label}</span>
                          {o.showOnHome && <span style={{fontSize:11,padding:'2px 8px',borderRadius:99,background:'#eff6ff',color:'#2563eb',fontWeight:600}}>🌐 On Website</span>}
                        </div>
                        {o.description && <div style={{fontSize:12,color:'#6b7280',marginBottom:6,lineHeight:1.4}}>{o.description}</div>}
                        <div style={{display:'flex',gap:16,flexWrap:'wrap',fontSize:12,color:'#374151',marginBottom:4}}>
                          <span><strong>Type:</strong> {o.offerType === 'CUSTOMER_SELECT' ? 'Customer Select' : 'Fixed Combo'}</span>
                          {o.offerType === 'CUSTOMER_SELECT' && <span><strong>Pick:</strong> {o.requiredQty} items</span>}
                          <span><strong>Price:</strong> ₹{Number(o.comboPrice).toFixed(2)}</span>
                          <span><strong>Eligible products:</strong> {eligCount}</span>
                        </div>
                        {(o.startDateTime || o.endDateTime) && (
                          <div style={{fontSize:11,color:'#9ca3af'}}>
                            {o.startDateTime && `From ${new Date(o.startDateTime).toLocaleString('en-IN')}`}
                            {o.startDateTime && o.endDateTime && ' · '}
                            {o.endDateTime && `Until ${new Date(o.endDateTime).toLocaleString('en-IN')}`}
                          </div>
                        )}
                      </div>
                      <div className="offer-card-actions">
                        <button className="btn-secondary" style={{fontSize:12,padding:'5px 12px'}} onClick={() => openEditForm(o)}>Edit</button>
                        <button className="btn-secondary" style={{fontSize:12,padding:'5px 12px',background: o.active?'#fef9c3':undefined,color: o.active?'#a16207':undefined}}
                          onClick={() => toggleOfferActive(o)}>{o.active ? 'Deactivate' : 'Activate'}</button>
                        <button className="btn-danger" style={{fontSize:12,padding:'5px 12px'}} onClick={() => setOfferDeleteConfirm(o.id)}>Delete</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Delete confirm */}
            {offerDeleteConfirm && (
              <div className="modal-overlay" onClick={() => setOfferDeleteConfirm(null)}>
                <div className="modal-box" style={{maxWidth:400}} onClick={e => e.stopPropagation()}>
                  <h3>Delete Offer?</h3>
                  <p style={{color:'#6b7280',fontSize:13,margin:'8px 0 20px'}}>This will permanently delete the offer and remove it from the storefront.</p>
                  <div style={{display:'flex',gap:10,justifyContent:'flex-end'}}>
                    <button className="btn-secondary" onClick={() => setOfferDeleteConfirm(null)}>Cancel</button>
                    <button className="btn-danger" onClick={() => handleDeleteOffer(offerDeleteConfirm)}>Delete</button>
                  </div>
                </div>
              </div>
            )}

            {/* Create / Edit offer form */}
            {offerFormOpen && (
              <div className="modal-overlay" onClick={() => setOfferFormOpen(false)}>
                <div className="modal-box offer-form-box" onClick={e => e.stopPropagation()}>
                  <h3 style={{marginBottom:18}}>{offerEditId ? 'Edit Offer' : 'Create Offer / Combo'}</h3>

                  {/* ── A. Basic Information ── */}
                  <div className="offer-section-title">A. Basic Information</div>

                  <label className="modal-label">Offer Name *</label>
                  <input value={offerForm.name} onChange={e => setOfferForm(f => ({...f, name: e.target.value}))}
                    placeholder="e.g. Any 6 for ₹250" style={{marginTop:4}} />

                  <label className="modal-label" style={{marginTop:12}}>Description</label>
                  <textarea value={offerForm.description} onChange={e => setOfferForm(f => ({...f, description: e.target.value}))}
                    rows={2} placeholder="Brief description shown on the website"
                    style={{marginTop:4,width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,fontFamily:'inherit',resize:'vertical',boxSizing:'border-box',outline:'none'}} />

                  <div className="offer-form-row" style={{marginTop:12}}>
                    <div style={{flex:1}}>
                      <label className="modal-label">Offer Type *</label>
                      <select value={offerForm.offerType} onChange={e => setOfferForm(f => ({...f, offerType: e.target.value}))}
                        style={{marginTop:4,width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',outline:'none'}}>
                        <option value="CUSTOMER_SELECT">Customer Select Combo (Build Your Own)</option>
                        <option value="FIXED_COMBO">Fixed Combo (Pre-selected Products)</option>
                      </select>
                    </div>
                    {offerForm.offerType === 'CUSTOMER_SELECT' && (
                      <div style={{width:130}}>
                        <label className="modal-label">Required Items *</label>
                        <input type="number" min={1} value={offerForm.requiredQty}
                          onChange={e => {
                            const raw = e.target.value;
                            // Allow a temporary empty string while the user is clearing/retyping, and
                            // any plain digit string (any length, for multi-digit quantities like 10,
                            // 25, 100) -- do NOT fall back to 1 on every keystroke, that's what made
                            // Backspace/Delete/clear-and-retype impossible. Reject anything else
                            // (decimals, minus signs, "e") by re-asserting the last valid value instead
                            // of letting the browser's number-input quirks leave it in the DOM.
                            // Minimum-value validation happens on submit (saveOffer), not here.
                            if (raw === '' || /^\d+$/.test(raw)) {
                              setOfferForm(f => ({...f, requiredQty: raw}));
                            } else {
                              setOfferForm(f => ({...f}));
                            }
                          }}
                          style={{marginTop:4}} />
                      </div>
                    )}
                    <div style={{width:150}}>
                      <label className="modal-label">Combo Price (₹) *</label>
                      <input type="number" min={0} step="0.01" value={offerForm.comboPrice}
                        onChange={e => setOfferForm(f => ({...f, comboPrice: e.target.value}))}
                        placeholder="0.00" style={{marginTop:4}} />
                    </div>
                  </div>

                  {/* Price preview */}
                  {regTotalEstimate != null && (
                    <div style={{marginTop:8,padding:'8px 12px',borderRadius:8,background: savings>0?'#f0fdf4':'#fff7ed',border:`1.5px solid ${savings>0?'#bbf7d0':'#fed7aa'}`,fontSize:12}}>
                      <span style={{color:'#374151'}}>Estimated regular total (cheapest {offerForm.requiredQty}): </span>
                      <strong>₹{regTotalEstimate.toFixed(2)}</strong>
                      {savings > 0 && <span style={{color:'#15803d',marginLeft:8,fontWeight:700}}>→ Customer saves ₹{savings.toFixed(2)}</span>}
                      {savings !== null && savings <= 0 && <span style={{color:'#ea580c',marginLeft:8}}>⚠ Combo price is not lower than regular price</span>}
                    </div>
                  )}

                  <div className="offer-form-row" style={{marginTop:12}}>
                    <div style={{flex:1}}>
                      <label className="modal-label">Start Date & Time</label>
                      <input type="datetime-local" value={offerForm.startDateTime}
                        onChange={e => setOfferForm(f => ({...f, startDateTime: e.target.value}))}
                        style={{marginTop:4}} />
                    </div>
                    <div style={{flex:1}}>
                      <label className="modal-label">End Date & Time</label>
                      <input type="datetime-local" value={offerForm.endDateTime}
                        onChange={e => setOfferForm(f => ({...f, endDateTime: e.target.value}))}
                        style={{marginTop:4}} />
                    </div>
                  </div>

                  <div style={{display:'flex',gap:24,marginTop:14,flexWrap:'wrap'}}>
                    <label style={{display:'flex',alignItems:'center',gap:6,cursor:'pointer',fontSize:13}}>
                      <input type="checkbox" checked={offerForm.active} onChange={e => setOfferForm(f => ({...f, active: e.target.checked}))} />
                      <strong>Active</strong>
                    </label>
                    <label style={{display:'flex',alignItems:'center',gap:6,cursor:'pointer',fontSize:13}}>
                      <input type="checkbox" checked={offerForm.showOnHome} onChange={e => setOfferForm(f => ({...f, showOnHome: e.target.checked}))} />
                      <strong>Show on Website Home Page</strong>
                    </label>
                    {offerForm.offerType === 'CUSTOMER_SELECT' && (
                      <label style={{display:'flex',alignItems:'center',gap:6,cursor:'pointer',fontSize:13}}>
                        <input type="checkbox" checked={offerForm.allowRepeat} onChange={e => setOfferForm(f => ({...f, allowRepeat: e.target.checked}))} />
                        <strong>Allow same product multiple times</strong>
                      </label>
                    )}
                  </div>

                  {/* ── B. Eligible Products ── */}
                  <div className="offer-section-title" style={{marginTop:20}}>
                    B. Eligible Products
                    {offerForm.eligibleProducts.length > 0 && (
                      <span style={{marginLeft:8,fontSize:12,fontWeight:400,color:'#2563eb'}}>
                        {offerForm.eligibleProducts.length} selected
                      </span>
                    )}
                  </div>
                  <input placeholder="Search products by name, SKU, or barcode…"
                    value={offerProductSearch} onChange={e => setOfferProductSearch(e.target.value)}
                    style={{marginBottom:10,padding:'8px 12px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,width:'100%',boxSizing:'border-box',outline:'none'}} />

                  <div className="offer-product-grid">
                    {offerSearchedProducts.map(p => {
                      const sel = isProductSelected(p.id);
                      const imgSrc0 = p.imageUrl ? `${BACKEND}${p.imageUrl.split(',')[0]}` : null;
                      const ep = offerForm.eligibleProducts.find(x => x.productId === p.id);
                      return (
                        <div key={p.id} className={`offer-product-tile ${sel?'offer-product-selected':''}`}
                          onClick={() => toggleProductSelection(p)}>
                          <div className="offer-product-img">
                            {imgSrc0 ? <img src={imgSrc0} alt={p.name} /> : <span style={{fontSize:18}}>💎</span>}
                            {sel && <div className="offer-product-check">✓</div>}
                          </div>
                          <div className="offer-product-info">
                            <div className="offer-product-name">{p.name}</div>
                            <div style={{fontSize:10,color:'#9ca3af'}}>{p.sku}</div>
                            <div style={{fontSize:12,fontWeight:700,color:'#374151'}}>₹{Number(p.sellingPrice||0).toFixed(0)}</div>
                            {p.trackStock !== false && <div style={{fontSize:10,color: p.stockQty>0?'#15803d':'#dc2626'}}>{p.stockQty>0?`${p.stockQty} in stock`:'Out of stock'}</div>}
                          </div>
                          {sel && offerForm.offerType === 'FIXED_COMBO' && (
                            <div onClick={e => e.stopPropagation()} style={{marginTop:4}}>
                              <input type="number" min={1} value={ep?.quantity||1}
                                onChange={e => updateFixedQty(p.id, e.target.value)}
                                style={{width:60,padding:'3px 6px',border:'1.5px solid #93c5fd',borderRadius:6,fontSize:12,textAlign:'center'}} />
                              <div style={{fontSize:10,color:'#6b7280',textAlign:'center'}}>qty</div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {offerSearchedProducts.length === 0 && (
                      <div style={{gridColumn:'1/-1',textAlign:'center',padding:20,color:'#9ca3af',fontSize:13}}>
                        {products.filter(p=>p.active).length === 0 ? 'No active products found.' : 'No products match your search.'}
                      </div>
                    )}
                  </div>

                  {/* ── C. Poster ── */}
                  <div className="offer-section-title" style={{marginTop:20}}>C. Offer Poster / Banner</div>
                  <p style={{fontSize:12,color:'#6b7280',margin:'4px 0 12px'}}>Recommended: 1200 × 600 px. Shown on the website home page alongside your offer.</p>

                  <div style={{display:'flex',gap:16,flexWrap:'wrap',alignItems:'flex-start'}}>
                    {/* Upload option */}
                    <div style={{flex:1,minWidth:200}}>
                      <div style={{fontWeight:600,fontSize:13,marginBottom:8,color:'#374151'}}>Upload Poster</div>
                      {offerPosterPreview ? (
                        <div style={{position:'relative',display:'inline-block'}}>
                          <img src={offerPosterPreview} alt="poster preview"
                            style={{width:'100%',maxWidth:300,borderRadius:8,border:'1.5px solid #e5e7eb',display:'block'}} />
                          <button type="button" onClick={() => { setOfferPosterPreview(null); setOfferForm(f => ({...f, posterUrl:''})); }}
                            style={{position:'absolute',top:6,right:6,background:'#dc2626',color:'#fff',border:'none',borderRadius:'50%',width:24,height:24,cursor:'pointer',fontSize:12,display:'flex',alignItems:'center',justifyContent:'center'}}>✕</button>
                        </div>
                      ) : (
                        <label style={{display:'flex',alignItems:'center',justifyContent:'center',height:100,border:'2px dashed #93c5fd',borderRadius:8,cursor:'pointer',fontSize:13,color:'#2563eb',background:'#eff6ff'}}>
                          {offerPosterUploading ? '⏳ Uploading…' : '📁 Choose poster image'}
                          <input type="file" accept="image/jpeg,image/png,image/webp" style={{display:'none'}}
                            onChange={e => { const f=e.target.files?.[0]; if(f) handlePosterUpload(f); }} />
                        </label>
                      )}
                    </div>

                    {/* AI generation option */}
                    <div style={{flex:1,minWidth:200}}>
                      <div style={{fontWeight:600,fontSize:13,marginBottom:8,color:'#374151'}}>Create Poster with AI</div>
                      <div style={{padding:'12px 14px',background:'#f8faff',border:'1.5px solid #dbeafe',borderRadius:8,fontSize:12,color:'#374151'}}>
                        <div style={{fontWeight:600,color:'#1d4ed8',marginBottom:6}}>⚙ Integration Required</div>
                        <p style={{margin:'0 0 8px',lineHeight:1.5}}>AI poster generation is not currently configured. To enable it, add an image-generation API key to your backend environment:</p>
                        <code style={{display:'block',background:'#e0f2fe',padding:'6px 8px',borderRadius:4,fontSize:11,color:'#0c4a6e',marginBottom:8}}>IMAGE_GEN_API_KEY=your_key_here</code>
                        <p style={{margin:0,color:'#6b7280',lineHeight:1.4}}>Supported providers: OpenAI DALL·E 3 or Stability AI. Once configured, a "Generate Poster" button with prompt and style options will appear here.</p>
                      </div>
                    </div>
                  </div>

                  {offerFormError && <p style={{color:'#dc2626',fontSize:13,marginTop:12,background:'#fef2f2',padding:'8px 12px',borderRadius:8}}>{offerFormError}</p>}

                  <div style={{display:'flex',gap:10,justifyContent:'flex-end',marginTop:20}}>
                    <button className="btn-secondary" onClick={() => setOfferFormOpen(false)}>Cancel</button>
                    <button className="btn-primary" onClick={saveOffer} disabled={offerFormLoading}>
                      {offerFormLoading ? 'Saving…' : offerEditId ? 'Save Changes' : 'Create Offer'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
          );
        })()}

      </div>{/* end main-area */}

      {/* ── Shop Settings Modal ── */}
      {shopEditModal && (() => {
        const bannerSrc = tenantInfo?.bannerUrl ? `${BACKEND}${tenantInfo.bannerUrl}` : null;
        const closeModal = () => {
          setShopEditModal(null);
          setShopLogoFile(null); setShopLogoPreview(null); setShopLogoError('');
          setShopBannerFile(null); setShopBannerPreview(null); setShopBannerError('');
          if (cropModal) URL.revokeObjectURL(cropModal.url);
          setCropModal(null);
        };

        const onPickLogo = async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          setShopLogoError('');
          const isSvg = f.type === 'image/svg+xml' || /\.svg$/i.test(f.name || '');
          if (!isSvg && !RASTER_MIME_TYPES.includes(f.type)) {
            setShopLogoError('Unsupported file format. Please upload a PNG, JPG, JPEG or SVG image.');
            return;
          }
          if (f.size > IMG_MAX_BYTES) {
            setShopLogoError('File is too large. Maximum allowed size is 10 MB.');
            return;
          }
          setShopImageBusy(true);
          try {
            if (isSvg) {
              const text = await f.text();
              const lower = text.toLowerCase();
              if (!lower.includes('<svg')) {
                setShopLogoError('This SVG file could not be verified. Please upload a valid SVG, PNG or JPG.');
                return;
              }
              if (lower.includes('<script') || lower.includes('javascript:') || lower.includes('<foreignobject') || /\son\w+\s*=/.test(lower)) {
                setShopLogoError('This SVG contains unsupported content. Please upload a plain SVG, PNG or JPG.');
                return;
              }
              setShopLogoFile(f);
              setShopLogoPreview(URL.createObjectURL(f));
              return;
            }
            const { width, height, url } = await readImageDimensions(f);
            if (width < LOGO_MIN_W || height < LOGO_MIN_H) {
              setShopLogoError(LOGO_LOWRES_MSG);
              URL.revokeObjectURL(url);
              return;
            }
            setCropModal({ kind: 'logo', url, aspect: LOGO_ASPECT, outputW: LOGO_OUTPUT_W, outputH: LOGO_OUTPUT_H, outputMime: 'image/png', ratioMsg: LOGO_RATIO_MSG });
          } catch {
            setShopLogoError('Could not read this image. Please try a different file.');
          } finally {
            setShopImageBusy(false);
          }
        };

        const onPickBanner = async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          setShopBannerError('');
          if (!RASTER_MIME_TYPES.includes(f.type)) {
            setShopBannerError('Unsupported file format. Please upload a JPG, JPEG or PNG image.');
            return;
          }
          if (f.size > IMG_MAX_BYTES) {
            setShopBannerError('File is too large. Maximum allowed size is 10 MB.');
            return;
          }
          setShopImageBusy(true);
          try {
            const { width, height, url } = await readImageDimensions(f);
            if (width < BANNER_MIN_W || height < BANNER_MIN_H) {
              setShopBannerError(BANNER_LOWRES_MSG);
              URL.revokeObjectURL(url);
              return;
            }
            setCropModal({ kind: 'banner', url, aspect: BANNER_ASPECT, outputW: BANNER_OUTPUT_W, outputH: BANNER_OUTPUT_H, outputMime: 'image/jpeg', ratioMsg: BANNER_RATIO_MSG });
          } catch {
            setShopBannerError('Could not read this image. Please try a different file.');
          } finally {
            setShopImageBusy(false);
          }
        };

        const onCropConfirm = (blob) => {
          const ext = cropModal.outputMime === 'image/png' ? 'png' : 'jpg';
          const namedFile = new File([blob], `${cropModal.kind}-cropped.${ext}`, { type: cropModal.outputMime });
          const previewUrl = URL.createObjectURL(blob);
          if (cropModal.kind === 'banner') {
            setShopBannerFile(namedFile); setShopBannerPreview(previewUrl); setShopBannerError('');
          } else {
            setShopLogoFile(namedFile); setShopLogoPreview(previewUrl); setShopLogoError('');
          }
          URL.revokeObjectURL(cropModal.url);
          setCropModal(null);
        };
        const onCropCancel = () => { URL.revokeObjectURL(cropModal.url); setCropModal(null); };
        return (
        <div className="modal-overlay" onClick={closeModal}>
          <div className="modal-box shop-settings-box ss-box" role="dialog" aria-label="Shop Settings" onClick={e => e.stopPropagation()}>
            <div className="ss-head">
              <div>
                <h3>Shop Settings</h3>
                <p>Manage your branding, contact details, payouts and tax setup.</p>
              </div>
              <button type="button" className="ss-x" onClick={closeModal} aria-label="Close">✕</button>
            </div>

            <div className="ss-body">
              {/* ── Shop branding ── */}
              <section className="ss-sec ss-sec--branding">
                <div className="ss-sec-head">
                  <span className="ss-sec-icon"><SSIcon name="branding" /></span>
                  <div>
                    <h4>Shop Branding</h4>
                    <p>Your logo and banner appear on your storefront and login page.</p>
                  </div>
                </div>
                <div className="ss-media">
                  <div className="ss-field ss-media-logo">
                    <span className="ss-label">Shop logo</span>
                    <div className="ss-logo-box"><img src={shopLogoPreview || logoSrc} alt="Shop logo" /></div>
                    <label className="ss-btn-up">
                      {shopLogoPreview || shopLogoFile ? 'Change logo' : 'Choose logo'}
                      <input type="file" accept="image/png,image/jpeg,image/jpg,image/svg+xml" style={{display:'none'}} onChange={onPickLogo} />
                    </label>
                    <span className="ss-hint"><b>512 × 512 px</b> · square (1:1) · PNG, JPG or SVG · up to 10 MB</span>
                    {shopLogoError && <span className="ss-err">{shopLogoError}</span>}
                  </div>

                  <div className="ss-field ss-media-banner">
                    <span className="ss-label">Store banner</span>
                    <div className={`ss-banner-box${(shopBannerPreview || bannerSrc) ? '' : ' empty'}`}>
                      {(shopBannerPreview || bannerSrc)
                        ? <img src={shopBannerPreview || bannerSrc} alt="Store banner" />
                        : <span>No banner set</span>}
                      {shopBannerPreview && <span className="ss-new">NEW</span>}
                    </div>
                    <label className="ss-btn-up">
                      {(shopBannerPreview || bannerSrc) ? 'Change banner' : 'Upload banner'}
                      <input type="file" accept="image/png,image/jpeg,image/jpg" style={{display:'none'}} onChange={onPickBanner} />
                    </label>
                    <span className="ss-hint"><b>1600 × 500 px</b> · wide (16:5) · PNG or JPG · up to 10 MB. Keep key content centred — edges may be cropped on small screens.</span>
                    {shopBannerError && <span className="ss-err">{shopBannerError}</span>}
                  </div>
                </div>
              </section>

              {/* ── Shop details ── */}
              <section className="ss-sec ss-sec--details">
                <div className="ss-sec-head">
                  <span className="ss-sec-icon"><SSIcon name="details" /></span>
                  <div>
                    <h4>Shop Details</h4>
                    <p>Basic information customers and shipping labels use.</p>
                  </div>
                </div>
                <div className="ss-grid">
                  <div className="ss-field">
                    <label className="ss-label">Shop name</label>
                    <input value={shopEditModal.name} onChange={e => setShopEditModal(m => ({...m, name: e.target.value}))}
                      placeholder="Enter your shop name" autoFocus />
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">WhatsApp / contact number</label>
                    <input type="tel" inputMode="numeric" maxLength={10} placeholder="10-digit mobile number"
                      value={shopEditModal.phoneNumber || ''}
                      onChange={e => setShopEditModal(m => ({...m, phoneNumber: e.target.value.replace(/\D/g,'').slice(0,10)}))} />
                    <span className="ss-hint">Shown on your storefront.</span>
                  </div>
                  <div className="ss-field ss-full">
                    <label className="ss-label">Shop address</label>
                    <textarea ref={addressTaRef} className="ss-address-ta" value={shopEditModal.address || ''}
                      onChange={e => { setShopEditModal(m => ({...m, address: e.target.value})); autoGrowTextarea(e.target); }}
                      rows={1} placeholder="Enter your complete shop address" />
                    <span className="ss-hint">Include building name, street, locality, city, state and PIN code. This address will appear on shipping labels.</span>
                  </div>
                </div>
              </section>

              {/* ── Bank details ── */}
              <section className="ss-sec ss-sec--bank">
                <div className="ss-sec-head">
                  <span className="ss-sec-icon"><SSIcon name="bank" /></span>
                  <div>
                    <h4>Bank Details</h4>
                    <p>Used for payouts.</p>
                  </div>
                </div>
                <div className="ss-grid">
                  <div className="ss-field">
                    <label className="ss-label">Account number</label>
                    <input value={shopEditModal.bankAccountNumber || ''} onChange={e => setShopEditModal(m => ({...m, bankAccountNumber: e.target.value}))}
                      placeholder="Enter account number" />
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">Confirm account number</label>
                    <input value={shopEditModal.confirmBankAccountNumber || ''} onChange={e => setShopEditModal(m => ({...m, confirmBankAccountNumber: e.target.value}))}
                      placeholder="Re-enter account number" />
                    {shopEditModal.confirmBankAccountNumber && shopEditModal.confirmBankAccountNumber !== (shopEditModal.bankAccountNumber || '') &&
                      <span className="ss-err">Account numbers don't match</span>}
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">Account holder name</label>
                    <input value={shopEditModal.bankAccountHolderName || ''} onChange={e => setShopEditModal(m => ({...m, bankAccountHolderName: e.target.value}))}
                      placeholder="Name as on bank account" />
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">IFSC code</label>
                    <input value={shopEditModal.bankIfscCode || ''} onChange={e => setShopEditModal(m => ({...m, bankIfscCode: e.target.value.toUpperCase()}))}
                      placeholder="e.g. SBIN0001234" />
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">Branch name</label>
                    <input value={shopEditModal.bankBranchName || ''} onChange={e => setShopEditModal(m => ({...m, bankBranchName: e.target.value}))}
                      placeholder="Enter branch name" />
                  </div>
                </div>
              </section>

              {/* ── Razorpay — customer payments settle straight to the shop's own account, not ours ── */}
              <section className="ss-sec ss-sec--razorpay">
                <div className="ss-sec-head ss-sec-head-row">
                  <div className="ss-sec-head-main">
                    <span className="ss-sec-icon"><SSIcon name="razorpay" /></span>
                    <div>
                      <h4>
                        Razorpay Payments
                        <button type="button" className={`ss-info${rzpHelpOpen ? ' on' : ''}`} onClick={() => setRzpHelpOpen(v => !v)}
                          title="How do I connect Razorpay?" aria-label="How do I connect Razorpay?">i</button>
                      </h4>
                      <p>Connect your own Razorpay account so customer payments go straight to you.</p>
                    </div>
                  </div>
                  <span className={`ss-status ${tenantInfo?.razorpayMerchantConnected ? 'ok' : 'warn'}`}>
                    <i className="ss-dot" />
                    {tenantInfo?.razorpayMerchantConnected ? 'Connected' : 'Not connected'}
                  </span>
                </div>
                {!tenantInfo?.razorpayMerchantConnected &&
                  <div className="ss-callout warn">⚠ Customers can't check out until Razorpay is connected.</div>}
                {tenantInfo?.razorpayMerchantConnected &&
                  <div className="ss-callout ok">✅ Payments settle directly to your account.</div>}
            {rzpHelpOpen && (
              <div className="rzp-help-box">
                <strong>Steps to connect your Razorpay account:</strong>
                <ol>
                  <li>Go to <strong>razorpay.com</strong> and sign up (or log in) for your own Razorpay business account — separate from this shop platform.</li>
                  <li>Complete Razorpay's KYC / business verification. This is required before they'll activate live payments to your bank account.</li>
                  <li>Add your bank account details inside Razorpay so they know where to send your sales money.</li>
                  <li>In the Razorpay Dashboard, go to <strong>Settings → API Keys</strong>.</li>
                  <li>Click <strong>Generate Live Key</strong> (use "Test Key" only if you're just trying things out). Razorpay shows a <strong>Key ID</strong> and a <strong>Key Secret</strong> — copy both immediately, the Secret is shown only once.</li>
                  <li>Paste the Key ID and Key Secret into the two boxes below, then click <strong>Save</strong>.</li>
                </ol>
                <p>Once connected, every payment your customers make on your shop goes directly into your own Razorpay account and settles to your bank — it never passes through or is visible to us.</p>
              </div>
            )}
                <div className="ss-grid">
                  <div className="ss-field">
                    <label className="ss-label">Key ID</label>
                    <input value={shopEditModal.razorpayMerchantKeyId || ''} onChange={e => setShopEditModal(m => ({...m, razorpayMerchantKeyId: e.target.value}))}
                      placeholder="rzp_live_..." autoComplete="off" spellCheck={false} />
                  </div>
                  <div className="ss-field">
                    <label className="ss-label">Key secret</label>
                    <SecretInput value={shopEditModal.razorpayMerchantKeySecret || ''} onChange={v => setShopEditModal(m => ({...m, razorpayMerchantKeySecret: v}))}
                      placeholder={tenantInfo?.razorpayMerchantConnected ? 'Leave blank to keep current' : 'Enter Razorpay key secret'} />
                  </div>
                </div>
                <p className="ss-hint" style={{margin:'10px 0 0'}}>
                  🔒 Get these from your own Razorpay Dashboard → Settings → API Keys. We never see or store your sales money — it goes straight to your Razorpay account.
                </p>
              </section>

              {/* ── GST ── */}
              <section className="ss-sec ss-sec--gst">
                <div className="ss-sec-head">
                  <span className="ss-sec-icon"><SSIcon name="gst" /></span>
                  <div>
                    <h4>GST Settings</h4>
                    <p>Set the applicable GST rate per product in the Products page.</p>
                  </div>
                </div>
                <label className="ss-toggle-row">
                  <span>
                    <b>GST registered business</b>
                    <small>When on, GST is computed on every POS bill and shown on receipts.</small>
                  </span>
                  <span className="ss-switch">
                    <input type="checkbox" role="switch" checked={shopEditModal.gstRegistered || false}
                      onChange={e => setShopEditModal(m => ({...m, gstRegistered: e.target.checked}))} />
                    <span className="ss-slider" />
                  </span>
                </label>
                {shopEditModal.gstRegistered && (
                  <div className="ss-grid" style={{marginTop:14}}>
                    <div className="ss-field">
                      <label className="ss-label">GSTIN</label>
                      <input value={shopEditModal.gstin || ''} onChange={e => setShopEditModal(m => ({...m, gstin: e.target.value.toUpperCase()}))}
                        placeholder="e.g. 29ABCDE1234F1Z5" maxLength={15} style={{fontFamily:'monospace',letterSpacing:1}} />
                    </div>
                    <div className="ss-field">
                      <label className="ss-label">Supply type</label>
                      <select value={shopEditModal.supplyType || 'INTRA'} onChange={e => setShopEditModal(m => ({...m, supplyType: e.target.value}))}>
                        <option value="INTRA">Intra-State (CGST + SGST)</option>
                        <option value="INTER">Inter-State (IGST)</option>
                      </select>
                    </div>
                  </div>
                )}
              </section>

              {/* ── Order cancellation policy ── */}
              <section className="ss-sec">
                <div className="ss-sec-head">
                  <span className="ss-sec-icon"><SSIcon name="orders" /></span>
                  <div>
                    <h4>Order Cancellation Policy</h4>
                    <p>Controls how far into the pipeline a customer can still cancel an order themselves.</p>
                  </div>
                </div>
                <label className="ss-toggle-row">
                  <span>
                    <b>Allow cancelling Confirmed orders</b>
                    <small>When off, customers can only self-cancel while an order is still Pending. Admins can always cancel Pending/Confirmed orders either way.</small>
                  </span>
                  <span className="ss-switch">
                    <input type="checkbox" role="switch" checked={shopEditModal.allowConfirmedOrderCancellation !== false}
                      onChange={e => setShopEditModal(m => ({...m, allowConfirmedOrderCancellation: e.target.checked}))} />
                    <span className="ss-slider" />
                  </span>
                </label>
              </section>
            </div>

            <div className="ss-foot">
              <button className="btn-secondary ss-cancel" onClick={closeModal}>Cancel</button>
              <button className="btn-primary ss-save" onClick={saveShopSettings}
                disabled={shopEditSaving || shopImageBusy || !!cropModal || !!shopLogoError || !!shopBannerError}>
                {shopEditSaving ? 'Saving…' : shopImageBusy ? 'Processing image…' : 'Save changes'}
              </button>
            </div>
          </div>
          {cropModal && (
            <ImageCropModal
              url={cropModal.url} kind={cropModal.kind} aspect={cropModal.aspect}
              outputW={cropModal.outputW} outputH={cropModal.outputH}
              outputMime={cropModal.outputMime} ratioMsg={cropModal.ratioMsg}
              onCancel={onCropCancel} onConfirm={onCropConfirm}
            />
          )}
        </div>
        );
      })()}

      {/* ── Edit Product Modal ── */}
      {editModal && (() => {
        return (
        <div className="modal-overlay" onClick={() => setEditModal(null)}>
          <div className="modal-box edit-modal-box" onClick={e => e.stopPropagation()}>
            <h3>Edit Product</h3>

            {tenantInfo?.subdomain === 'gosuas' && (
              <>
                <label className="modal-label">Product Type</label>
                <select value={editModal.productType || 'OTHER'}
                  onChange={e => setEditModal(m => ({...m, productType: e.target.value}))}
                  style={{marginBottom:10}}>
                  <option value="OTHER">Other (Sell)</option>
                  <option value="RENTAL">Rental</option>
                </select>
              </>
            )}

            <label className="modal-label">Product Name</label>
            <input value={editModal.name} onChange={e => setEditModal(m => ({...m, name: e.target.value}))} />

            <label className="modal-label" style={{marginTop:'10px'}}>Category</label>
            <select value={editModal.category}
              onChange={e => setEditModal(m => ({...m, category: e.target.value, editAttrValues: {}}))}>
              <option value="">No Category</option>
              {tenantCategories.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
            </select>

            <label className="modal-label" style={{marginTop:'10px'}}>SKU</label>
            <input value={editModal.sku} onChange={e => setEditModal(m => ({...m, sku: e.target.value}))} placeholder="SKU" />

            <label className="modal-label" style={{marginTop:'10px'}}>Barcode <span style={{fontWeight:400,color:'#9ca3af'}}>(used for scanning &amp; printed labels)</span></label>
            <input value={editModal.barcode || ''} onChange={e => setEditModal(m => ({...m, barcode: e.target.value}))} placeholder="Barcode" />

            <div className="edit-prices-row" style={{marginTop:'10px'}}>
              <div>
                <label className="modal-label">Purchase Price ₹</label>
                <input type="number" min="0" value={editModal.purchasePrice} onChange={e => setEditModal(m => ({...m, purchasePrice: e.target.value}))} />
              </div>
              {editModal.productType === 'RENTAL' ? (
                <>
                  <div>
                    <label className="modal-label">Deposit Amount ₹</label>
                    <input type="number" min="0" value={editModal.depositAmount} onChange={e => setEditModal(m => ({...m, depositAmount: e.target.value}))} />
                  </div>
                  <div>
                    <label className="modal-label">Rental Amount ₹</label>
                    <input type="number" min="0" value={editModal.rentAmount} onChange={e => setEditModal(m => ({...m, rentAmount: e.target.value}))} />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label className="modal-label">Selling Price ₹</label>
                    <input type="number" min="0" value={editModal.sellingPrice} onChange={e => setEditModal(m => ({...m, sellingPrice: e.target.value}))} />
                  </div>
                  <div>
                    <label className="modal-label">MRP ₹</label>
                    <input type="number" min="0" value={editModal.mrp} onChange={e => setEditModal(m => ({...m, mrp: e.target.value}))} />
                  </div>
                </>
              )}
            </div>

            {tenantInfo?.gstRegistered && (
              <div style={{display:'flex',gap:8,marginTop:10}}>
                <div style={{flex:2}}>
                  <label className="modal-label">HSN / SAC Code</label>
                  <input value={editModal.hsnCode || ''} onChange={e => setEditModal(m => ({...m, hsnCode: e.target.value}))} placeholder="HSN / SAC Code (optional)" />
                </div>
                <div style={{flex:1}}>
                  <label className="modal-label">GST Rate</label>
                  <select value={editModal.gstRate ?? ''} onChange={e => setEditModal(m => ({...m, gstRate: e.target.value}))} style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14,background:'#fff',outline:'none',width:'100%'}}>
                    <option value="">None</option>
                    <option value="0">0% (Exempt)</option>
                    <option value="5">5%</option>
                    <option value="12">12%</option>
                    <option value="18">18%</option>
                    <option value="28">28%</option>
                  </select>
                </div>
              </div>
            )}

            <div className="edit-restock-banner" style={{marginTop:'10px', opacity: editModal.trackStock === false ? 0.4 : 1, pointerEvents: editModal.trackStock === false ? 'none' : 'auto'}}>
              <span className="edit-restock-label">Stock Quantity</span>
              <div className="edit-restock-controls">
                <button type="button" className="qty-btn" onClick={() => setEditModal(m => applyEditStockQty(m, Math.max(0, Number(m.stockQty) - 1)))}>−</button>
                <input type="number" min="0" className="edit-stock-input" value={editModal.stockQty}
                  onChange={e => setEditModal(m => applyEditStockQty(m, e.target.value))} />
                <button type="button" className="qty-btn" onClick={() => setEditModal(m => applyEditStockQty(m, Number(m.stockQty) + 1))}>+</button>
              </div>
            </div>
            <label style={{display:'flex',alignItems:'center',gap:8,fontSize:13,color:'#64748B',cursor:'pointer',userSelect:'none',marginTop:4}}>
              <input type="checkbox" checked={editModal.trackStock === false} onChange={e => setEditModal(m => ({...m, trackStock: !e.target.checked}))} style={{width:15,height:15,cursor:'pointer'}} />
              Don't Track Stock
            </label>

            {/* Limited-Time Discount */}
            <div style={{marginTop:12,border:'1.5px solid #e5e7eb',borderRadius:10,padding:'10px 14px',background:'#fafbfc'}}>
              <label style={{display:'flex',alignItems:'center',gap:8,fontSize:13,fontWeight:700,color:'#1E3A5F',cursor:'pointer',userSelect:'none'}}>
                <input type="checkbox" checked={!!editModal.discountEnabled} onChange={e => setEditModal(m => ({...m, discountEnabled: e.target.checked}))} style={{width:15,height:15,cursor:'pointer'}} />
                Limited-Time Discount
              </label>
              {editModal.discountEnabled && (
                <div style={{marginTop:10,display:'flex',flexDirection:'column',gap:8}}>
                  <div style={{display:'flex',gap:8}}>
                    <div style={{flex:1}}>
                      <label className="modal-label">Discount Type</label>
                      <select value={editModal.discountType || 'PERCENT'} onChange={e => setEditModal(m => ({...m, discountType: e.target.value}))} style={{padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:14,background:'#fff',outline:'none',width:'100%'}}>
                        <option value="PERCENT">Percentage (%)</option>
                        <option value="FLAT">Flat Amount (₹)</option>
                      </select>
                    </div>
                    <div style={{flex:1}}>
                      <label className="modal-label">{editModal.discountType === 'FLAT' ? 'Discount Amount ₹' : 'Discount %'}</label>
                      <input type="number" min="0" max={editModal.discountType === 'PERCENT' ? 100 : undefined} value={editModal.discountValue} onChange={e => setEditModal(m => ({...m, discountValue: e.target.value}))} placeholder={editModal.discountType === 'FLAT' ? '50' : '10'} />
                    </div>
                  </div>
                  <div style={{display:'flex',gap:8}}>
                    <div style={{flex:1}}>
                      <label className="modal-label">Start Date &amp; Time (IST)</label>
                      <input type="datetime-local" value={editModal.discountStart || ''} onChange={e => setEditModal(m => ({...m, discountStart: e.target.value}))} style={{width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13}} />
                    </div>
                    <div style={{flex:1}}>
                      <label className="modal-label">End Date &amp; Time (IST)</label>
                      <input type="datetime-local" value={editModal.discountEnd || ''} onChange={e => setEditModal(m => ({...m, discountEnd: e.target.value}))} style={{width:'100%',padding:'8px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13}} />
                    </div>
                  </div>
                  <div style={{fontSize:11,color:'#6b7280'}}>Leave start/end blank for an open-ended discount with no expiry.</div>
                </div>
              )}
            </div>

            <VariantGroupsBuilder
              groups={editModal.variantGroups || []}
              setGroups={updater => setEditModal(m => ({ ...m, variantGroups: typeof updater === 'function' ? updater(m.variantGroups || []) : updater }))}
              combinations={editModal.combinations || []}
              setCombinations={updater => setEditModal(m => ({ ...m, combinations: typeof updater === 'function' ? updater(m.combinations || []) : updater }))}
              baseSku={editModal.sku}
              basePricing={{ purchasePrice: editModal.purchasePrice, sellingPrice: editModal.sellingPrice, mrp: editModal.mrp, stockQty: editModal.stockQty, active: editModal.showToWebsite }}
              quickAdds={(() => {
                const cAttrs = (tenantCategories.find(c => c.name === editModal.category)?.attributes) || [];
                return [
                  { label: 'Colour', name: 'Colour', suggestions: COLOR_PRESETS },
                  ...(cAttrs.some(a => a.name.toLowerCase() === 'size') ? [] : [{ label: 'Size', name: 'Size', suggestions: SIZE_PRESETS }]),
                  ...cAttrs.map(a => ({ label: a.name, name: a.name, suggestions: a.options })),
                ];
              })()}
            />

            <label className="modal-label" style={{marginTop:'12px'}}>Description</label>
            <textarea className="edit-desc-textarea" rows={3}
              placeholder="Product description, material, care instructions..."
              value={editModal.description}
              onChange={e => setEditModal(m => ({...m, description: e.target.value}))} />

            <label className="modal-label" style={{marginTop:'12px'}}>Product Images (up to {maxPhotosForPlan(tenantInfo?.plan)}) <span style={{fontWeight:400,color:'#9ca3af'}}>— {tenantInfo?.plan === 'PRO' ? 'PRO plan' : 'upgrade to PRO for up to 6 photos'}</span></label>
            <div className="edit-img-slots">
              {editModal.imageSlots.map((slot, idx) => (
                <div key={idx} className="edit-img-slot">
                  {slot.preview
                    ? <>
                        <img src={slot.preview} alt={`img${idx+1}`} className="edit-slot-thumb" />
                        <button type="button" className="edit-slot-remove"
                          onClick={() => setEditModal(m => {
                            const s = [...m.imageSlots];
                            s[idx] = { file: null, preview: null, serverUrl: null };
                            return { ...m, imageSlots: s };
                          })}>✕</button>
                      </>
                    : <label className="edit-slot-add">
                        <span>＋</span>
                        <small>Image {idx + 1}</small>
                        <input type="file" accept="image/*" style={{display:'none'}}
                          onChange={e => {
                            const f = e.target.files[0];
                            if (f) setEditModal(m => {
                              const s = [...m.imageSlots];
                              s[idx] = { file: f, preview: URL.createObjectURL(f), serverUrl: null };
                              return { ...m, imageSlots: s };
                            });
                          }} />
                      </label>
                  }
                </div>
              ))}
            </div>

            <label className="edit-featured-toggle" style={{marginTop:'10px'}}>
              <input type="checkbox" checked={editModal.featured}
                onChange={e => setEditModal(m => ({...m, featured: e.target.checked}))} />
              <span>❤ Mark as Favourite</span>
            </label>
            <label className="edit-featured-toggle" style={{marginTop:'8px'}}>
              <input type="checkbox" checked={editModal.showToWebsite ?? false}
                onChange={e => setEditModal(m => ({...m, showToWebsite: e.target.checked}))} />
              <span>🌐 Show on Website</span>
            </label>
            <label className="edit-featured-toggle" style={{marginTop:'8px'}}>
              <input type="checkbox" checked={editModal.festiveOffer ?? false}
                onChange={e => setEditModal(m => ({...m, festiveOffer: e.target.checked}))} />
              <span>🎉 Seasonal / Festive Offer</span>
            </label>
            {tenantInfo?.subdomain === 'gosuas' && (
              <label className="edit-featured-toggle" style={{marginTop:'8px'}}>
                <input type="checkbox" checked={editModal.rentalAvailable ?? false}
                  onChange={e => setEditModal(m => ({...m, rentalAvailable: e.target.checked}))} />
                <span>🔑 Available for Rental</span>
              </label>
            )}

            <div className="modal-actions" style={{marginTop:'18px'}}>
              <button className="modal-cancel" onClick={() => setEditModal(null)}>Cancel</button>
              <button className="modal-print" onClick={saveEdit}>💾 Save Changes</button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ── Label modal (global) ── */}
      {labelModal && (
        <div className="modal-overlay" onClick={() => setLabelModal(null)}>
          <div className="modal-box" onClick={e => e.stopPropagation()}>
            <h3>Print Barcode Label</h3>
            <p className="modal-product-name">{labelModal.product.name}
              {labelModal.product.color ? ` · ${labelModal.product.color}` : ''}
              {labelModal.product.size  ? ` · ${labelModal.product.size}`  : ''}
            </p>
            <label className="modal-label">Sticker Type</label>
            {STICKER_TYPES.map(s => (
              <div key={s.id} className={`sticker-option ${labelModal.stickerType===s.id?'sticker-selected':''}`}
                onClick={() => setLabelModal(m => ({...m, stickerType:s.id}))}>
                <div className="sticker-name">{s.label}</div>
                <div className="sticker-size">{s.size}</div>
                {s.id === 'two-row' && <span className="sticker-suggested">★ Suggested</span>}
              </div>
            ))}
            <label className="modal-label" style={{marginTop:'14px'}}>Quantity</label>
            <input type="number" min="1" max="100" className="modal-qty" value={labelModal.qty}
              onChange={e => setLabelModal(m => ({...m, qty:Math.max(1,Number(e.target.value))}))} />
            <p style={{fontSize:'12px',color:'#666',margin:'12px 0 6px',lineHeight:'1.5',background:'#f8f9fa',padding:'8px 10px',borderRadius:'6px',borderLeft:'3px solid #94a3b8'}}>
              <strong>Print dialog:</strong> set Scale to <strong>100%</strong> (not "Fit to page"), Margins to <strong>None</strong>, and select your thermal printer.
            </p>
            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setLabelModal(null)}>Cancel</button>
              <button className="modal-print" onClick={() => {
                if (labelModal.stickerType === 'four-row' && !confirmFourRowStock()) return;
                printLabels(labelModal.product, labelModal.stickerType, labelModal.qty, tenantInfo?.name);
                setLabelModal(null);
              }}>
                🖨 Print {labelModal.qty} Label{labelModal.qty>1?'s':''}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Toast notifications (global) ── */}
      {toasts.length > 0 && (
        <div className="toast-stack">
          {toasts.map(t => (
            <div key={t.id} className={`toast toast-${t.type}`} onClick={() => dismissToast(t.id)}>
              <span className="toast-icon">{t.type === 'success' ? '✓' : t.type === 'error' ? '✕' : 'ⓘ'}</span>
              <span className="toast-msg">{t.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* ── Generic confirm dialog (global) — replaces window.confirm to match app styling ── */}
      {confirmDialog && (
        <div className="modal-overlay" onClick={() => setConfirmDialog(null)}>
          <div className="modal-box" style={{maxWidth:380}} onClick={e => e.stopPropagation()}>
            <h3>{confirmDialog.title || 'Confirm'}</h3>
            <p style={{color:'#555',fontSize:14,margin:'10px 0 0'}}>{confirmDialog.message}</p>
            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setConfirmDialog(null)}>Cancel</button>
              <button className="modal-danger" onClick={confirmDialog.onConfirm}>{confirmDialog.confirmLabel || 'Delete'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Cancel Order modal (admin) ── */}
      {cancelOrderModal && (
        <div className="modal-overlay" onClick={() => !cancelOrderSubmitting && setCancelOrderModal(null)}>
          <div className="modal-box" style={{maxWidth:420}} onClick={e => e.stopPropagation()}>
            <h3>Cancel Order {cancelOrderModal.order.orderNumber}</h3>
            <p style={{color:'#555',fontSize:14,margin:'10px 0 16px'}}>
              This restores stock for every item on the order{cancelOrderModal.order.financialStatus==='paid' ? ' and initiates a refund' : ''}. This cannot be undone.
            </p>
            <label className="modal-label">Cancellation Reason</label>
            <select value={cancelOrderModal.reason}
              onChange={e => setCancelOrderModal(m => ({...m, reason: e.target.value}))}
              style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',marginBottom:12}}>
              <option value="">— Select reason —</option>
              <option value="CHANGE_OF_MIND">Change of Mind</option>
              <option value="ORDERED_BY_MISTAKE">Ordered by Mistake</option>
              <option value="FOUND_BETTER_PRICE">Found a Better Price</option>
              <option value="DELIVERY_DELAYED">Delivery Taking Too Long</option>
              <option value="ITEM_NOT_NEEDED">Item No Longer Needed</option>
              <option value="OTHER">Other</option>
            </select>
            <label className="modal-label">Remarks (optional)</label>
            <textarea rows={2} style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,resize:'vertical',boxSizing:'border-box',marginBottom:16}}
              placeholder="Additional notes…"
              value={cancelOrderModal.remarks}
              onChange={e => setCancelOrderModal(m => ({...m, remarks: e.target.value}))} />
            <div className="modal-actions">
              <button className="modal-cancel" disabled={cancelOrderSubmitting} onClick={() => setCancelOrderModal(null)}>Back</button>
              <button className="modal-danger" disabled={!cancelOrderModal.reason || cancelOrderSubmitting} onClick={submitCancelOrder}>
                {cancelOrderSubmitting ? 'Cancelling…' : 'Cancel Order'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Optional customer details before generating a POS bill (global) ── */}
      {custModal && (
        <div className="modal-overlay" onClick={() => setCustModal(false)}>
          <div className="modal-box" style={{maxWidth:400}} onClick={e => e.stopPropagation()}>
            <h3>Customer Details <span style={{fontWeight:400,color:'#9ca3af',fontSize:13}}>(optional)</span></h3>
            <label className="modal-label">Mobile Number</label>
            <input placeholder="Optional" value={custMobileInput} autoFocus
              onChange={e => {
                const v = e.target.value.replace(/\D/g,'').slice(0,10);
                setCustMobileInput(v);
                if (v.length === 10) lookupCustomerByMobile(v);
              }} />
            {custLookupFound && <p style={{fontSize:12,color:'#1e7e34',margin:'4px 0 0'}}>✓ Existing customer found — name filled in</p>}
            <label className="modal-label" style={{marginTop:'10px'}}>Name</label>
            <input placeholder="Walk-in Customer" value={custNameInput}
              onChange={e => setCustNameInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && paymentType !== 'SPLIT') { setCustModal(false); generateBill(custNameInput, custMobileInput, paymentType, splitEntries); } }} />

            {/* ── Payment type selector ── */}
            <label className="modal-label" style={{marginTop:'14px'}}>Payment Method</label>
            <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:8}}>
              {['CASH','CARD','QR','SPLIT'].map(m => (
                <button key={m} type="button"
                  onClick={() => { setPaymentType(m); setSplitError(''); if (m !== 'SPLIT') setSplitEntries([{ method: m, amount: '' }]); }}
                  style={{padding:'6px 14px',borderRadius:6,border:'2px solid',cursor:'pointer',fontWeight:600,fontSize:13,
                    borderColor: paymentType===m ? '#4f46e5':'#d1d5db',
                    background: paymentType===m ? '#ede9fe':'#f9fafb',
                    color: paymentType===m ? '#4f46e5':'#374151'}}>
                  {m==='CASH'?'💵 Cash':m==='CARD'?'💳 Card':m==='QR'?'📱 QR':'✂️ Split'}
                </button>
              ))}
            </div>

            {/* ── Split payment breakdown ── */}
            {paymentType === 'SPLIT' && (() => {
              const subtotal = cart.reduce((s, i) => s + Number(i.price) * i.quantity, 0);
              const discount = calcDiscount(subtotal);
              const grandTotal = subtotal - discount;
              const splitSum = splitEntries.reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
              const remaining = Math.round((grandTotal - splitSum) * 100) / 100;
              return (
                <div style={{background:'#f8f7ff',border:'1px solid #e0dcff',borderRadius:8,padding:'12px 14px',marginBottom:8}}>
                  {splitEntries.map((entry, idx) => (
                    <div key={idx} style={{display:'flex',gap:8,alignItems:'center',marginBottom:8}}>
                      <select value={entry.method}
                        onChange={e => setSplitEntries(prev => prev.map((x, i) => i===idx ? {...x, method:e.target.value} : x))}
                        style={{flex:'0 0 100px',padding:'5px 8px',borderRadius:6,border:'1px solid #d1d5db',fontSize:13}}>
                        <option value="CASH">Cash</option>
                        <option value="CARD">Card</option>
                        <option value="QR">QR</option>
                        <option value="UPI">UPI</option>
                      </select>
                      <input type="number" min="0.01" step="0.01" placeholder="Amount"
                        value={entry.amount}
                        onChange={e => setSplitEntries(prev => prev.map((x, i) => i===idx ? {...x, amount:e.target.value} : x))}
                        style={{flex:1,padding:'5px 8px',borderRadius:6,border:'1px solid #d1d5db',fontSize:13}} />
                      {splitEntries.length > 1 && (
                        <button type="button" onClick={() => setSplitEntries(prev => prev.filter((_, i) => i!==idx))}
                          style={{background:'none',border:'none',color:'#ef4444',cursor:'pointer',fontSize:18,lineHeight:1,padding:'0 4px'}}>✕</button>
                      )}
                    </div>
                  ))}
                  <button type="button"
                    onClick={() => setSplitEntries(prev => [...prev, { method: 'CASH', amount: '' }])}
                    style={{fontSize:13,color:'#4f46e5',background:'none',border:'none',cursor:'pointer',padding:'2px 0',fontWeight:600}}>
                    + Add payment row
                  </button>
                  <div style={{display:'flex',justifyContent:'space-between',marginTop:10,paddingTop:8,borderTop:'1px solid #e0dcff',fontSize:13,fontWeight:600}}>
                    <span>Bill total: ₹{grandTotal.toFixed(2)}</span>
                    <span style={{color: remaining===0 ? '#16a34a' : '#dc2626'}}>
                      {remaining===0 ? '✓ Balanced' : remaining > 0 ? `₹${remaining.toFixed(2)} remaining` : `Over by ₹${Math.abs(remaining).toFixed(2)}`}
                    </span>
                  </div>
                  {splitError && <p style={{color:'#dc2626',fontSize:12,margin:'6px 0 0'}}>{splitError}</p>}
                </div>
              );
            })()}

            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setCustModal(false)}>Back</button>
              <button className="modal-print" onClick={() => {
                if (paymentType === 'SPLIT') {
                  const subtotal = cart.reduce((s, i) => s + Number(i.price) * i.quantity, 0);
                  const grandTotal = subtotal - calcDiscount(subtotal);
                  const splitSum = splitEntries.reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
                  if (Math.abs(splitSum - grandTotal) > 0.001) { setSplitError(`Split total ₹${splitSum.toFixed(2)} must equal bill total ₹${grandTotal.toFixed(2)}`); return; }
                  if (splitEntries.some(e => !e.method || !(parseFloat(e.amount) > 0))) { setSplitError('Each payment row needs a method and a positive amount.'); return; }
                  setSplitError('');
                }
                setCustModal(false);
                generateBill(custNameInput, custMobileInput, paymentType, splitEntries);
              }}>
                Generate Bill
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Edit rental (global) — e.g. customer paid only advance at booking, settles rent/deposit later ── */}
      {rentalEditModal && (
        <div className="modal-overlay" onClick={() => setRentalEditModal(null)}>
          <div className="modal-box rental-edit-box" style={{width:680, maxWidth:'92vw'}} onClick={e => e.stopPropagation()}>
            <h3>Edit Rental</h3>
            <p className="modal-product-name">{rentalEditModal.productName}</p>
            {rentalEditError && <p className="error-msg">{rentalEditError}</p>}

            <div className="rental-form-grid">
              <div>
                <label className="modal-label">Booking Date</label>
                <input type="date" value={rentalEditModal.bookingDate}
                  onChange={e => setRentalEditModal(m => ({...m, bookingDate: e.target.value}))} />
              </div>
              <div>
                <label className="modal-label">Event Period (days)</label>
                <input type="number" min="1" value={rentalEditModal.eventPeriodDays}
                  onChange={e => setRentalEditModal(m => ({...m, eventPeriodDays: Math.max(1, Number(e.target.value) || 1)}))} />
              </div>
              <div>
                <label className="modal-label">Quantity</label>
                <input type="number" min="1" value={rentalEditModal.quantity}
                  onChange={e => setRentalEditModal(m => ({...m, quantity: Math.max(1, Number(e.target.value) || 1)}))} />
              </div>
              <div>
                <label className="modal-label">Advance Amount (₹)</label>
                <input type="number" min="0" value={rentalEditModal.advanceAmount}
                  onChange={e => setRentalEditModal(m => ({...m, advanceAmount: e.target.value}))} />
              </div>
              <div>
                <label className="modal-label">Deposit Amount (₹)</label>
                <input type="number" min="0" value={rentalEditModal.depositAmount}
                  onChange={e => setRentalEditModal(m => ({...m, depositAmount: e.target.value}))} />
              </div>
              <div>
                <label className="modal-label">Rent (₹)</label>
                <input type="number" min="0" value={rentalEditModal.rentAmount}
                  onChange={e => setRentalEditModal(m => ({...m, rentAmount: e.target.value}))} />
              </div>
              <div>
                <label className="modal-label">Total (₹)</label>
                <input type="text" disabled value={((Number(rentalEditModal.advanceAmount) || 0) + (Number(rentalEditModal.depositAmount) || 0) + (Number(rentalEditModal.rentAmount) || 0)).toFixed(2)} />
              </div>
              <div>
                <label className="modal-label">Customer Name <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                <input placeholder="Walk-in Customer" value={rentalEditModal.customerName}
                  onChange={e => setRentalEditModal(m => ({...m, customerName: e.target.value}))} />
              </div>
              <div>
                <label className="modal-label">Mobile Number <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
                <input placeholder="Optional" value={rentalEditModal.customerMobile}
                  onChange={e => setRentalEditModal(m => ({...m, customerMobile: e.target.value}))} />
              </div>
            </div>

            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setRentalEditModal(null)}>Cancel</button>
              <button className="modal-print" onClick={saveRentalEdit}>💾 Save Changes</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Return rental (global) — records deposit refund, any damage deduction, and return date ── */}
      {returnModal && (
        <div className="modal-overlay" onClick={() => setReturnModal(null)}>
          <div className="modal-box" style={{maxWidth:420}} onClick={e => e.stopPropagation()}>
            <h3>Return Rental</h3>
            <p className="modal-product-name">{returnModal.productName} <span style={{fontWeight:400,color:'#9ca3af'}}>({returnModal.rentalNo})</span></p>

            <label className="modal-label" style={{marginTop:10}}>Return Date</label>
            <input type="date" value={returnModal.returnDate}
              onChange={e => setReturnModal(m => ({...m, returnDate: e.target.value}))} />

            <label className="modal-label" style={{marginTop:10}}>Damage / Deduction Amount (₹) <span style={{fontWeight:400,color:'#9ca3af'}}>(optional)</span></label>
            <input type="number" min="0" max={returnModal.depositAmount} placeholder="0"
              value={returnModal.deductionAmount}
              onChange={e => setReturnModal(m => ({...m, deductionAmount: e.target.value}))} />

            <label className="modal-label" style={{marginTop:10}}>Notes <span style={{fontWeight:400,color:'#9ca3af'}}>(optional — e.g. scratch on clasp)</span></label>
            <input placeholder="Condition notes" value={returnModal.returnNotes}
              onChange={e => setReturnModal(m => ({...m, returnNotes: e.target.value}))} />

            <div className="cart-total-row" style={{marginTop:14}}>
              <span>Deposit Collected</span>
              <span>₹{returnModal.depositAmount.toFixed(2)}</span>
            </div>
            {Number(returnModal.deductionAmount) > 0 && (
              <div className="cart-total-row cart-subtotal-row">
                <span>Deduction</span>
                <span>− ₹{Number(returnModal.deductionAmount).toFixed(2)}</span>
              </div>
            )}
            <div className="cart-total-row">
              <span>Refund to Customer</span>
              <strong>₹{Math.max(0, returnModal.depositAmount - (Number(returnModal.deductionAmount) || 0)).toFixed(2)}</strong>
            </div>

            <div className="modal-actions">
              <button className="modal-cancel" onClick={() => setReturnModal(null)}>Cancel</button>
              <button className="modal-print" onClick={confirmReturn}>✓ Confirm Return</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Public Shop ────────────────────────────────────────────────
const INDIA_STATES = [
  'Andhra Pradesh','Arunachal Pradesh','Assam','Bihar','Chhattisgarh','Goa','Gujarat',
  'Haryana','Himachal Pradesh','Jharkhand','Karnataka','Kerala','Madhya Pradesh',
  'Maharashtra','Manipur','Meghalaya','Mizoram','Nagaland','Odisha','Punjab','Rajasthan',
  'Sikkim','Tamil Nadu','Telangana','Tripura','Uttar Pradesh','Uttarakhand','West Bengal',
  'Andaman and Nicobar Islands','Chandigarh','Dadra and Nagar Haveli and Daman and Diu',
  'Delhi','Jammu and Kashmir','Ladakh','Lakshadweep','Puducherry',
];

const STATUS_STEPS = ['PENDING','CONFIRMED','SHIPPED','DELIVERED'];
const STATUS_LABELS = { PENDING:'Order Placed', CONFIRMED:'Confirmed', SHIPPED:'Shipped', DELIVERED:'Delivered', CANCELLED:'Cancelled' };
const STATUS_ICONS  = { PENDING:'🕐', CONFIRMED:'✅', SHIPPED:'🚚', DELIVERED:'🎉', CANCELLED:'❌' };

/* ── Festive mandala SVG (purely decorative) ── */
function FestiveMandala() {
  return (
    <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" className="s2-festive-mandala-svg" aria-hidden="true">
      <g transform="translate(50 50)" fill="none">
        <circle r="44" stroke="rgba(255,215,0,0.1)" strokeWidth="0.7" />
        <circle r="34" stroke="rgba(255,215,0,0.14)" strokeWidth="0.7" />
        <circle r="22" stroke="rgba(255,215,0,0.18)" strokeWidth="0.8" />
        <circle r="10" stroke="rgba(255,215,0,0.22)" strokeWidth="0.8" />
        <circle r="4"  fill="rgba(255,215,0,0.28)" />
        {[0,45,90,135,180,225,270,315].map(a => (
          <ellipse key={a} cx="0" cy="-30" rx="4" ry="13"
            transform={`rotate(${a} 0 0)`} fill="rgba(255,215,0,0.18)" />
        ))}
        {[22.5,67.5,112.5,157.5,202.5,247.5,292.5,337.5].map(a => (
          <ellipse key={a} cx="0" cy="-20" rx="2.5" ry="9"
            transform={`rotate(${a} 0 0)`} fill="rgba(255,215,0,0.11)" />
        ))}
        {[0,45,90,135,180,225,270,315].map(a => (
          <ellipse key={`d${a}`} cx="0" cy="-43" rx="2" ry="5"
            transform={`rotate(${a} 0 0)`} fill="rgba(255,215,0,0.12)" />
        ))}
      </g>
    </svg>
  );
}

// A product/variant not tracked for stock (trackStock===false) is sold without a limit — it
// must never show as "Out of Stock" just because stockQty is 0/unset. Mirrors the same
// distinction BillService/PublicShopController already apply server-side when decrementing.
function isOutOfStock(p) {
  return p.trackStock !== false && (p.stockQty ?? 0) <= 0;
}

function ShopApp() {
  const [products, setProducts]   = useState([]);
  const [cart, setCart]           = useState([]);
  const [showCart, setShowCart]   = useState(false);
  const [checkout, setCheckout]   = useState(false);
  const [orderDone, setOrderDone] = useState(null);
  const [orderForm, setOrderForm] = useState({
    name:'', phone:'', houseNo:'', street:'', city:'', pincode:'', state:'', country:'India'
  });
  const [orderError, setOrderError] = useState('');
  const [search, setSearch]         = useState('');
  const [filterCat, setFilterCat]   = useState('');
  const [shopPage, setShopPage]     = useState(1);
  const [shopView, setShopView]     = useState('shop'); // 'shop' | 'track'
  const [trackInput, setTrackInput] = useState('');
  const [trackedOrders, setTrackedOrders] = useState(null);
  const [trackError, setTrackError]       = useState('');
  const [copied, setCopied] = useState(false);
  const [shopTab, setShopTab] = useState('all');  // 'all' | 'new' | 'popular' | 'featured'
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileCatOpen, setMobileCatOpen] = useState(false);
  const [catMenuOpen, setCatMenuOpen] = useState(false); // desktop/tablet Categories dropdown
  const catMenuRef = useRef(null);
  const [detailProduct, setDetailProduct] = useState(null);
  const [detailQty, setDetailQty] = useState(1);
  const [detailImgIdx, setDetailImgIdx] = useState(0);
  const [detailColor, setDetailColor] = useState('');
  const [detailSize, setDetailSize] = useState('');

  const [shopInfo, setShopInfo] = useState({ name: '', logoUrl: null });
  const [shopNotFound, setShopNotFound] = useState(false);
  const [digitalProducts, setDigitalProducts] = useState([]);
  const [pdfBuyModal, setPdfBuyModal] = useState(null); // DigitalProduct being purchased
  const [pdfForm, setPdfForm] = useState({ name: '', email: '', address: '', phone: '' });
  const [pdfPaying, setPdfPaying] = useState(false);
  const [pdfSuccess, setPdfSuccess] = useState(null); // email string after success
  const imgUrls = (p) => (p?.imageUrl || '').split(',').filter(Boolean);
  const imgSrc  = (url) => `${BACKEND}${url}`;
  const shopLogoSrc = shopInfo.logoUrl ? `${BACKEND}${shopInfo.logoUrl}` : '/logo.png';
  const shopName = shopInfo.name || getSubdomain().replace(/[-_]/g,' ').replace(/\b\w/g,c=>c.toUpperCase());

  // ── Offers & Combos (storefront) ──
  const [publicOffers, setPublicOffers] = useState([]);
  const [activeOffer, setActiveOffer]   = useState(null); // offer being viewed as bundle page
  const [comboSelection, setComboSelection] = useState([]); // selected barcodes for CUSTOMER_SELECT
  const [productsLoading, setProductsLoading] = useState(true);

  // ── Customer auth & wishlist ──────────────────────────────────────────────
  // Keyed per-subdomain so a customer session from one shop is never read while
  // viewing another (relevant on localhost, where all tenants share one origin).
  const customerTokenKey = `sc_customer_token_${getSubdomain()}`;
  const [customerToken, setCustomerToken] = useState(() => localStorage.getItem(customerTokenKey));
  const [customer, setCustomer] = useState(null);
  const [wishlistIds, setWishlistIds] = useState(new Set());
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginStep, setLoginStep] = useState('phone');
  const [loginPhone, setLoginPhone] = useState('');
  const [loginOtp, setLoginOtp] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [loginOtpJustSent, setLoginOtpJustSent] = useState(false);
  const [loginDevOtp, setLoginDevOtp] = useState('');
  const [otpCountdown, setOtpCountdown] = useState(0);
  const [pendingWishlistId, setPendingWishlistId] = useState(null);
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const [wishlistProducts, setWishlistProducts] = useState([]);
  const [myOrders, setMyOrders] = useState(null);
  const [myOrdersLoading, setMyOrdersLoading] = useState(false);
  const [myOrdersError, setMyOrdersError] = useState('');
  const [cancelModalOrder, setCancelModalOrder] = useState(null); // the order object being cancelled
  const [cancelReason, setCancelReason] = useState('');
  const [cancelRemarks, setCancelRemarks] = useState('');
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [cancelSuccess, setCancelSuccess] = useState('');

  useEffect(() => {
    const sub = getSubdomain();
    // Stage 1: shop branding loads first so the header/hero renders immediately.
    axios.get(`${API}/public/shop-info?subdomain=${sub}`).then(r => setShopInfo(r.data)).catch(e => { if (e.response?.status === 404) setShopNotFound(true); });
    // Stage 2: products, digital products, and offers load in parallel.
    setProductsLoading(true);
    axios.get(`${API}/public/products?subdomain=${sub}`)
      .then(r => setProducts(r.data))
      .catch(() => {})
      .finally(() => setProductsLoading(false));
    axios.get(`${API}/public/digital/products?subdomain=${sub}`).then(r => setDigitalProducts(r.data)).catch(() => {});
    axios.get(`${API}/public/offers?subdomain=${sub}`).then(r => setPublicOffers(r.data)).catch(() => {});
  }, []);

  // Load customer profile + wishlist when token changes
  useEffect(() => {
    if (!customerToken) { setCustomer(null); setWishlistIds(new Set()); setWishlistProducts([]); return; }
    const auth = { headers: { Authorization: `Bearer ${customerToken}` } };
    axios.get(`${API}/customer/profile`, auth)
      .then(r => setCustomer(r.data))
      .catch(() => { localStorage.removeItem(customerTokenKey); setCustomerToken(null); });
    axios.get(`${API}/customer/wishlist/ids`, auth)
      .then(r => setWishlistIds(new Set(r.data)))
      .catch(() => {});
  }, [customerToken]);

  // Fetch full wishlist products when navigating to wishlist view
  useEffect(() => {
    if (shopView !== 'wishlist' || !customerToken) return;
    const auth = { headers: { Authorization: `Bearer ${customerToken}` } };
    axios.get(`${API}/customer/wishlist`, auth).then(r => setWishlistProducts(r.data)).catch(() => {});
  }, [shopView, customerToken]);

  const loadMyOrders = () => {
    if (!customerToken) return;
    setMyOrdersLoading(true);
    setMyOrdersError('');
    axios.get(`${API}/customer/orders`, customerAuthHeaders())
      .then(r => setMyOrders(r.data))
      .catch(() => setMyOrdersError('Could not load your orders. Please try again.'))
      .finally(() => setMyOrdersLoading(false));
  };

  // Fetch "My Orders" when navigating to that view
  useEffect(() => {
    if (shopView !== 'orders' || !customerToken) return;
    loadMyOrders();
  }, [shopView, customerToken]);

  const openCancelModal = (order) => {
    setCancelModalOrder(order);
    setCancelReason('');
    setCancelRemarks('');
    setCancelError('');
  };

  const submitCancelOrder = async () => {
    if (!cancelReason) return;
    setCancelSubmitting(true);
    setCancelError('');
    try {
      await axios.post(`${API}/customer/orders/${cancelModalOrder.id}/cancel`,
        { reason: cancelReason, remarks: cancelRemarks }, customerAuthHeaders());
      setCancelModalOrder(null);
      setCancelSuccess('Your order has been cancelled.');
      setTimeout(() => setCancelSuccess(''), 5000);
      loadMyOrders();
    } catch (e) {
      setCancelError(e.response?.data?.error || 'Could not cancel this order. Please try again.');
    } finally {
      setCancelSubmitting(false);
    }
  };

  // OTP resend countdown
  useEffect(() => {
    if (otpCountdown <= 0) return;
    const t = setInterval(() => setOtpCountdown(c => { if (c <= 1) { clearInterval(t); return 0; } return c - 1; }), 1000);
    return () => clearInterval(t);
  }, [otpCountdown]);

  const customerAuthHeaders = () => ({ headers: { Authorization: `Bearer ${customerToken}` } });

  const handleSendOtp = async () => {
    if (loginLoading) return; // guard against double-submit (rapid Enter presses, etc.)
    if (!/^\d{10}$/.test(loginPhone)) { setLoginError('Enter a valid 10-digit number.'); return; }
    setLoginLoading(true); setLoginError(''); setLoginOtpJustSent(false); setLoginDevOtp('');
    try {
      await axios.post(`${API}/public/customer-auth/send-otp`, { phone: loginPhone, subdomain: getSubdomain() });
      setLoginStep('otp'); setOtpCountdown(60);
      setLoginOtpJustSent(true);
      setTimeout(() => setLoginOtpJustSent(false), 4000);
      // Local-only testing aid: when WhatsApp isn't actually configured (dev-fallback mode),
      // the backend logs the OTP instead of sending it. On localhost we fetch and auto-fill
      // that same value so the flow can be exercised without digging through backend logs.
      // This 404s (and is silently ignored) once real WhatsApp credentials are set, or in prod.
      if (isLoopbackHost(window.location.hostname)) {
        axios.get(`${API}/public/customer-auth/dev-otp`, { params: { phone: loginPhone } })
          .then(r => { setLoginDevOtp(r.data.otp); setLoginOtp(r.data.otp); })
          .catch(() => {});
      }
    } catch (e) {
      setLoginError(e.response?.data?.error || e.response?.data?.message || 'Could not send the WhatsApp OTP. Please try again.');
    } finally { setLoginLoading(false); }
  };

  const handleVerifyOtp = async () => {
    if (loginLoading) return; // guard against double-submit
    if (!/^\d{6}$/.test(loginOtp)) { setLoginError('Enter the 6-digit OTP.'); return; }
    setLoginLoading(true); setLoginError('');
    try {
      const r = await axios.post(`${API}/public/customer-auth/verify-otp`, { phone: loginPhone, otp: loginOtp, subdomain: getSubdomain() });
      const token = r.data.token;
      localStorage.setItem(customerTokenKey, token);
      setCustomerToken(token);
      setCustomer({ id: r.data.customerId, name: r.data.name, phone: r.data.phone });
      const auth = { headers: { Authorization: `Bearer ${token}` } };
      axios.get(`${API}/customer/wishlist/ids`, auth).then(res => setWishlistIds(new Set(res.data))).catch(() => {});
      if (pendingWishlistId) {
        const pid = pendingWishlistId;
        axios.post(`${API}/customer/wishlist`, { productId: pid }, auth)
          .then(() => setWishlistIds(prev => new Set([...prev, pid])))
          .catch(() => {});
        setPendingWishlistId(null);
      }
      setShowLoginModal(false);
      setLoginStep('phone'); setLoginPhone(''); setLoginOtp(''); setLoginError('');
    } catch (e) {
      setLoginError(e.response?.data?.error || e.response?.data?.message || 'OTP verification failed.');
    } finally { setLoginLoading(false); }
  };

  const handleCustomerLogout = () => {
    localStorage.removeItem(customerTokenKey);
    setCustomerToken(null); setCustomer(null); setWishlistIds(new Set()); setWishlistProducts([]);
    setShowAccountMenu(false);
    if (shopView === 'wishlist') setShopView('shop');
  };

  const toggleWishlist = (productId, e) => {
    if (e) e.stopPropagation();
    if (!customerToken) { setPendingWishlistId(productId); setShowLoginModal(true); return; }
    const isWishlisted = wishlistIds.has(productId);
    setWishlistIds(prev => { const s = new Set(prev); if (isWishlisted) s.delete(productId); else s.add(productId); return s; });
    if (isWishlisted) {
      axios.delete(`${API}/customer/wishlist/${productId}`, customerAuthHeaders())
        .catch(() => setWishlistIds(prev => new Set([...prev, productId])));
    } else {
      axios.post(`${API}/customer/wishlist`, { productId }, customerAuthHeaders())
        .catch(() => setWishlistIds(prev => { const s = new Set(prev); s.delete(productId); return s; }));
    }
  };

  // Close the desktop/tablet Categories dropdown on outside click or Escape.
  useEffect(() => {
    if (!catMenuOpen) return;
    const onDocClick = (e) => { if (catMenuRef.current && !catMenuRef.current.contains(e.target)) setCatMenuOpen(false); };
    const onKeyDown = (e) => { if (e.key === 'Escape') setCatMenuOpen(false); };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [catMenuOpen]);

  // Lock page scroll while the mobile nav drawer is open.
  useEffect(() => {
    document.body.style.overflow = mobileNavOpen ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [mobileNavOpen]);

  const addToCart = (p, selectedColor, selectedSize) => {
    const key = p.barcode + (selectedColor||'') + (selectedSize||'');
    // Full generic attribute selection (e.g. {Pages:'172', Material:'Gold'}), in addition to
    // the legacy selectedColor/selectedSize below which other display code (printed labels,
    // order history before this existed) already reads.
    let selectedAttrs = null;
    if (p.variantAttrs) { try { selectedAttrs = JSON.parse(p.variantAttrs); } catch { selectedAttrs = null; } }
    setCart(prev => {
      const ex = prev.find(i => i.key === key);
      if (ex) return prev.map(i => i.key === key ? { ...i, qty: i.qty + 1 } : i);
      return [...prev, {
        key, barcode: p.barcode, name: p.name, price: p.discountedPrice ?? p.sellingPrice,
        imageUrl: p.imageUrl, qty: 1,
        selectedColor: selectedColor || p.color || '',
        selectedSize: selectedSize || p.size || '',
        selectedAttrs,
      }];
    });
  };

  const updateCartQty = (key, delta) => {
    setCart(prev => prev.map(i => i.key === key ? { ...i, qty: i.qty + delta } : i).filter(i => i.qty > 0));
  };

  const cartTotal = cart.reduce((s, i) => s + Number(i.price) * i.qty, 0);
  const cartCount = cart.length;

  const addComboToCart = (offer, selectedBarcodes) => {
    const key = `combo-${offer.id}-${Date.now()}`;
    const selectedProducts = selectedBarcodes.map(bc => {
      const p = products.find(x => x.barcode === bc);
      return p ? { barcode: bc, name: p.name } : { barcode: bc, name: bc };
    });
    setCart(prev => [...prev, {
      key, isCombo: true, offerId: offer.id, offerName: offer.name,
      price: offer.comboPrice, qty: 1,
      selectedBarcodes, selectedProducts,
      barcode: offer.id, name: `Combo: ${offer.name}`,
      imageUrl: offer.posterUrl,
      selectedColor: '', selectedSize: '',
    }]);
    setActiveOffer(null);
    setComboSelection([]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const placeOrder = async (e) => {
    e.preventDefault();
    if (!orderForm.name.trim()) { setOrderError('Name is required.'); return; }
    if (!/^\d{10}$/.test(orderForm.phone.trim())) { setOrderError('Enter a valid 10-digit mobile number.'); return; }
    if (!orderForm.houseNo.trim() || !orderForm.street.trim() || !orderForm.city.trim() || !orderForm.pincode.trim() || !orderForm.state.trim()) {
      setOrderError('Delivery address is required — please fill in all address fields.');
      return;
    }
    setOrderError('');

    try {
      // Step 1: Create Razorpay order — on the SHOP's own connected Razorpay account, not ours
      const rpRes = await axios.post(`${API}/public/payment/create-order`, { subdomain: getSubdomain(), amount: cartTotal });
      const { razorpayOrderId, amount, keyId } = rpRes.data;

      // Step 2: Load Razorpay script if not already loaded
      await new Promise((resolve) => {
        if (window.Razorpay) { resolve(); return; }
        const s = document.createElement('script');
        s.src = 'https://checkout.razorpay.com/v1/checkout.js';
        s.onload = resolve;
        document.body.appendChild(s);
      });

      // Step 3: Open Razorpay checkout
      const orderPayload = {
        subdomain: getSubdomain(),
        customerName: orderForm.name,
        customerPhone: orderForm.phone,
        houseNo: orderForm.houseNo,
        street: orderForm.street,
        city: orderForm.city,
        pincode: orderForm.pincode,
        state: orderForm.state,
        country: orderForm.country,
        items: cart.filter(i => !i.isCombo).map(i => ({ barcode: i.barcode, quantity: i.qty, selectedColor: i.selectedColor||null, selectedSize: i.selectedSize||null, selectedAttrs: i.selectedAttrs||null })),
        comboItems: cart.filter(i => i.isCombo).map(i => ({
          offerId: i.offerId,
          selectedBarcodes: i.selectedBarcodes,
          quantity: i.qty,
        })),
        // Opportunistic — only present when the customer happens to be logged in at
        // checkout. Guest checkout is unaffected either way. Lets "My Orders" resolve
        // this order by account rather than only by phone match.
        ...(customer?.id ? { customerId: customer.id } : {}),
      };

      new window.Razorpay({
        key: keyId,
        amount,
        currency: 'INR',
        name: shopName,
        description: `Purchase from ${shopName}`,
        image: shopLogoSrc,
        order_id: razorpayOrderId,
        prefill: { name: orderForm.name, contact: orderForm.phone },
        theme: { color: '#7B1D3A' },
        handler: async (rpResponse) => {
          try {
            // Step 4: Verify payment signature
            const verifyRes = await axios.post(`${API}/public/payment/verify`, {
              subdomain: getSubdomain(),
              razorpayOrderId:   rpResponse.razorpay_order_id,
              razorpayPaymentId: rpResponse.razorpay_payment_id,
              razorpaySignature: rpResponse.razorpay_signature,
            });

            if (verifyRes.data.status !== 'success') {
              setOrderError('Payment verification failed. Please contact support.');
              return;
            }

            // Step 5: Save the confirmed order (server re-verifies the signature independently)
            const res = await axios.post(`${API}/public/orders`, {
              ...orderPayload,
              razorpayOrderId:   rpResponse.razorpay_order_id,
              razorpayPaymentId: rpResponse.razorpay_payment_id,
              razorpaySignature: rpResponse.razorpay_signature,
            });
            setOrderDone(res.data);
            setCart([]);
            setCheckout(false);
            setShowCart(false);
          } catch (err) {
            setOrderError(err.response?.data?.error || err.response?.data?.message || 'Order save failed after payment. Contact support with payment ID: ' + rpResponse.razorpay_payment_id);
          }
        },
        modal: {
          ondismiss: () => setOrderError('Payment cancelled. Your order was not placed.'),
        },
      }).open();

    } catch (err) {
      setOrderError(err.response?.data?.error || err.response?.data?.message || 'Could not initiate payment. Please try again.');
    }
  };

  const trackOrder = async (e) => {
    e.preventDefault();
    setTrackError('');
    setTrackedOrders(null);
    if (!trackInput.trim()) { setTrackError('Enter an Order ID or mobile number.'); return; }
    const val = trackInput.trim();
    const isPhone = /^\d{10,}$/.test(val);
    const param = isPhone ? `phone=${val}` : `orderId=${encodeURIComponent(val)}`;
    try {
      const res = await axios.get(`${API}/public/orders/track?${param}&subdomain=${getSubdomain()}`);
      const data = Array.isArray(res.data) ? res.data : [res.data];
      setTrackedOrders(data);
    } catch {
      setTrackError('No order found. Please check the Order ID or mobile number.');
    }
  };

  const copyOrderId = (id) => {
    navigator.clipboard.writeText(id);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const formatAddress = (o) =>
    [o.houseNo, o.street, o.city, o.pincode, o.state, o.country].filter(Boolean).join(', ');

  const cats = [...new Set(products.map(p => p.category).filter(Boolean))].sort();
  const filtered = products.filter(p => {
    const s = search.toLowerCase();
    return (!search || p.name?.toLowerCase().includes(s) || p.category?.toLowerCase().includes(s))
      && (!filterCat || p.category === filterCat);
  });
  const now = Date.now();
  const tabFiltered = (() => {
    const base = [...products].filter(p => Boolean(p.active !== false));
    if (shopTab === 'new') {
      return base
        .filter(p => p.createdAt && (now - new Date(p.createdAt).getTime()) < 60 * 24 * 60 * 60 * 1000)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    if (shopTab === 'popular') {
      return base
        .filter(p => (p.soldCount || 0) > 0)
        .sort((a, b) => (b.soldCount || 0) - (a.soldCount || 0));
    }
    if (shopTab === 'featured') {
      return base.filter(p => p.featured === true);
    }
    return null; // 'all' — use filtered (cat + search)
  })();

  // Collapse colour-variant siblings into one card — the product detail page
  // already lets the customer switch colour/size via its own picker, so the
  // grid must not list each colour as a separate product.
  // Note: the public products API (unlike the authenticated admin one) does not
  // expose `sku`, so siblings are grouped by name+category instead of base SKU —
  // every colour/size variant created together always shares the same name and
  // category (see createProduct in the admin form), so this is a safe match key.
  const dedupeColorFamilies = (list) => {
    const seen = new Set();
    const result = [];
    for (const p of list) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const siblings = list.filter(x => x.category === p.category && x.name === p.name);
      if (siblings.length > 1) {
        siblings.forEach(s => seen.add(s.id));
        result.push([...siblings].sort((a, b) => {
          // Prefer an in-stock sibling as the card's representative so the merged
          // card isn't wrongly shown/disabled as sold-out when other variants aren't.
          const aOos = (a.stockQty ?? 0) <= 0, bOos = (b.stockQty ?? 0) <= 0;
          if (aOos !== bOos) return aOos ? 1 : -1;
          return variantLabel(a).localeCompare(variantLabel(b));
        })[0]);
        continue;
      }
      result.push(p);
    }
    return result;
  };

  const displaySource = dedupeColorFamilies(shopTab === 'all' ? filtered : (tabFiltered || []));
  const SHOP_PAGE_SIZE = 10;
  const shopTotalPages = Math.ceil(displaySource.length / SHOP_PAGE_SIZE);
  const shopPageSafe   = Math.min(shopPage, Math.max(1, shopTotalPages));
  const pagedProducts  = displaySource.slice((shopPageSafe - 1) * SHOP_PAGE_SIZE, shopPageSafe * SHOP_PAGE_SIZE);

  useEffect(() => { setShopPage(1); }, [filterCat, search, shopTab]);

  /* ── Shop not found ── */
  if (shopNotFound) {
    const sub = getSubdomain();
    return (
      <div style={{minHeight:'100vh',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',background:'#f8fafc',padding:'40px 20px',textAlign:'center'}}>
        <div style={{fontSize:48,marginBottom:16}}>🏪</div>
        <h1 style={{fontSize:24,fontWeight:700,color:'#1e293b',marginBottom:8}}>Shop not found</h1>
        <p style={{color:'#64748b',fontSize:15,maxWidth:360}}>
          The shop <strong>{sub}</strong> hasn't been registered yet.
          Visit <a href="https://theshopclaude.com" style={{color:'#2563eb'}}>theshopclaude.com</a> to create your store.
        </p>
      </div>
    );
  }

  /* ── Bundle / Offer page ── */
  if (activeOffer) {
    const offer = activeOffer;
    const isFixed   = offer.offerType === 'FIXED_COMBO';
    const required  = offer.requiredQty || 0;
    const eligible  = offer.eligibleProducts || [];
    const selected  = comboSelection.length;
    const canAdd    = isFixed || selected === required;
    const remaining = Math.max(0, required - selected);

    // Group eligible products by category (look up in products list)
    const getCat = (ep) => {
      const p = products.find(x => x.id === ep.productId);
      return (p && p.category) ? p.category : 'Other';
    };
    const cats = [...new Set(eligible.map(getCat))];

    const getQtySelected = (barcode) => comboSelection.filter(b => b === barcode).length;

    const increment = (barcode) => {
      if (isFixed) return;
      if (selected >= required) return;
      if (!offer.allowRepeat && getQtySelected(barcode) >= 1) return;
      setComboSelection(prev => [...prev, barcode]);
    };

    const decrement = (barcode) => {
      if (isFixed) return;
      setComboSelection(prev => {
        const idx = prev.lastIndexOf(barcode);
        if (idx < 0) return prev;
        return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      });
    };

    const handleAddToCart = () => {
      const barcodes = isFixed
        ? eligible.flatMap(ep => Array(ep.quantity || 1).fill(ep.barcode))
        : comboSelection;
      addComboToCart(offer, barcodes);
      setShowCart(true);
    };

    const posterSrc = offer.posterUrl ? `${BACKEND}${offer.posterUrl}` : null;

    return (
      <>
        <div className="s2-bundle-page">
          {/* Header */}
          <header className="s2-header" style={{position:'sticky',top:0,zIndex:100}}>
            <div className="s2-header-inner">
              <img src={shopLogoSrc} className="s2-logo" alt={shopName}
                onClick={() => { setActiveOffer(null); setComboSelection([]); window.scrollTo(0,0); }}
                style={{cursor:'pointer'}}
                onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src='/logo.png';}} />
              <button className="s2-back-btn" onClick={() => { setActiveOffer(null); setComboSelection([]); window.scrollTo({top:0,behavior:'smooth'}); }}>← Back</button>
              <button className="s2-cart-icon" onClick={() => setShowCart(true)}>
                🛍️ {cartCount > 0 && <span className="s2-cart-badge">{cartCount}</span>}
              </button>
            </div>
          </header>

          {/* Promotional banner */}
          <div className={`s2-bundle-banner s2-bundle-banner-festive${posterSrc ? ' s2-bundle-banner-has-poster' : ''}`}>
            <div className="s2-festive-bg" aria-hidden="true"/>
            {posterSrc && <img src={posterSrc} alt={offer.name} className="s2-bundle-banner-poster" />}
            <div className="s2-bundle-banner-info">
              <div className="s2-bundle-banner-tag">🎁 Special Offer</div>
              <h1 className="s2-bundle-banner-title">{offer.name}</h1>
              {offer.description && <p className="s2-bundle-banner-desc">{offer.description}</p>}
              <div className="s2-bundle-banner-meta">
                <span className="s2-bundle-banner-price">₹{Number(offer.comboPrice).toFixed(0)}</span>
                {!isFixed && <span className="s2-bundle-banner-choose">Choose any {required} product{required>1?'s':''}</span>}
                {isFixed  && <span className="s2-bundle-banner-choose">{eligible.length}-product combo</span>}
              </div>
              {(offer.endDateTime) && (
                <div className="s2-bundle-banner-validity">
                  Valid until {new Date(offer.endDateTime).toLocaleDateString('en-IN', {day:'numeric',month:'short',year:'numeric'})}
                </div>
              )}
            </div>
          </div>

          {/* Body: products + summary */}
          <div className="s2-bundle-body">
            {/* ── Product list ── */}
            <div className="s2-bundle-products">
              {!isFixed && (
                <div className="s2-bundle-progress-row">
                  <div className="s2-bundle-progress-track">
                    <div className="s2-bundle-progress-fill" style={{width:`${Math.min(100,(selected/required)*100)}%`}} />
                  </div>
                  <span className="s2-bundle-progress-label">
                    {selected === required ? '✓ Selection complete' : `${selected} of ${required} selected — ${remaining} more to go`}
                  </span>
                </div>
              )}

              {cats.map(cat => {
                const catProds = eligible.filter(ep => getCat(ep) === cat);
                return (
                  <div key={cat} className="s2-bundle-cat-group">
                    {cats.length > 1 && <div className="s2-bundle-cat-title">{cat}</div>}
                    <div className="s2-bundle-product-grid">
                      {catProds.map(ep => {
                        const imgSrc0 = ep.imageUrl ? `${BACKEND}${ep.imageUrl.split(',')[0]}` : null;
                        const qty = getQtySelected(ep.barcode);
                        const stockOk = ep.trackStock === false || (ep.stockQty || 0) > 0;
                        const canInc = !isFixed && selected < required && (offer.allowRepeat || qty === 0) && stockOk;
                        const canDec = !isFixed && qty > 0;
                        const isSelected = isFixed ? true : qty > 0;
                        const fixedQty = isFixed ? (ep.quantity || 1) : null;

                        return (
                          <div key={ep.productId}
                            className={`s2-bundle-product-card${isSelected && !isFixed ? ' s2-bundle-product-selected' : ''}${!stockOk ? ' s2-bundle-product-oos' : ''}`}>
                            <div className="s2-bundle-product-img">
                              {imgSrc0
                                ? <img src={imgSrc0} alt={ep.productName} />
                                : <span className="s2-bundle-product-img-ph">💎</span>}
                              {!stockOk && <div className="s2-bundle-oos-badge">Out of stock</div>}
                            </div>
                            <div className="s2-bundle-product-info">
                              <div className="s2-bundle-product-name">{ep.productName}</div>
                              {ep.sku && <div className="s2-bundle-product-sku">{ep.sku}</div>}
                              <div className="s2-bundle-product-price">₹{Number(ep.sellingPrice||0).toFixed(0)}</div>
                            </div>
                            {isFixed ? (
                              <div className="s2-bundle-fixed-qty">×{fixedQty}</div>
                            ) : (
                              <div className="s2-bundle-qty-row">
                                <button className="s2-bundle-qty-btn" disabled={!canDec} onClick={() => decrement(ep.barcode)}>−</button>
                                <span className="s2-bundle-qty-count">{qty}</span>
                                <button className="s2-bundle-qty-btn" disabled={!canInc} onClick={() => increment(ep.barcode)}>+</button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* ── Sticky summary panel ── */}
            <div className="s2-bundle-summary">
              <div className="s2-bundle-summary-title">Your Combo</div>

              {!isFixed && (
                <div className="s2-bundle-summary-progress">
                  <div className="s2-bundle-summary-counts">
                    <span className="s2-bundle-summary-sel">{selected}</span>
                    <span className="s2-bundle-summary-sep"> / </span>
                    <span className="s2-bundle-summary-req">{required}</span>
                    <span className="s2-bundle-summary-lbl"> selected</span>
                  </div>
                  <div className="s2-bundle-sum-track">
                    <div className="s2-bundle-sum-fill" style={{width:`${Math.min(100,(selected/required)*100)}%`}} />
                  </div>
                  {remaining > 0 && <div className="s2-bundle-summary-hint">Pick {remaining} more item{remaining>1?'s':''}</div>}
                  {remaining === 0 && <div className="s2-bundle-summary-ready">✓ Ready to add!</div>}
                </div>
              )}

              {/* Selected items */}
              <div className="s2-bundle-summary-items">
                {(() => {
                  const items = isFixed
                    ? eligible.map(ep => ({ barcode: ep.barcode, name: ep.productName, qty: ep.quantity || 1 }))
                    : Object.entries(
                        comboSelection.reduce((acc, bc) => { acc[bc] = (acc[bc]||0)+1; return acc; }, {})
                      ).map(([bc, q]) => {
                        const ep = eligible.find(x => x.barcode === bc);
                        return { barcode: bc, name: ep ? ep.productName : bc, qty: q };
                      });
                  if (items.length === 0) return <div className="s2-bundle-summary-empty">No items selected yet</div>;
                  return items.map(item => (
                    <div key={item.barcode} className="s2-bundle-summary-item">
                      <span className="s2-bundle-summary-item-name">{item.name}</span>
                      <span className="s2-bundle-summary-item-qty">×{item.qty}</span>
                    </div>
                  ));
                })()}
              </div>

              <div className="s2-bundle-summary-price">
                <span>Combo Price</span>
                <strong>₹{Number(offer.comboPrice).toFixed(0)}</strong>
              </div>

              <button className="s2-bundle-add-btn" disabled={!canAdd} onClick={handleAddToCart}>
                {canAdd ? '🛍️ Add Combo to Cart' : `Select ${remaining} more item${remaining>1?'s':''}`}
              </button>
            </div>
          </div>
        </div>

        {/* Cart Drawer */}
        {showCart && (
          <div className="s2-overlay" onClick={() => setShowCart(false)}>
            <div className="s2-drawer" onClick={e => e.stopPropagation()}>
              <div className="s2-drawer-hdr">
                <h3>Your Cart ({cartCount})</h3>
                <button className="s2-drawer-close" onClick={() => setShowCart(false)}>✕</button>
              </div>
              {cart.length === 0
                ? <div className="s2-cart-empty">Your cart is empty<br/><small>Add some items to get started!</small></div>
                : <>
                    <div className="s2-cart-items">
                      {cart.map(i => (
                        <div key={i.key} className={`s2-cart-row ${i.isCombo?'s2-cart-combo-row':''}`}>
                          {i.isCombo
                            ? <div className="s2-cart-thumb-ph" style={{background:'#eff6ff',fontSize:20}}>🎁</div>
                            : i.imageUrl
                              ? <img src={imgSrc(i.imageUrl.split(',')[0])} alt={i.name} className="s2-cart-thumb" />
                              : <div className="s2-cart-thumb-ph">💎</div>}
                          <div className="s2-cart-info">
                            <div className="s2-cart-name">{i.name}</div>
                            {i.isCombo && i.selectedProducts && (
                              <div style={{fontSize:11,color:'#6b7280',lineHeight:1.4,marginTop:2}}>
                                {i.selectedProducts.map(sp => sp.name).join(', ')}
                              </div>
                            )}
                            {!i.isCombo && (i.selectedColor || i.selectedSize) && (
                              <div className="s2-cart-variant">
                                {i.selectedColor && (
                                  <span className="s2-cart-color-dot"
                                    style={{background: COLOR_CSS[i.selectedColor] || '#ccc',
                                      border: i.selectedColor==='White'?'1px solid #ddd':'none'}} />
                                )}
                                {[i.selectedColor, i.selectedSize].filter(Boolean).join(' · ')}
                              </div>
                            )}
                            <div className="s2-cart-price-each">₹{Number(i.price).toFixed(2)}</div>
                          </div>
                          <div className="s2-qty-wrap">
                            <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, -1)}>−</button>
                            <span className="s2-qty-num">{i.qty}</span>
                            <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, 1)}>+</button>
                          </div>
                          <div className="s2-cart-line">₹{(Number(i.price) * i.qty).toFixed(2)}</div>
                        </div>
                      ))}
                    </div>
                    <div className="s2-cart-footer">
                      <div className="s2-cart-subtotal"><span>Subtotal</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
                      <button className="s2-checkout-btn" onClick={() => { setShowCart(false); setCheckout(true); }}>
                        Proceed to Checkout →
                      </button>
                    </div>
                  </>
              }
            </div>
          </div>
        )}

        {/* Checkout Modal */}
        {checkout && (
          <div className="s2-overlay s2-center-overlay" onClick={() => setCheckout(false)}>
            <div className="s2-checkout-modal" onClick={e => e.stopPropagation()}>
              <div className="s2-drawer-hdr">
                <h3>Checkout</h3>
                <button className="s2-drawer-close" onClick={() => setCheckout(false)}>✕</button>
              </div>
              <form onSubmit={placeOrder} className="s2-checkout-form">
                <div className="s2-form-group">
                  <label>Full Name *</label>
                  <input placeholder="Your full name" value={orderForm.name} onChange={e => setOrderForm({...orderForm, name: e.target.value})} />
                </div>
                <div className="s2-form-group">
                  <label>Phone Number *</label>
                  <input type="tel" inputMode="numeric" maxLength={10} placeholder="10-digit mobile number"
                    value={orderForm.phone}
                    onChange={e => setOrderForm({...orderForm, phone: e.target.value.replace(/\D/g, '').slice(0, 10)})} />
                </div>
                <div className="s2-addr-section">
                  <div className="s2-addr-title">Delivery Address *</div>
                  <input placeholder="House / Flat / Building No. *" value={orderForm.houseNo} onChange={e => setOrderForm({...orderForm, houseNo: e.target.value})} required />
                  <input placeholder="Street / Area / Locality *" value={orderForm.street} onChange={e => setOrderForm({...orderForm, street: e.target.value})} required />
                  <div className="s2-form-row">
                    <input placeholder="City *" value={orderForm.city} onChange={e => setOrderForm({...orderForm, city: e.target.value})} required />
                    <input placeholder="PIN Code *" value={orderForm.pincode} onChange={e => setOrderForm({...orderForm, pincode: e.target.value})} required />
                  </div>
                  <select value={orderForm.state} onChange={e => setOrderForm({...orderForm, state: e.target.value})} required>
                    <option value="">Select State *</option>
                    {INDIA_STATES.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                <div className="s2-order-summary">
                  <div className="s2-summary-title">Order Summary</div>
                  {cart.map(i => (
                    <div key={i.barcode} className="s2-summary-row">
                      <span>{i.name} × {i.qty}</span><span>₹{(Number(i.price)*i.qty).toFixed(2)}</span>
                    </div>
                  ))}
                  <div className="s2-summary-total"><span>Total</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
                </div>
                {orderError && <p className="s2-form-error">{orderError}</p>}
                <button type="submit" className="s2-place-btn">Place Order</button>
              </form>
            </div>
          </div>
        )}
      </>
    );
  }

  /* ── Product detail screen ── */
  if (detailProduct) {
    const dp = detailProduct;
    const dpUrls = imgUrls(dp);
    // Group all colour-variant siblings (same name + category — the public API doesn't
    // expose `sku`, so unlike the admin side this can't group by base SKU; see
    // dedupeColorFamilies above) so we can render them as a single product with a colour picker.
    // One entry PER DISTINCT COLOUR, not per row — a Colour+Size product has multiple rows per
    // colour (one per size), and without this dedupe the picker rendered a duplicate chip per
    // size (e.g. "Red" appearing twice for Red/S and Red/M). When more than one row shares a
    // colour, prefer the one matching the currently-selected size, so switching colour doesn't
    // silently also change the selected size when that size exists in the new colour too.
    const colorFamily = (() => {
      const raw = products.filter(p => p.category === dp.category && p.name === dp.name && p.color);
      if (raw.length <= 1) return [];
      const byColor = {};
      raw.forEach(p => {
        const existing = byColor[p.color];
        if (!existing || (detailSize && p.size === detailSize && existing.size !== detailSize)) {
          byColor[p.color] = p;
        }
      });
      return Object.entries(byColor).map(([color, product]) => ({ color, product }));
    })();
    const hasColorFamily = colorFamily.length > 1;

    // Aggregate size options across all siblings with the same name + category.
    // If the colour family is active, only look at siblings with the same colour as dp.
    const sizeSiblings = products.filter(p =>
      p.category === dp.category &&
      p.name === dp.name &&
      (!hasColorFamily || p.color === dp.color)
    );
    // Build { size, product } pairs; preserve insertion order, deduplicate sizes
    const sizeFamily = (() => {
      const seen = new Set();
      const result = [];
      for (const sib of sizeSiblings) {
        for (const s of (sib.size || '').split(',').map(x => x.trim()).filter(Boolean)) {
          if (!seen.has(s)) { seen.add(s); result.push({ size: s, product: sib }); }
        }
      }
      return result;
    })();
    const hasSizeFamily = sizeFamily.length > 0;
    // Exclude colour siblings from "You May Also Like" since they're shown in the colour picker above.
    // Other similar products are also deduped by colour family so each shows once.
    const similar = dedupeColorFamilies(
      products.filter(p => p.category === dp.category && p.id !== dp.id && !(hasColorFamily && p.name === dp.name))
    ).slice(0, 8);
    return (
      <>
        <div className="s2-detail-page">
        {/* Header */}
        <header className="s2-header" style={{position:'sticky',top:0,zIndex:100}}>
          <div className="s2-header-inner">
            <img src={shopLogoSrc} className="s2-logo" alt={shopName} onClick={() => setDetailProduct(null)} style={{cursor:'pointer'}} onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src='/logo.png';}} />
            <button className="s2-back-btn" onClick={() => { setDetailProduct(null); window.scrollTo({top:0,behavior:'smooth'}); }}>← Back</button>
            <div style={{display:'flex',alignItems:'center',gap:8}}>
              {customer ? (
                <button className="s2-icon-btn" title="Wishlist" onClick={() => { setDetailProduct(null); setShopView('wishlist'); window.scrollTo({top:0}); }} style={{fontSize:18}}>
                  {wishlistIds.has(dp.id) ? '❤️' : '🤍'}
                </button>
              ) : (
                <button className="s2-icon-btn" title="Login" onClick={() => setShowLoginModal(true)} style={{fontSize:18}}>👤</button>
              )}
              <button className="s2-cart-icon" onClick={() => setShowCart(true)}>
                🛍️ {cartCount > 0 && <span className="s2-cart-badge">{cartCount}</span>}
              </button>
            </div>
          </div>
        </header>

        <div className="s2-detail-wrap">
          {/* Left: image gallery */}
          <div className="s2-detail-gallery">
            <div className="s2-detail-main-img">
              {dpUrls.length > 0
                ? <img src={imgSrc(dpUrls[detailImgIdx])} alt={dp.name} />
                : <div className="s2-detail-placeholder">💎</div>
              }
              {isOutOfStock(dp) && <div className="s2-detail-soldout-badge">Sold Out</div>}
            </div>
            {dpUrls.length > 1 && (
              <div className="s2-detail-thumbs">
                {dpUrls.map((url, i) => (
                  <img key={i} src={imgSrc(url)} alt={`view ${i+1}`}
                    className={`s2-detail-thumb ${i === detailImgIdx ? 's2-thumb-active' : ''}`}
                    onClick={() => setDetailImgIdx(i)} />
                ))}
              </div>
            )}
          </div>

          {/* Right: product info */}
          <div className="s2-detail-info">
            <div className="s2-detail-cat">{dp.category}{dp.subcategory ? ` · ${dp.subcategory}` : ''}</div>
            <h1 className="s2-detail-name">{dp.name}</h1>
            {dp.discountedPrice != null ? (
              <div style={{display:'flex',alignItems:'baseline',gap:10,flexWrap:'wrap'}}>
                <div className="s2-detail-price">₹{Number(dp.discountedPrice).toFixed(2)}</div>
                <div style={{fontSize:16,color:'#9ca3af',textDecoration:'line-through'}}>₹{Number(dp.sellingPrice).toFixed(2)}</div>
                <div style={{fontSize:12,background:'#fef3c7',color:'#b45309',padding:'2px 10px',borderRadius:99,fontWeight:700}}>{dp.discountLabel}</div>
              </div>
            ) : (
              <div className="s2-detail-price">₹{Number(dp.sellingPrice).toFixed(2)}</div>
            )}

            {(hasColorFamily || dp.color) && (
              <div className="s2-detail-attr-block">
                <div className="s2-attr-lbl">Colour</div>
                <div className="s2-detail-color-chips">
                  {hasColorFamily ? colorFamily.map(({ color: c, product: variant }) => {
                    const isOos = isOutOfStock(variant) || variant.active === false;
                    return (
                      <button key={c} disabled={isOos}
                        className={`s2-color-chip ${c === dp.color ? 's2-color-chip-on' : ''} ${isOos ? 's2-color-chip-oos' : ''}`}
                        onClick={() => {
                          if (isOos) return;
                          setDetailProduct(variant);
                          setDetailQty(1);
                          setDetailImgIdx(0);
                          setDetailColor(c);
                          // Keep detailSize in sync with whatever size this colour's row
                          // actually has — otherwise it can go stale (e.g. staying "S" after
                          // switching to a colour that only has "M"), which would then send
                          // the wrong selectedSize to the cart even though stock/price (keyed
                          // off the row's own id/barcode) stay correct either way.
                          setDetailSize(variant.size?.split(',')[0]?.trim() || '');
                        }}>
                        <span className="s2-color-dot"
                          style={{background: COLOR_CSS[c] || '#ccc', border: c === 'White' ? '1px solid #ddd' : 'none'}} />
                        {c}
                        {isOos && <span style={{fontSize:'0.72em',marginLeft:3,opacity:0.65}}>(Out)</span>}
                      </button>
                    );
                  }) : dp.color.split(',').filter(Boolean).map(c => c.trim()).map(c => (
                    <button key={c}
                      className={`s2-color-chip ${detailColor === c ? 's2-color-chip-on' : ''}`}
                      onClick={() => setDetailColor(detailColor === c ? '' : c)}>
                      <span className="s2-color-dot"
                        style={{background: COLOR_CSS[c] || '#ccc', border: c === 'White' ? '1px solid #ddd' : 'none'}} />
                      {c}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {hasSizeFamily && (
              <div className="s2-detail-attr-block">
                <div className="s2-attr-lbl">Size</div>
                <div className="s2-detail-size-chips">
                  {sizeFamily.map(({ size: s, product: sibP }) => {
                    const isSelected = detailSize === s;
                    const isOos = isOutOfStock(sibP) || sibP.active === false;
                    return (
                      <button key={s} disabled={isOos}
                        className={`s2-size-chip ${isSelected ? 's2-size-chip-on' : ''} ${isOos ? 's2-size-chip-oos' : ''}`}
                        onClick={() => {
                          if (isOos) return;
                          if (sibP.id !== dp.id) {
                            setDetailProduct(sibP);
                            setDetailQty(1);
                            setDetailImgIdx(0);
                          }
                          setDetailSize(s);
                        }}>
                        {s}
                        {isOos && <span style={{fontSize:'0.72em',marginLeft:3,opacity:0.65}}>(Out)</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Generic variant attributes beyond Colour/Size — Pages, Material, Weight,
                Storage, or any business-specific attribute. Same family (category+name,
                since the public API doesn't expose sku) and same live-swap mechanism as
                Colour/Size above: clicking a value swaps detailProduct to that sibling row,
                so price/MRP/discount/SKU-for-display/image/stock update together. */}
            {(() => {
              const family = products.filter(p => p.category === dp.category && p.name === dp.name);
              const parseAttrs = (p) => { try { return p.variantAttrs ? JSON.parse(p.variantAttrs) : {}; } catch { return {}; } };
              const reserved = new Set(['colour', 'color', 'size']);
              const attrNames = [...new Set(family.flatMap(p => Object.keys(parseAttrs(p)).filter(k => !reserved.has(k.trim().toLowerCase()))))];
              if (attrNames.length === 0) return null;
              return attrNames.map(attrName => {
                const valueToProduct = {};
                family.forEach(p => {
                  const attrs = parseAttrs(p);
                  const val = attrs[attrName];
                  if (val && !(val in valueToProduct)) valueToProduct[val] = p;
                });
                const values = Object.keys(valueToProduct);
                if (values.length === 0) return null;
                return (
                  <div className="s2-detail-attr-block" key={attrName}>
                    <div className="s2-attr-lbl">{attrName}</div>
                    <div className="s2-detail-size-chips">
                      {values.map(val => {
                        const variant = valueToProduct[val];
                        const isSelected = variant.id === dp.id;
                        const isOos = isOutOfStock(variant) || variant.active === false;
                        return (
                          <button key={val} disabled={isOos}
                            className={`s2-size-chip ${isSelected ? 's2-size-chip-on' : ''} ${isOos ? 's2-size-chip-oos' : ''}`}
                            onClick={() => { if (!isOos && variant.id !== dp.id) { setDetailProduct(variant); setDetailQty(1); setDetailImgIdx(0); } }}>
                            {val}
                            {isOos && <span style={{fontSize:'0.72em',marginLeft:3,opacity:0.65}}>(Out)</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              });
            })()}

            {dp.description && (
              <div className="s2-detail-desc">
                <div className="s2-detail-desc-title">Description</div>
                <p className="s2-detail-desc-text">{dp.description}</p>
              </div>
            )}

            {!isOutOfStock(dp) ? (
              <>
                <div className="s2-detail-qty-row">
                  <span className="s2-attr-lbl">Quantity</span>
                  <div className="s2-detail-qty">
                    <button onClick={() => setDetailQty(q => Math.max(1, q - 1))}>−</button>
                    <span>{detailQty}</span>
                    <button onClick={() => setDetailQty(q => Math.min(dp.stockQty, q + 1))}>+</button>
                  </div>
                </div>
                <button className="s2-detail-atc" onClick={() => {
                  for (let i = 0; i < detailQty; i++) addToCart(dp, detailColor, detailSize);
                  setDetailProduct(null);
                  setShowCart(true);
                }}>🛍️ Add to Cart</button>
                <div style={{display:'flex',gap:10}}>
                  <button className="s2-detail-buy" style={{flex:1}} onClick={() => {
                    for (let i = 0; i < detailQty; i++) addToCart(dp, detailColor, detailSize);
                    setDetailProduct(null);
                    setCheckout(true);
                  }}>Buy Now</button>
                  <button className={'s2-detail-wl-btn' + (wishlistIds.has(dp.id) ? ' s2-detail-wl-active' : '')}
                    title={wishlistIds.has(dp.id) ? 'Remove from Wishlist' : 'Add to Wishlist'}
                    onClick={e => toggleWishlist(dp.id, e)}>
                    {wishlistIds.has(dp.id) ? '❤️' : '🤍'}
                  </button>
                </div>
              </>
            ) : (
              <div className="s2-detail-oos">Currently Out of Stock</div>
            )}
          </div>
        </div>

        {/* Similar products */}
        {similar.length > 0 && (
          <div className="s2-similar-section">
            <h3 className="s2-similar-title">You May Also Like</h3>
            <div className="s2-similar-row">
              {similar.map(p => {
                const sUrls = imgUrls(p);
                return (
                  <div key={p.id} className={`s2-similar-card ${isOutOfStock(p) ? 's2-card-soldout' : ''}`}
                    onClick={() => { setDetailProduct(p); setDetailQty(1); setDetailImgIdx(0); setDetailColor(p.color?.split(',')[0]?.trim()||''); setDetailSize(p.size?.split(',')[0]?.trim()||''); window.scrollTo({top:0,behavior:'smooth'}); }}>
                    <div className="s2-similar-img-wrap">
                      {sUrls.length > 0
                        ? <img src={imgSrc(sUrls[0])} alt={p.name} />
                        : <div className="s2-similar-placeholder">💎</div>
                      }
                      {isOutOfStock(p) && <div className="s2-sold-ribbon">Sold Out</div>}
                    </div>
                    <div className="s2-similar-name">{p.name}</div>
                    <div className={`s2-similar-price ${isOutOfStock(p) ? 's2-price-soldout' : ''}`}>₹{Number(p.sellingPrice).toFixed(2)}</div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

      </div>

      {/* Cart Drawer */}
      {showCart && (
        <div className="s2-overlay" onClick={() => setShowCart(false)}>
          <div className="s2-drawer" onClick={e => e.stopPropagation()}>
            <div className="s2-drawer-hdr">
              <h3>Your Cart ({cartCount})</h3>
              <button className="s2-drawer-close" onClick={() => setShowCart(false)}>✕</button>
            </div>
            {cart.length === 0
              ? <div className="s2-cart-empty">Your cart is empty<br/><small>Add some items to get started!</small></div>
              : <>
                  <div className="s2-cart-items">
                    {cart.map(i => (
                      <div key={i.key} className={`s2-cart-row ${i.isCombo?'s2-cart-combo-row':''}`}>
                        {i.isCombo
                          ? <div className="s2-cart-thumb-ph" style={{background:'#eff6ff',fontSize:20}}>🎁</div>
                          : i.imageUrl
                            ? <img src={imgSrc(i.imageUrl.split(',')[0])} alt={i.name} className="s2-cart-thumb" />
                            : <div className="s2-cart-thumb-ph">💎</div>}
                        <div className="s2-cart-info">
                          <div className="s2-cart-name">{i.name}</div>
                          {i.isCombo && i.selectedProducts && (
                            <div style={{fontSize:11,color:'#6b7280',lineHeight:1.4,marginTop:2}}>
                              {i.selectedProducts.map(sp => sp.name).join(', ')}
                            </div>
                          )}
                          {!i.isCombo && (i.selectedColor || i.selectedSize) && (
                            <div className="s2-cart-variant">
                              {i.selectedColor && (
                                <span className="s2-cart-color-dot"
                                  style={{background: COLOR_CSS[i.selectedColor] || '#ccc',
                                    border: i.selectedColor==='White'?'1px solid #ddd':'none'}} />
                              )}
                              {[i.selectedColor, i.selectedSize].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          <div className="s2-cart-price-each">₹{Number(i.price).toFixed(2)}</div>
                        </div>
                        <div className="s2-qty-wrap">
                          <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, -1)}>−</button>
                          <span className="s2-qty-num">{i.qty}</span>
                          <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, 1)}>+</button>
                        </div>
                        <div className="s2-cart-line">₹{(Number(i.price) * i.qty).toFixed(2)}</div>
                      </div>
                    ))}
                  </div>
                  <div className="s2-cart-footer">
                    <div className="s2-cart-subtotal"><span>Subtotal</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
                    <button className="s2-checkout-btn" onClick={() => { setShowCart(false); setCheckout(true); }}>
                      Proceed to Checkout →
                    </button>
                  </div>
                </>
            }
          </div>
        </div>
      )}

      {/* Checkout Modal */}
      {checkout && (
        <div className="s2-overlay s2-center-overlay" onClick={() => setCheckout(false)}>
          <div className="s2-checkout-modal" onClick={e => e.stopPropagation()}>
            <div className="s2-drawer-hdr">
              <h3>Checkout</h3>
              <button className="s2-drawer-close" onClick={() => setCheckout(false)}>✕</button>
            </div>
            <form onSubmit={placeOrder} className="s2-checkout-form">
              <div className="s2-form-group">
                <label>Full Name *</label>
                <input placeholder="Your full name" value={orderForm.name} onChange={e => setOrderForm({...orderForm, name: e.target.value})} />
              </div>
              <div className="s2-form-group">
                <label>Phone Number *</label>
                <input type="tel" inputMode="numeric" maxLength={10} placeholder="10-digit mobile number"
                  value={orderForm.phone}
                  onChange={e => setOrderForm({...orderForm, phone: e.target.value.replace(/\D/g, '').slice(0, 10)})} />
              </div>
              <div className="s2-addr-section">
                <div className="s2-addr-title">Delivery Address *</div>
                <input placeholder="House / Flat / Building No. *" value={orderForm.houseNo} onChange={e => setOrderForm({...orderForm, houseNo: e.target.value})} required />
                <input placeholder="Street / Area / Locality *" value={orderForm.street} onChange={e => setOrderForm({...orderForm, street: e.target.value})} required />
                <div className="s2-form-row">
                  <input placeholder="City *" value={orderForm.city} onChange={e => setOrderForm({...orderForm, city: e.target.value})} required />
                  <input placeholder="PIN Code *" value={orderForm.pincode} onChange={e => setOrderForm({...orderForm, pincode: e.target.value})} required />
                </div>
                <select value={orderForm.state} onChange={e => setOrderForm({...orderForm, state: e.target.value})} required>
                  <option value="">Select State *</option>
                  {INDIA_STATES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div className="s2-order-summary">
                <div className="s2-summary-title">Order Summary</div>
                {cart.map(i => (
                  <div key={i.barcode} className="s2-summary-row">
                    <span>{i.name} × {i.qty}</span><span>₹{(Number(i.price)*i.qty).toFixed(2)}</span>
                  </div>
                ))}
                <div className="s2-summary-total"><span>Total</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
              </div>
              {orderError && <p className="s2-form-error">{orderError}</p>}
              <button type="submit" className="s2-place-btn">Place Order</button>
            </form>
          </div>
        </div>
      )}
    </>
  );
  }

  /* ── Order success screen ── */
  if (orderDone) return (
    <div className="s2-success-page">
      <div className="s2-success-card">
        <div className="s2-success-check">✓</div>
        <h2 className="s2-success-h2">Order Placed Successfully!</h2>
        <div className="s2-orderid-box">
          <div className="s2-orderid-lbl">Your Order ID</div>
          <div className="s2-orderid-val">{orderDone.orderNo}</div>
          <button className="s2-copy-btn" onClick={() => copyOrderId(orderDone.orderNo)}>
            {copied ? '✓ Copied!' : '📋 Copy'}
          </button>
        </div>
        <p className="s2-success-msg">
          Save your Order ID to track status anytime.<br/>
          We'll call you on <strong>{orderDone.customerPhone}</strong> to confirm.
        </p>
        <button className="s2-track-btn" onClick={() => { setOrderDone(null); setShopView('track'); setTrackInput(orderDone.orderNo); }}>
          📦 Track This Order
        </button>
        <button className="s2-back-btn" onClick={() => setOrderDone(null)}>← Continue Shopping</button>
      </div>
    </div>
  );

  // Shared order-card renderer — used by both the (unauthenticated, read-only) Track
  // Order page and the (authenticated) My Orders page, so they never drift apart.
  const renderOrderCard = (order, { showCancel } = {}) => {
    const stepIdx = STATUS_STEPS.indexOf(order.status);
    const addr = formatAddress(order);
    return (
      <div key={order.id} className="s2-track-card">
        <div className="s2-track-card-hdr">
          <div>
            <div className="s2-track-order-no">{order.orderNo}</div>
            <div className="s2-track-date">{order.createdAt ? new Date(order.createdAt).toLocaleString('en-IN') : ''}</div>
          </div>
          <span className={`s2-status-badge s2-status-${order.status?.toLowerCase()}`}>
            {STATUS_ICONS[order.status]} {STATUS_LABELS[order.status] || order.status}
          </span>
        </div>
        {order.status !== 'CANCELLED' && (
          <div className="s2-track-steps">
            {STATUS_STEPS.map((s, i) => (
              <React.Fragment key={s}>
                <div className="s2-step">
                  <div className={`s2-step-dot ${i <= stepIdx ? 's2-step-done' : ''}`}>{i < stepIdx ? '✓' : i === stepIdx ? '●' : ''}</div>
                  <div className={`s2-step-lbl ${i <= stepIdx ? 's2-step-done' : ''}`}>{STATUS_LABELS[s]}</div>
                </div>
                {i < STATUS_STEPS.length - 1 && <div className={`s2-step-line ${i < stepIdx ? 's2-step-done' : ''}`} />}
              </React.Fragment>
            ))}
          </div>
        )}
        {order.status === 'CANCELLED' && (
          <div className="s2-track-cancel-info">
            <div><b>Reason:</b> {formatCancelReason(order.cancellationReason)}</div>
            {order.cancellationRemarks && <div><b>Remarks:</b> {order.cancellationRemarks}</div>}
            {order.cancelledAt && <div><b>Cancelled on:</b> {new Date(order.cancelledAt).toLocaleString('en-IN')}</div>}
            {order.refundStatus && (
              <div>
                <b>Refund:</b>{' '}
                <span className={`s2-refund-badge s2-refund-${order.refundStatus.toLowerCase()}`}>{order.refundStatus}</span>
                {order.refundAmount != null && <> — ₹{Number(order.refundAmount).toFixed(2)}</>}
              </div>
            )}
          </div>
        )}
        <div className="s2-track-items">
          {(order.items || []).map((item, idx) => (
            <div key={idx} className="s2-track-item"><span>{item.productName} × {item.quantity}</span><span>₹{Number(item.lineTotal).toFixed(2)}</span></div>
          ))}
          <div className="s2-track-total"><span>Total</span><strong>₹{Number(order.totalAmount).toFixed(2)}</strong></div>
        </div>
        {addr && <div className="s2-track-addr"><b>Delivery:</b> {addr}</div>}
        {showCancel && order.cancellable && (
          <button className="s2-cancel-order-btn" onClick={() => openCancelModal(order)}>Cancel Order</button>
        )}
      </div>
    );
  };

  return (
    <div className="s2-app">

      {/* ── Announcement bar ── */}
      <div className="s2-announce">
        ✦ Free delivery on orders above ₹999 &nbsp;·&nbsp; {shopName} &nbsp;·&nbsp; Secure & trusted ✦
      </div>

      {/* ── Top header ── */}
      <header className="s2-header">
        <div className="s2-header-inner">
          <button type="button" className="s2-hamburger" aria-label="Open menu" aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen(o => !o)}>
            <span/><span/><span/>
          </button>
          <div className="s2-brand">
            <img src={shopLogoSrc} alt={shopName} className="s2-logo" onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src='/logo.png';}} />
            <div className="s2-brand-text">
              <span className="s2-brand-name">{shopName}</span>
            </div>
          </div>
          <nav className="s2-nav">
            <button className={`s2-nav-link ${!filterCat&&shopView==='shop'?'s2-nav-active':''}`}
              onClick={() => { setShopView('shop'); setFilterCat(''); setSearch(''); }}>HOME</button>
            <div className="s2-nav-dd" ref={catMenuRef}>
              <button type="button" className={`s2-nav-link s2-nav-dd-trigger ${filterCat && shopView==='shop' ? 's2-nav-active' : ''}`}
                aria-haspopup="true" aria-expanded={catMenuOpen} onClick={() => setCatMenuOpen(o => !o)}>
                CATEGORIES <span className={`s2-nav-caret ${catMenuOpen ? 'open' : ''}`}>▾</span>
              </button>
              {catMenuOpen && (
                <div className="s2-nav-dd-panel" role="menu">
                  {cats.length === 0 && <div className="s2-nav-dd-empty">No categories yet</div>}
                  {cats.map(c => (
                    <button key={c} type="button" role="menuitem"
                      className={`s2-nav-dd-item ${filterCat===c && shopView==='shop' ? 's2-nav-dd-item-active' : ''}`}
                      onClick={() => { setShopView('shop'); setFilterCat(c); setCatMenuOpen(false); }}>
                      {c}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {publicOffers.length > 0 && (
              <button className="s2-nav-link s2-nav-offer" onClick={() => {
                setShopView('shop');
                setTimeout(() => document.getElementById('s2-offers')?.scrollIntoView({ behavior: 'smooth' }), 0);
              }}>🎁 OFFER ZONE</button>
            )}
          </nav>
          <span className="s2-powered-nav">Powered by <b>theshopclaude</b></span>
          <div className="s2-header-actions">
            <button className="s2-icon-btn" title="Search" aria-label="Search" onClick={() => document.getElementById('s2-search-input')?.focus()}>
              🔍
            </button>
            <button
              className={`s2-icon-btn ${shopView==='track'?'s2-icon-active':''}`}
              title="Track Order"
              aria-label="Track Order"
              onClick={() => { setShopView(shopView==='track'?'shop':'track'); setTrackedOrders(null); setTrackError(''); setTrackInput(''); }}
            >
              📦
            </button>
            {customer ? (
              <div className="s2-account-wrap" style={{position:'relative'}}>
                <button className="s2-icon-btn" title="Wishlist" aria-label="Wishlist"
                  onClick={() => { setShopView('wishlist'); window.scrollTo({top:0,behavior:'smooth'}); }}>
                  <span className="s2-wl-heart-icon">{wishlistIds.size > 0 ? '❤️' : '🤍'}</span>
                  {wishlistIds.size > 0 && <span className="s2-cart-count" style={{background:'#e11d48'}}>{wishlistIds.size}</span>}
                </button>
                <button className="s2-icon-btn s2-account-btn" title="My Account" aria-label="My Account"
                  onClick={() => setShowAccountMenu(v => !v)}>
                  👤
                </button>
                {showAccountMenu && (
                  <div className="s2-account-menu" onClick={() => setShowAccountMenu(false)}>
                    <div className="s2-account-menu-phone">+91 {customer.phone}</div>
                    {customer.name && <div className="s2-account-menu-name">{customer.name}</div>}
                    <button className="s2-account-menu-item" onClick={() => { setShopView('orders'); window.scrollTo({top:0,behavior:'smooth'}); }}>📦 My Orders</button>
                    <button className="s2-account-menu-item" onClick={() => { setShopView('wishlist'); window.scrollTo({top:0,behavior:'smooth'}); }}>🤍 My Wishlist</button>
                    <button className="s2-account-menu-item s2-account-menu-logout" onClick={handleCustomerLogout}>Logout</button>
                  </div>
                )}
              </div>
            ) : (
              <button className="s2-icon-btn" title="Login" aria-label="Login"
                onClick={() => { setShowLoginModal(true); setLoginStep('phone'); setLoginError(''); }}>
                👤
              </button>
            )}
            <button className="s2-cart-icon-btn" title="Cart" aria-label="Cart" onClick={() => setShowCart(true)}>
              🛒
              {cartCount > 0 && <span className="s2-cart-count">{cartCount}</span>}
            </button>
          </div>
        </div>
        {shopView === 'shop' && (
          <div className="s2-search-bar">
            <input id="s2-search-input" className="s2-search-input" placeholder="Search products…"
              value={search} onChange={e => setSearch(e.target.value)} />
          </div>
        )}

        {/* ── Mobile nav drawer ── */}
        {mobileNavOpen && <div className="s2-mobile-overlay" onClick={() => setMobileNavOpen(false)} />}
        <nav className={`s2-mobile-drawer ${mobileNavOpen ? 'open' : ''}`} aria-hidden={!mobileNavOpen}>
          <button type="button" className="s2-mobile-link"
            onClick={() => { setShopView('shop'); setFilterCat(''); setSearch(''); setMobileNavOpen(false); }}>
            Home
          </button>
          <button type="button" className="s2-mobile-accordion-trigger" aria-expanded={mobileCatOpen}
            onClick={() => setMobileCatOpen(o => !o)}>
            Categories <span className={`s2-nav-caret ${mobileCatOpen ? 'open' : ''}`}>▾</span>
          </button>
          <div className={`s2-mobile-accordion-panel ${mobileCatOpen ? 'open' : ''}`}>
            {cats.map(c => (
              <button key={c} type="button"
                className={`s2-mobile-sublink ${filterCat===c && shopView==='shop' ? 's2-mobile-link-active' : ''}`}
                onClick={() => { setShopView('shop'); setFilterCat(c); setMobileNavOpen(false); }}>
                {c}
              </button>
            ))}
            {cats.length === 0 && <div className="s2-mobile-sublink s2-nav-dd-empty">No categories yet</div>}
          </div>
          {publicOffers.length > 0 && (
            <button type="button" className="s2-mobile-link s2-mobile-offer" onClick={() => {
              setShopView('shop'); setMobileNavOpen(false);
              setTimeout(() => document.getElementById('s2-offers')?.scrollIntoView({ behavior: 'smooth' }), 0);
            }}>
              🎁 Offer Zone
            </button>
          )}
          <button type="button" className="s2-mobile-link"
            onClick={() => { setShopView(shopView==='track'?'shop':'track'); setTrackedOrders(null); setTrackError(''); setTrackInput(''); setMobileNavOpen(false); }}>
            📦 Track Order
          </button>
          <div className="s2-mobile-powered">Powered by <b>theshopclaude</b></div>
        </nav>
      </header>

      {/* ── My Wishlist page ── */}
      {shopView === 'wishlist' && (
        <main className="s2-main">
          <div className="s2-wishlist-page">
            <div className="s2-wishlist-header">
              <h2 className="s2-wishlist-title">My Wishlist</h2>
              <button className="s2-wl-back-btn" onClick={() => setShopView('shop')}>← Continue Shopping</button>
            </div>
            {!customer ? (
              <div className="s2-wl-empty">
                <div className="s2-wl-empty-icon">🔐</div>
                <p>Please log in to view your wishlist.</p>
                <button className="s2-wl-login-btn" onClick={() => setShowLoginModal(true)}>Login</button>
              </div>
            ) : wishlistProducts.length === 0 ? (
              <div className="s2-wl-empty">
                <div className="s2-wl-empty-icon">🤍</div>
                <p>You haven't added any products to your wishlist yet.</p>
                <button className="s2-wl-login-btn" onClick={() => setShopView('shop')}>Browse Products →</button>
              </div>
            ) : (
              <div className="s2-wl-grid">
                {wishlistProducts.map(p => {
                  const urls = imgUrls(p);
                  return (
                    <div key={p.id} className="s2-wl-card">
                      <div className="s2-wl-card-img" onClick={() => { setDetailProduct(p); setDetailQty(1); setDetailImgIdx(0); setDetailColor(p.color?.split(',')[0]?.trim()||''); setDetailSize(p.size?.split(',')[0]?.trim()||''); window.scrollTo({top:0,behavior:'smooth'}); }}>
                        {urls.length > 0
                          ? <img src={imgSrc(urls[0])} alt={p.name} />
                          : <div className="s2-wl-card-placeholder">💎</div>}
                        {isOutOfStock(p) && <div className="s2-sold-ribbon">Sold Out</div>}
                      </div>
                      <div className="s2-wl-card-body">
                        <div className="s2-wl-card-cat">{p.category}</div>
                        <div className="s2-wl-card-name">{p.name}</div>
                        <div className="s2-wl-card-price">
                          ₹{Number(p.discountedPrice ?? p.sellingPrice).toFixed(2)}
                          {p.discountedPrice && <span className="s2-wl-card-orig">₹{Number(p.sellingPrice).toFixed(0)}</span>}
                        </div>
                        <div className="s2-wl-card-actions">
                          {!isOutOfStock(p) ? (
                            <button className="s2-wl-atc-btn" onClick={() => { addToCart(p); setShowCart(true); }}>Add to Cart</button>
                          ) : (
                            <span className="s2-wl-oos">Out of Stock</span>
                          )}
                          <button className="s2-wl-remove-btn" onClick={e => { toggleWishlist(p.id, e); setWishlistProducts(prev => prev.filter(x => x.id !== p.id)); }}>
                            Remove
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </main>
      )}

      {/* ── Track Order page ── */}
      {shopView === 'track' && (
        <main className="s2-main">
          <div className="s2-track-page">
            <h2 className="s2-track-title">Track Your Order</h2>
            <p className="s2-track-sub">Enter your Order ID or the mobile number you used while ordering.</p>
            <form className="s2-track-form" onSubmit={trackOrder}>
              <input className="s2-track-input"
                placeholder="e.g. WEB-XXXXXXXX-XXXX or XXXXXXX943"
                value={trackInput} onChange={e => setTrackInput(e.target.value)} />
              <button type="submit" className="s2-track-submit">Track Order</button>
            </form>
            {trackError && <p className="s2-track-error">{trackError}</p>}
            {trackedOrders && trackedOrders.map(order => renderOrderCard(order))}
          </div>
        </main>
      )}

      {shopView === 'orders' && (
        <main className="s2-main">
          <div className="s2-track-page">
            <h2 className="s2-track-title">My Orders</h2>
            {!customerToken ? (
              <div className="s2-wl-empty">
                <div className="s2-wl-empty-icon">📦</div>
                <p>Sign in to see your orders.</p>
                <button className="s2-wl-login-btn" onClick={() => setShowLoginModal(true)}>Sign In</button>
              </div>
            ) : (
              <>
                {cancelSuccess && <p className="s2-form-success">{cancelSuccess}</p>}
                {myOrdersError && <p className="s2-track-error">{myOrdersError}</p>}
                {myOrdersLoading && <p className="s2-track-sub">Loading your orders…</p>}
                {!myOrdersLoading && myOrders && myOrders.length === 0 && (
                  <p className="s2-track-sub">You haven't placed any orders yet.</p>
                )}
                {myOrders && myOrders.map(order => renderOrderCard(order, { showCancel: true }))}
              </>
            )}
          </div>
        </main>
      )}

      {/* ── Cancel Order confirmation modal ── */}
      {cancelModalOrder && (
        <div className="modal-overlay" onClick={() => !cancelSubmitting && setCancelModalOrder(null)}>
          <div className="modal-box" style={{maxWidth:420}} onClick={e => e.stopPropagation()}>
            <h3>Cancel Order {cancelModalOrder.orderNo}</h3>
            <p style={{color:'#555',fontSize:14,margin:'10px 0 16px'}}>
              Are you sure you want to cancel this order? This cannot be undone — if you paid online, a refund will be initiated automatically.
            </p>
            <label className="modal-label">Reason for cancellation</label>
            <select value={cancelReason} onChange={e => setCancelReason(e.target.value)}
              style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,background:'#fff',marginBottom:12}}>
              <option value="">— Select reason —</option>
              <option value="CHANGE_OF_MIND">Change of Mind</option>
              <option value="ORDERED_BY_MISTAKE">Ordered by Mistake</option>
              <option value="FOUND_BETTER_PRICE">Found a Better Price</option>
              <option value="DELIVERY_DELAYED">Delivery Taking Too Long</option>
              <option value="ITEM_NOT_NEEDED">Item No Longer Needed</option>
              <option value="OTHER">Other</option>
            </select>
            <label className="modal-label">Remarks (optional)</label>
            <textarea rows={2} style={{width:'100%',padding:'9px 10px',border:'1.5px solid #e5e7eb',borderRadius:8,fontSize:13,resize:'vertical',boxSizing:'border-box',marginBottom:12}}
              placeholder="Anything else you'd like us to know…"
              value={cancelRemarks} onChange={e => setCancelRemarks(e.target.value)} />
            {cancelError && <p className="s2-form-error" style={{marginBottom:12}}>{cancelError}</p>}
            <div className="modal-actions">
              <button className="modal-cancel" disabled={cancelSubmitting} onClick={() => setCancelModalOrder(null)}>Back</button>
              <button className="modal-danger" disabled={!cancelReason || cancelSubmitting} onClick={submitCancelOrder}>
                {cancelSubmitting ? 'Cancelling…' : 'Yes, Cancel My Order'}
              </button>
            </div>
          </div>
        </div>
      )}

      {shopView === 'shop' && (<>
        {/* ── Hero banner ── */}
        {(() => {
          const bannerImg = shopInfo.bannerUrl ? `${BACKEND}${shopInfo.bannerUrl}` : null;
          return (
            <section className={`s2-hero${bannerImg ? ' s2-hero-photo' : ''}`} style={bannerImg ? {
              backgroundImage: `url(${bannerImg})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
            } : {}}>
              <div className="s2-hero-overlay" style={bannerImg ? {background:'rgba(0,0,0,0.45)'} : {}}>
                <div className="s2-hero-content">
                  <p className="s2-hero-sub">Welcome to {shopName}</p>
                  <h1 className="s2-hero-title">{shopName}</h1>
                  <p className="s2-hero-tag">Shop the best — only at {shopName}</p>
                  <button className="s2-hero-btn" onClick={() => setFilterCat('')}>Shop All</button>
                </div>
              </div>
            </section>
          );
        })()}

        {/* ── Offers & Combos section ── */}
        {publicOffers.length > 0 && (
          <div className="s2-offers-festive-wrap" id="s2-offers">
            <div className="s2-festive-bg" aria-hidden="true"/>
            <section className="s2-offers-section">
            <div className="s2-section-hdr" style={{padding:'0 0 8px'}}>
              <h2 className="s2-section-title" style={{margin:0}}>🎁 Offers &amp; Combos</h2>
            </div>
            <div className="s2-offers-grid">
              {publicOffers.map(offer => {
                const posterSrc = offer.posterUrl ? `${BACKEND}${offer.posterUrl}` : null;
                const eligCount = (offer.eligibleProducts||[]).length;
                const openCombo = () => {
                  setActiveOffer(offer);
                  setComboSelection(offer.offerType === 'FIXED_COMBO'
                    ? (offer.eligibleProducts||[]).flatMap(ep => Array(ep.quantity||1).fill(ep.barcode))
                    : []);
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                };
                return (
                  <div key={offer.id} className="s2-offer-card" onClick={openCombo}>
                    {posterSrc
                      ? <img src={posterSrc} alt={offer.name} className="s2-offer-poster" loading="lazy" />
                      : <div className="s2-offer-poster-ph">🎁</div>}
                    <div className="s2-offer-body">
                      <div className="s2-offer-title">{offer.name}</div>
                      {offer.description && <div className="s2-offer-desc">{offer.description}</div>}
                      <div style={{display:'flex',alignItems:'center',gap:10,marginTop:8,flexWrap:'wrap'}}>
                        <span className="s2-offer-price">₹{Number(offer.comboPrice).toFixed(0)}</span>
                        {offer.offerType === 'CUSTOMER_SELECT' && (
                          <span style={{fontSize:12,color:'#6b7280'}}>Choose {offer.requiredQty} from {eligCount} products</span>
                        )}
                        {offer.offerType === 'FIXED_COMBO' && (
                          <span style={{fontSize:12,color:'#6b7280'}}>{eligCount} item combo</span>
                        )}
                      </div>
                      <button className="s2-offer-btn">
                        {offer.offerType === 'FIXED_COMBO' ? 'Add Combo to Cart' : 'Build Your Combo →'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            </section>
          </div>
        )}

        {/* ── Products section ── */}
        <main className="s2-main">
          <div className="s2-section-hdr">
            <h2 className="s2-section-title">
              {filterCat ? filterCat : search ? `Results for "${search}"` : 'All Products'}
            </h2>
            {(filterCat || search) && (
              <button className="s2-view-all" onClick={() => { setFilterCat(''); setSearch(''); }}>View all →</button>
            )}
          </div>

          {productsLoading
            ? <div className="s2-grid">{Array.from({length:6}).map((_,i) => <div key={i} className="s2-card-skeleton"/>)}</div>
            : displaySource.length === 0
            ? <div className="s2-empty">
                No products found.{' '}
                <button className="s2-empty-link" onClick={() => { setFilterCat(''); setSearch(''); setShopPage(1); }}>Browse all →</button>
              </div>
            : <>
                <div className="s2-grid">
                  {pagedProducts.map((p, pIdx) => {
                    const urls = imgUrls(p);
                    const isNew = p.createdAt && (now - new Date(p.createdAt).getTime()) < 60 * 24 * 60 * 60 * 1000;
                    // Cards that stand in for a colour family must let the customer pick a
                    // colour before adding — open the detail page's colour picker instead
                    // of silently adding whichever variant happens to represent the card.
                    // Any sibling — colour, size, or any other variant attribute — means the
                    // customer must pick a specific combination before adding, so quick-add
                    // opens the detail page's picker instead of silently adding whichever row
                    // happens to represent the card.
                    const hasColorSiblings = products.some(x => x.id !== p.id && x.category === p.category && x.name === p.name);
                    const openDetail = () => { setDetailProduct(p); setDetailQty(1); setDetailImgIdx(0); setDetailColor(p.color?.split(',')[0]?.trim()||''); setDetailSize(p.size?.split(',')[0]?.trim()||''); window.scrollTo({top:0,behavior:'smooth'}); };
                    return (
                    <div key={p.id} className={`s2-card ${isOutOfStock(p) ? 's2-card-soldout' : ''}`}
                      onClick={openDetail}>
                      <div className="s2-card-img-wrap">
                        {isOutOfStock(p) && <div className="s2-sold-ribbon">Sold Out</div>}
                        {p.festiveOffer && !isOutOfStock(p) && <div className="s2-new-badge" style={{background:'#dc2626'}}>🎉 Sale</div>}
                        {!p.festiveOffer && isNew && !isOutOfStock(p) && <div className="s2-new-badge">NEW</div>}
                        {p.featured && <div className="s2-fav-badge">❤</div>}
                        <button className={`s2-wl-btn ${wishlistIds.has(p.id) ? 's2-wl-btn-active' : ''}`}
                          title={wishlistIds.has(p.id) ? 'Remove from Wishlist' : 'Save to Wishlist'}
                          onClick={e => toggleWishlist(p.id, e)}>
                          {wishlistIds.has(p.id) ? '❤️' : '🤍'}
                        </button>
                        {urls.length > 0
                          ? <img src={imgSrc(urls[0])} alt={p.name} className="s2-card-img"
                              loading={pIdx < 4 ? 'eager' : 'lazy'}
                              onError={e => { e.currentTarget.style.display='none'; e.currentTarget.nextElementSibling.style.display='flex'; }} />
                          : null}
                        <div className="s2-card-placeholder" style={{display: urls.length > 0 ? 'none' : 'flex'}}><span>💎</span></div>
                        {!isOutOfStock(p)
                          ? <button className="s2-quick-add" onClick={e => { e.stopPropagation(); if (hasColorSiblings) openDetail(); else addToCart(p); }}>{hasColorSiblings ? 'Select Variant' : 'Add to Cart'}</button>
                          : <div className="s2-out-of-stock">Out of Stock</div>
                        }
                      </div>
                      <div className="s2-card-body">
                        <div className="s2-card-cat">{p.category}</div>
                        <div className="s2-card-name">{p.name}</div>
                        {p.description && <div className="s2-card-desc" style={{fontSize:11,color:'#6b7280',lineHeight:1.4,margin:'2px 0 4px',display:'-webkit-box',WebkitLineClamp:2,WebkitBoxOrient:'vertical',overflow:'hidden'}}>{p.description}</div>}
                        {variantLabel(p) && <div className="s2-card-meta">{variantLabel(p)}</div>}
                        <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
                          <div className={`s2-card-price ${isOutOfStock(p) ? 's2-price-soldout' : ''}`}>
                            ₹{Number(p.discountedPrice ?? p.sellingPrice).toFixed(2)}
                          </div>
                          {p.discountedPrice != null ? (
                            <>
                              <div style={{fontSize:11,color:'#9ca3af',textDecoration:'line-through'}}>₹{Number(p.sellingPrice).toFixed(0)}</div>
                              <div style={{fontSize:10,background:'#fef3c7',color:'#b45309',padding:'1px 6px',borderRadius:99,fontWeight:700}}>{p.discountLabel}</div>
                            </>
                          ) : p.mrp && Number(p.mrp) > Number(p.sellingPrice) && (
                            <>
                              <div style={{fontSize:11,color:'#9ca3af',textDecoration:'line-through'}}>₹{Number(p.mrp).toFixed(0)}</div>
                              <div style={{fontSize:10,background:'#dcfce7',color:'#15803d',padding:'1px 6px',borderRadius:99,fontWeight:700}}>
                                {Math.round((Number(p.mrp)-Number(p.sellingPrice))/Number(p.mrp)*100)}% off
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    );
                  })}
                </div>

                {shopTotalPages > 1 && (
                  <div className="s2-pagination">
                    <button className="s2-pg-btn" disabled={shopPageSafe === 1}
                      onClick={() => { setShopPage(shopPageSafe - 1); window.scrollTo({top:0,behavior:'smooth'}); }}>
                      ← Prev
                    </button>
                    {Array.from({length: shopTotalPages}, (_, i) => i + 1).map(n => (
                      <button key={n}
                        className={`s2-pg-btn ${n === shopPageSafe ? 's2-pg-active' : ''}`}
                        onClick={() => { setShopPage(n); window.scrollTo({top:0,behavior:'smooth'}); }}>
                        {n}
                      </button>
                    ))}
                    <button className="s2-pg-btn" disabled={shopPageSafe === shopTotalPages}
                      onClick={() => { setShopPage(shopPageSafe + 1); window.scrollTo({top:0,behavior:'smooth'}); }}>
                      Next →
                    </button>
                    <span className="s2-pg-info">
                      Showing {(shopPageSafe-1)*SHOP_PAGE_SIZE+1}–{Math.min(shopPageSafe*SHOP_PAGE_SIZE, filtered.length)} of {filtered.length}
                    </span>
                  </div>
                )}
              </>
          }
        </main>

        {/* ── Features strip ── */}
        <div className="s2-features">
          {[
            { icon: '🚚', title: 'Free Delivery', sub: 'On orders above ₹999' },
            { icon: '💎', title: 'Authentic Products', sub: 'Guaranteed quality' },
            { icon: '🔄', title: 'Easy Returns', sub: '7-day return policy' },
            { icon: '📞', title: 'Customer Support', sub: 'WhatsApp us anytime' },
          ].map(f => (
            <div key={f.title} className="s2-feature">
              <span className="s2-feature-icon">{f.icon}</span>
              <div className="s2-feature-title">{f.title}</div>
              <div className="s2-feature-sub">{f.sub}</div>
            </div>
          ))}
        </div>
      </>)}

      {/* ── Cart Drawer ── */}
      {showCart && (
        <div className="s2-overlay" onClick={() => setShowCart(false)}>
          <div className="s2-drawer" onClick={e => e.stopPropagation()}>
            <div className="s2-drawer-hdr">
              <h3>Your Cart ({cartCount})</h3>
              <button className="s2-drawer-close" onClick={() => setShowCart(false)}>✕</button>
            </div>
            {cart.length === 0
              ? <div className="s2-cart-empty">Your cart is empty<br/><small>Add some items to get started!</small></div>
              : <>
                  <div className="s2-cart-items">
                    {cart.map(i => (
                      <div key={i.key} className={`s2-cart-row ${i.isCombo?'s2-cart-combo-row':''}`}>
                        {i.isCombo
                          ? <div className="s2-cart-thumb-ph" style={{background:'#eff6ff',fontSize:20}}>🎁</div>
                          : i.imageUrl
                            ? <img src={imgSrc(i.imageUrl.split(',')[0])} alt={i.name} className="s2-cart-thumb" />
                            : <div className="s2-cart-thumb-ph">💎</div>}
                        <div className="s2-cart-info">
                          <div className="s2-cart-name">{i.name}</div>
                          {i.isCombo && i.selectedProducts && (
                            <div style={{fontSize:11,color:'#6b7280',lineHeight:1.4,marginTop:2}}>
                              {i.selectedProducts.map(sp => sp.name).join(', ')}
                            </div>
                          )}
                          {!i.isCombo && (i.selectedColor || i.selectedSize) && (
                            <div className="s2-cart-variant">
                              {i.selectedColor && (
                                <span className="s2-cart-color-dot"
                                  style={{background: COLOR_CSS[i.selectedColor] || '#ccc',
                                    border: i.selectedColor==='White'?'1px solid #ddd':'none'}} />
                              )}
                              {[i.selectedColor, i.selectedSize].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          <div className="s2-cart-price-each">₹{Number(i.price).toFixed(2)}</div>
                        </div>
                        <div className="s2-qty-wrap">
                          <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, -1)}>−</button>
                          <span className="s2-qty-num">{i.qty}</span>
                          <button className="s2-qty-btn" onClick={() => updateCartQty(i.key, 1)}>+</button>
                        </div>
                        <div className="s2-cart-line">₹{(Number(i.price) * i.qty).toFixed(2)}</div>
                      </div>
                    ))}
                  </div>
                  <div className="s2-cart-footer">
                    <div className="s2-cart-subtotal"><span>Subtotal</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
                    <button className="s2-checkout-btn" onClick={() => { setShowCart(false); setCheckout(true); }}>
                      Proceed to Checkout →
                    </button>
                  </div>
                </>
            }
          </div>
        </div>
      )}

      {/* ── Checkout Modal ── */}
      {checkout && (
        <div className="s2-overlay s2-center-overlay" onClick={() => setCheckout(false)}>
          <div className="s2-checkout-modal" onClick={e => e.stopPropagation()}>
            <div className="s2-drawer-hdr">
              <h3>Checkout</h3>
              <button className="s2-drawer-close" onClick={() => setCheckout(false)}>✕</button>
            </div>
            <form onSubmit={placeOrder} className="s2-checkout-form">
              <div className="s2-form-group">
                <label>Full Name *</label>
                <input placeholder="Your full name" value={orderForm.name} onChange={e => setOrderForm({...orderForm, name: e.target.value})} />
              </div>
              <div className="s2-form-group">
                <label>Phone Number *</label>
                <input type="tel" inputMode="numeric" maxLength={10} placeholder="10-digit mobile number"
                  value={orderForm.phone}
                  onChange={e => setOrderForm({...orderForm, phone: e.target.value.replace(/\D/g, '').slice(0, 10)})} />
              </div>
              <div className="s2-addr-section">
                <div className="s2-addr-title">Delivery Address *</div>
                <input placeholder="House / Flat / Building No. *" value={orderForm.houseNo} onChange={e => setOrderForm({...orderForm, houseNo: e.target.value})} required />
                <input placeholder="Street / Area / Locality *" value={orderForm.street} onChange={e => setOrderForm({...orderForm, street: e.target.value})} required />
                <div className="s2-form-row">
                  <input placeholder="City *" value={orderForm.city} onChange={e => setOrderForm({...orderForm, city: e.target.value})} required />
                  <input placeholder="PIN Code *" value={orderForm.pincode} onChange={e => setOrderForm({...orderForm, pincode: e.target.value})} required />
                </div>
                <select value={orderForm.state} onChange={e => setOrderForm({...orderForm, state: e.target.value})} required>
                  <option value="">Select State *</option>
                  {INDIA_STATES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div className="s2-order-summary">
                <div className="s2-summary-title">Order Summary</div>
                {cart.map(i => (
                  <div key={i.barcode} className="s2-summary-row">
                    <span>{i.name} × {i.qty}</span><span>₹{(Number(i.price)*i.qty).toFixed(2)}</span>
                  </div>
                ))}
                <div className="s2-summary-total"><span>Total</span><strong>₹{cartTotal.toFixed(2)}</strong></div>
              </div>
              {orderError && <p className="s2-form-error">{orderError}</p>}
              <button type="submit" className="s2-place-btn">Place Order</button>
            </form>
          </div>
        </div>
      )}

      {/* ── PDF / Digital Products Section ── */}
      {digitalProducts.length > 0 && (
        <section style={{padding:'56px 5%',background:'#f8faff',borderTop:'1px solid #e5e7eb'}}>
          <div style={{maxWidth:1100,margin:'0 auto'}}>
            <div style={{textAlign:'center',marginBottom:36}}>
              <div style={{display:'inline-flex',alignItems:'center',gap:8,background:'#EFF6FF',border:'1px solid #BFDBFE',padding:'6px 16px',borderRadius:20,fontSize:13,fontWeight:700,color:'#1D4ED8',marginBottom:14}}>
                📚 Digital Downloads
              </div>
              <h2 style={{fontSize:'clamp(22px,3vw,32px)',fontWeight:900,color:'#1f2937',margin:'0 0 10px'}}>Books & Class Notes</h2>
              <p style={{fontSize:15,color:'#6b7280',maxWidth:480,margin:'0 auto'}}>Purchase and receive PDF documents instantly in your email inbox.</p>
            </div>

            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(240px,1fr))',gap:20}}>
              {digitalProducts.map(dp => (
                <div key={dp.id} style={{background:'#fff',border:'1.5px solid #e5e7eb',borderRadius:14,overflow:'hidden',boxShadow:'0 2px 12px rgba(0,0,0,0.06)',transition:'transform 0.2s,box-shadow 0.2s'}}
                  onMouseEnter={e=>{e.currentTarget.style.transform='translateY(-3px)';e.currentTarget.style.boxShadow='0 8px 24px rgba(0,0,0,0.1)';}}
                  onMouseLeave={e=>{e.currentTarget.style.transform='';e.currentTarget.style.boxShadow='0 2px 12px rgba(0,0,0,0.06)';}}>
                  {/* Cover */}
                  <div style={{background:'linear-gradient(135deg,#1E3A5F,#2d5a8e)',padding:'28px 20px',textAlign:'center',position:'relative'}}>
                    <div style={{fontSize:52}}>{dp.coverEmoji || '📄'}</div>
                    {dp.passwordProtected && (
                      <div style={{position:'absolute',top:10,right:10,background:'rgba(255,255,255,0.15)',borderRadius:8,padding:'4px 8px',fontSize:11,color:'#fff',fontWeight:600}}>🔑 Protected</div>
                    )}
                  </div>
                  {/* Info */}
                  <div style={{padding:'16px'}}>
                    <div style={{fontWeight:800,fontSize:15,color:'#1f2937',marginBottom:6,lineHeight:1.3}}>{dp.title}</div>
                    <div style={{fontSize:12,color:'#6b7280',marginBottom:14,lineHeight:1.5,minHeight:36}}>{dp.description || ''}</div>
                    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8}}>
                      <div style={{fontWeight:900,fontSize:20,color:'#16a34a'}}>₹{Number(dp.price).toLocaleString('en-IN')}</div>
                      <button onClick={() => { setPdfBuyModal(dp); setPdfForm({name:'',email:'',address:'',phone:''}); setPdfSuccess(null); }}
                        style={{background:'#1E3A5F',color:'#fff',border:'none',borderRadius:8,padding:'9px 16px',fontSize:13,fontWeight:700,cursor:'pointer'}}>
                        Buy Now →
                      </button>
                    </div>
                    <div style={{marginTop:10,fontSize:11,color:'#9ca3af',display:'flex',alignItems:'center',gap:4}}>
                      <span>📧</span> Delivered to your email instantly
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* ── PDF Buy Modal ── */}
      {pdfBuyModal && !pdfSuccess && (
        <div className="s2-modal-overlay" onClick={() => { setPdfBuyModal(null); setPdfPaying(false); }}>
          <div className="s2-modal-box" style={{maxWidth:420}} onClick={e => e.stopPropagation()}>
            <div style={{textAlign:'center',marginBottom:20}}>
              <div style={{fontSize:40,marginBottom:8}}>{pdfBuyModal.coverEmoji || '📄'}</div>
              <div style={{fontWeight:800,fontSize:17,color:'#1f2937'}}>{pdfBuyModal.title}</div>
              <div style={{fontSize:13,color:'#6b7280',marginTop:4}}>{pdfBuyModal.description}</div>
              <div style={{fontWeight:900,fontSize:22,color:'#16a34a',marginTop:10}}>₹{Number(pdfBuyModal.price).toLocaleString('en-IN')}</div>
            </div>

            <div style={{background:'#f0f7ff',border:'1px solid #bfdbfe',borderRadius:10,padding:'12px 16px',marginBottom:18,fontSize:13,color:'#1d4ed8'}}>
              📧 The PDF will be delivered to your email after payment. Make sure your email is correct.
            </div>

            <div style={{marginBottom:12}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:5}}>Full Name *</label>
              <input value={pdfForm.name} onChange={e => setPdfForm(f => ({...f, name: e.target.value}))}
                placeholder="Your full name"
                style={{width:'100%',padding:'10px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14,boxSizing:'border-box',outline:'none'}}
                onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#d1d5db'} />
            </div>
            <div style={{marginBottom:12}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:5}}>Email Address * <span style={{color:'#dc2626'}}>(PDF will be sent here)</span></label>
              <input type="email" value={pdfForm.email} onChange={e => setPdfForm(f => ({...f, email: e.target.value}))}
                placeholder="yourname@gmail.com"
                style={{width:'100%',padding:'10px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14,boxSizing:'border-box',outline:'none'}}
                onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#d1d5db'} />
            </div>
            <div style={{marginBottom:12}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:5}}>Phone Number</label>
              <input type="tel" value={pdfForm.phone} onChange={e => setPdfForm(f => ({...f, phone: e.target.value}))}
                placeholder="e.g. 9876543210"
                style={{width:'100%',padding:'10px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14,boxSizing:'border-box',outline:'none'}}
                onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#d1d5db'} />
            </div>
            <div style={{marginBottom:20}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:5}}>Delivery Address</label>
              <textarea value={pdfForm.address} onChange={e => setPdfForm(f => ({...f, address: e.target.value}))}
                placeholder={'Street, City, State - Pincode'}
                rows={3}
                style={{width:'100%',padding:'10px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14,boxSizing:'border-box',outline:'none',resize:'vertical',fontFamily:'inherit'}}
                onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#d1d5db'} />
            </div>

            <button
              disabled={pdfPaying || !pdfForm.email || !pdfForm.name}
              onClick={async () => {
                if (!pdfForm.email || !pdfForm.name) return;
                setPdfPaying(true);
                try {
                  const sub = getSubdomain();
                  // Create order
                  const orderRes = await axios.post(`${API}/public/digital/orders`, {
                    subdomain: sub, productId: pdfBuyModal.id,
                    customerEmail: pdfForm.email, customerName: pdfForm.name,
                    deliveryAddress: pdfForm.address || null,
                    deliveryPhone: pdfForm.phone || null,
                  });
                  const orderId = orderRes.data.id;

                  // Create Razorpay order — on the shop's own connected Razorpay account
                  const rzpOrderRes = await axios.post(`${API}/public/payment/create-order`, {
                    subdomain: sub, amount: Number(pdfBuyModal.price),
                  });

                  const rzpOptions = {
                    key: rzpOrderRes.data.keyId,
                    amount: rzpOrderRes.data.amount,
                    currency: 'INR',
                    name: shopInfo.name || shopName,
                    description: pdfBuyModal.title,
                    order_id: rzpOrderRes.data.razorpayOrderId,
                    prefill: { name: pdfForm.name, email: pdfForm.email },
                    theme: { color: '#7B1D3A' },
                    handler: async (resp) => {
                      await axios.post(`${API}/public/digital/orders/${orderId}/confirm`, {
                        razorpayPaymentId: resp.razorpay_payment_id,
                        razorpayOrderId: resp.razorpay_order_id,
                        razorpaySignature: resp.razorpay_signature,
                      });
                      setPdfBuyModal(null);
                      setPdfSuccess(pdfForm.email);
                      setPdfPaying(false);
                    },
                  };
                  const rzp = new window.Razorpay(rzpOptions);
                  rzp.on('payment.failed', () => { setPdfPaying(false); alert('Payment failed. Please try again.'); });
                  rzp.open();
                } catch (err) { setPdfPaying(false); alert(err.response?.data?.error || 'Something went wrong. Please try again.'); }
              }}
              style={{width:'100%',padding:'13px',background:pdfPaying||!pdfForm.email||!pdfForm.name?'#9ca3af':'#1E3A5F',color:'#fff',border:'none',borderRadius:10,fontSize:15,fontWeight:700,cursor:pdfPaying?'wait':'pointer'}}>
              {pdfPaying ? 'Opening Payment…' : `Pay ₹${Number(pdfBuyModal.price).toLocaleString('en-IN')} & Get PDF`}
            </button>
          </div>
        </div>
      )}

      {/* ── PDF Success Modal ── */}
      {pdfSuccess && (
        <div className="s2-modal-overlay" onClick={() => setPdfSuccess(null)}>
          <div className="s2-modal-box" style={{maxWidth:380,textAlign:'center'}} onClick={e => e.stopPropagation()}>
            <div style={{fontSize:56,marginBottom:12}}>🎉</div>
            <h3 style={{margin:'0 0 8px',fontSize:20,color:'#1f2937'}}>Payment Successful!</h3>
            <p style={{color:'#6b7280',fontSize:14,lineHeight:1.6,margin:'0 0 16px'}}>
              Your PDF has been sent to<br />
              <strong style={{color:'#1E3A5F'}}>{pdfSuccess}</strong>
            </p>
            <div style={{background:'#f0fdf4',border:'1px solid #bbf7d0',borderRadius:10,padding:'12px 16px',marginBottom:20,fontSize:13,color:'#166534'}}>
              📥 Check your inbox (and spam folder if not visible within 5 minutes).
            </div>
            <button onClick={() => setPdfSuccess(null)} style={{background:'#1E3A5F',color:'#fff',border:'none',borderRadius:9,padding:'11px 24px',fontSize:14,fontWeight:700,cursor:'pointer'}}>Done</button>
          </div>
        </div>
      )}

      {/* ── Customer Login Modal ── */}
      {showLoginModal && (
        <div className="s2-login-overlay" onClick={() => setShowLoginModal(false)}>
          <div className="s2-login-modal" onClick={e => e.stopPropagation()}>
            <button className="s2-login-close" onClick={() => setShowLoginModal(false)} aria-label="Close">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none"><path d="M14 4L4 14M4 4l10 10" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
            </button>

            {/* Brand */}
            <div className="s2-login-brand">
              <img src={shopLogoSrc} alt={shopName} className="s2-login-logo" onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src='/logo.png';}} />
              <h2 className="s2-login-title">
                {loginStep === 'phone' ? 'Welcome to ' : 'Verify your '}
                <span className="s2-login-title-accent">{loginStep === 'phone' ? (shopName || 'ShopClaude') : 'number'}</span>
              </h2>
              <p className="s2-login-sub">
                {loginStep === 'phone'
                  ? 'Login or create an account using your mobile number.'
                  : <>OTP sent via WhatsApp to <strong>+91 {loginPhone.slice(0,2)}••••••{loginPhone.slice(-2)}</strong></>
                }
              </p>
            </div>

            {loginStep === 'phone' ? (
              <div className="s2-login-body">
                <label className="s2-login-label">Mobile Number</label>
                <div className="s2-login-phone-row">
                  <div className="s2-login-cc">
                    <span className="s2-login-flag">🇮🇳</span>
                    <span>+91</span>
                  </div>
                  <input className="s2-login-phone-input" type="tel" inputMode="numeric" maxLength={10}
                    placeholder="Enter 10-digit number"
                    value={loginPhone}
                    onChange={e => { setLoginPhone(e.target.value.replace(/\D/g,'').slice(0,10)); setLoginError(''); }}
                    onKeyDown={e => e.key === 'Enter' && !loginLoading && loginPhone.length === 10 && handleSendOtp()}
                    autoFocus />
                </div>
                <p className="s2-login-sub" style={{display:'flex',alignItems:'center',gap:6,fontSize:12.5,marginTop:-4}}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="#25D366" aria-hidden="true">
                    <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.87.5 3.62 1.44 5.15L2 22l5.1-1.55a9.87 9.87 0 0 0 4.94 1.3h.01c5.46 0 9.9-4.45 9.9-9.91C21.96 6.45 17.5 2 12.04 2zm5.86 14.03c-.25.7-1.45 1.35-2 1.43-.52.08-1.07.11-1.72-.11-.4-.13-.9-.3-1.56-.58-2.74-1.18-4.53-3.93-4.67-4.12-.14-.18-1.12-1.49-1.12-2.84 0-1.35.71-2 .96-2.28.25-.27.54-.34.72-.34h.52c.17 0 .4-.06.62.48.24.57.8 1.98.88 2.12.08.14.13.3.03.48-.11.19-.17.3-.31.46-.14.17-.3.37-.43.5-.14.14-.28.29-.12.56.17.28.76 1.26 1.63 2.03 1.12 1 2.07 1.32 2.37 1.47.3.14.47.12.65-.07.17-.2.73-.85.92-1.14.2-.3.4-.25.66-.15.27.1 1.7.8 1.99.95.3.14.49.22.56.34.08.13.08.72-.17 1.42z"/>
                  </svg>
                  A 6-digit code will be sent to this number via WhatsApp.
                </p>
                {loginError && <p className="s2-login-error">{loginError}</p>}
                <button className="s2-login-cta" disabled={loginLoading || loginPhone.length !== 10}
                  onClick={handleSendOtp}>
                  {loginLoading
                    ? <><span className="s2-login-spinner" /> Sending OTP…</>
                    : <>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.87.5 3.62 1.44 5.15L2 22l5.1-1.55a9.87 9.87 0 0 0 4.94 1.3h.01c5.46 0 9.9-4.45 9.9-9.91C21.96 6.45 17.5 2 12.04 2zm5.86 14.03c-.25.7-1.45 1.35-2 1.43-.52.08-1.07.11-1.72-.11-.4-.13-.9-.3-1.56-.58-2.74-1.18-4.53-3.93-4.67-4.12-.14-.18-1.12-1.49-1.12-2.84 0-1.35.71-2 .96-2.28.25-.27.54-.34.72-.34h.52c.17 0 .4-.06.62.48.24.57.8 1.98.88 2.12.08.14.13.3.03.48-.11.19-.17.3-.31.46-.14.17-.3.37-.43.5-.14.14-.28.29-.12.56.17.28.76 1.26 1.63 2.03 1.12 1 2.07 1.32 2.37 1.47.3.14.47.12.65-.07.17-.2.73-.85.92-1.14.2-.3.4-.25.66-.15.27.1 1.7.8 1.99.95.3.14.49.22.56.34.08.13.08.72-.17 1.42z"/>
                        </svg>
                        Send OTP via WhatsApp
                      </>}
                </button>
                <p className="s2-login-tos">
                  By continuing, you agree to our{' '}
                  <span style={{color:'#1E3A5F',fontWeight:600}}>Terms of Service</span> and{' '}
                  <span style={{color:'#1E3A5F',fontWeight:600}}>Privacy Policy</span>.
                </p>
              </div>
            ) : (
              <div className="s2-login-body">
                <label className="s2-login-label">Enter OTP</label>
                <input className="s2-otp-input" type="tel" inputMode="numeric" maxLength={6}
                  placeholder="• • • • • •"
                  value={loginOtp}
                  onChange={e => { setLoginOtp(e.target.value.replace(/\D/g,'').slice(0,6)); setLoginError(''); }}
                  onKeyDown={e => e.key === 'Enter' && !loginLoading && loginOtp.length === 6 && handleVerifyOtp()}
                  autoFocus />
                {loginOtpJustSent && !loginError && (
                  <p className="s2-login-sub" style={{color:'#16A34A',fontSize:12.5}}>✓ OTP sent via WhatsApp.</p>
                )}
                {loginDevOtp && (
                  <p className="s2-login-sub" style={{color:'#B45309',fontSize:12,background:'#FFFBEB',border:'1px solid #FDE68A',borderRadius:6,padding:'6px 10px'}}>
                    DEV MODE — WhatsApp isn't configured, so this code was auto-filled instead of being sent: <strong>{loginDevOtp}</strong>
                  </p>
                )}
                {loginError && <p className="s2-login-error">{loginError}</p>}
                <button className="s2-login-cta" disabled={loginLoading || loginOtp.length !== 6}
                  onClick={handleVerifyOtp}>
                  {loginLoading
                    ? <><span className="s2-login-spinner" /> Verifying…</>
                    : 'Verify OTP'}
                </button>
                <div className="s2-login-otp-footer">
                  {otpCountdown > 0 ? (
                    <span className="s2-login-countdown">Resend OTP in <strong>{otpCountdown}s</strong></span>
                  ) : (
                    <button className="s2-login-resend-btn" disabled={loginLoading}
                      onClick={() => { setLoginOtp(''); setLoginError(''); setLoginDevOtp(''); handleSendOtp(); }}>
                      Resend OTP
                    </button>
                  )}
                  <span className="s2-login-sep">·</span>
                  <button className="s2-login-change-btn" disabled={loginLoading}
                    onClick={() => { setLoginStep('phone'); setLoginOtp(''); setLoginError(''); setLoginOtpJustSent(false); setLoginDevOtp(''); }}>
                    Change Number
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Footer ── */}
      <footer className="s2-footer">
        <div className="s2-footer-inner">
          <div className="s2-footer-brand">
            <img src={shopLogoSrc} alt={shopName} className="s2-footer-logo" onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src='/logo.png';}} />
            <div>
              <div className="s2-footer-name">{shopName}</div>
            </div>
          </div>
          <div className="s2-footer-links">
            <div className="s2-footer-col">
              <div className="s2-footer-col-title">Shop</div>
              {cats.slice(0,5).map(c => <button key={c} className="s2-footer-link" onClick={() => { setFilterCat(c); setShopView('shop'); window.scrollTo(0,0); }}>{c}</button>)}
            </div>
            <div className="s2-footer-col">
              <div className="s2-footer-col-title">Help</div>
              <button className="s2-footer-link" onClick={() => setShopView('track')}>Track Order</button>
              <button className="s2-footer-link" onClick={() => { setShopView('wishlist'); window.scrollTo(0,0); }}>My Wishlist</button>
              {shopInfo.phoneNumber
                ? <a className="s2-footer-link" href={`https://wa.me/91${shopInfo.phoneNumber.replace(/\D/g,'')}`} target="_blank" rel="noopener noreferrer">WhatsApp Support</a>
                : <span className="s2-footer-link" style={{opacity:0.5,cursor:'default'}} title="Shop hasn't set up a WhatsApp contact number yet">WhatsApp Support</span>
              }
            </div>
          </div>
        </div>
        <div className="s2-footer-bottom">
          © {new Date().getFullYear()} {shopName} · All rights reserved
          <span className="s2-powered-by"> · Powered by <a href="https://theshopclaude.com" target="_blank" rel="noopener noreferrer" className="s2-powered-link">TheShopClaude</a></span>
        </div>
      </footer>

    </div>
  );
}

// ─── Super Admin App ───────────────────────────────────────────────────────
/* ── SVG Bar Chart ── */
function SaBarChart({ data, color = '#1E3A5F', height = 140 }) {
  const max = Math.max(...data.map(d => d.v), 1);
  const n = data.length;
  const bw = 100 / n;
  return (
    <svg viewBox={`0 0 100 ${height}`} style={{width:'100%',height,display:'block'}}>
      {data.map((d, i) => {
        const barH = Math.max((d.v / max) * (height - 28), d.v > 0 ? 4 : 0);
        const x = i * bw + bw * 0.18;
        const w = bw * 0.64;
        const y = height - 22 - barH;
        return (
          <g key={i}>
            <rect x={x} y={y} width={w} height={barH} fill={color} rx={1.5} opacity={0.85} />
            {d.v > 0 && <text x={x+w/2} y={y-2} textAnchor="middle" fontSize={5.5} fill="#374151" fontFamily="Arial">{d.v}</text>}
            <text x={x+w/2} y={height-6} textAnchor="middle" fontSize={4.8} fill="#9CA3AF" fontFamily="Arial">{d.l}</text>
          </g>
        );
      })}
      <line x1={0} y1={height-22} x2={100} y2={height-22} stroke="#E5E7EB" strokeWidth={0.3} />
    </svg>
  );
}

/* ── SVG Donut Chart ── */
function SaDonut({ segments, size = 130 }) {
  const total = segments.reduce((s, x) => s + x.v, 0) || 1;
  const cx = 60, cy = 60, r = 42, ir = 26;
  let angle = -90;
  const toXY = (a, radius) => ({
    x: cx + radius * Math.cos((a * Math.PI) / 180),
    y: cy + radius * Math.sin((a * Math.PI) / 180),
  });
  const arcs = segments.map(seg => {
    const sweep = (seg.v / total) * 360;
    const a1 = angle, a2 = angle + sweep - 0.5;
    angle += sweep;
    if (sweep < 0.1) return null;
    const s = toXY(a1, r), e = toXY(a2, r), si = toXY(a1, ir), ei = toXY(a2, ir);
    const lg = sweep > 180 ? 1 : 0;
    return { ...seg, d: `M${s.x},${s.y} A${r},${r} 0 ${lg} 1 ${e.x},${e.y} L${ei.x},${ei.y} A${ir},${ir} 0 ${lg} 0 ${si.x},${si.y} Z` };
  }).filter(Boolean);
  return (
    <svg viewBox="0 0 120 120" style={{width:size,height:size}}>
      {arcs.map((a,i) => <path key={i} d={a.d} fill={a.c} />)}
      <text x={cx} y={cy+4} textAnchor="middle" fontSize={11} fontWeight="bold" fill="#1f2937" fontFamily="Arial">{total}</text>
      <text x={cx} y={cy+13} textAnchor="middle" fontSize={6} fill="#6b7280" fontFamily="Arial">Total</text>
    </svg>
  );
}

function SuperAdminApp() {
  const [token, setToken] = useState(() => localStorage.getItem('gosuas_sa_token') || '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showAdminPw, setShowAdminPw] = useState(false);
  const [loginErr, setLoginErr] = useState('');
  const [stats, setStats] = useState(null);
  const [tenants, setTenants] = useState([]);
  const [editPlan, setEditPlan] = useState(null);
  const [saving, setSaving] = useState(false);
  const [activePage, setActivePage] = useState('dashboard');
  const [reportRange, setReportRange] = useState('7d'); // 'today' | '7d' | 'month' | '12m'

  const saHeaders = () => ({ Authorization: `Bearer ${token}` });

  const doLogin = async (e) => {
    e.preventDefault(); setLoginErr('');
    try {
      const res = await axios.post(`${API}/auth/login`, { email, password, subdomain: 'admin' });
      localStorage.setItem('gosuas_sa_token', res.data.token);
      setToken(res.data.token);
    } catch { setLoginErr('Invalid credentials'); }
  };

  const loadData = async () => {
    try {
      const [s, tl] = await Promise.all([
        axios.get(`${API}/superadmin/stats`, { headers: saHeaders() }),
        axios.get(`${API}/superadmin/tenants`, { headers: saHeaders() }),
      ]);
      setStats(s.data); setTenants(tl.data);
    } catch { setToken(''); localStorage.removeItem('gosuas_sa_token'); }
  };

  useEffect(() => { if (token) loadData(); }, [token]);

  const savePlan = async () => {
    if (!editPlan) return; setSaving(true);
    try {
      await axios.put(`${API}/superadmin/tenants/${editPlan.id}/plan`,
        { plan: editPlan.plan, status: editPlan.status }, { headers: saHeaders() });
      setEditPlan(null); loadData();
    } catch { alert('Save failed'); }
    finally { setSaving(false); }
  };

  if (!token) return (
    <div style={{minHeight:'100vh',display:'flex',margin:0,padding:0,fontFamily:'Inter,system-ui,sans-serif'}}>
      {/* ── Left: animated slider panel ── */}
      <div style={{flex:1,background:'linear-gradient(145deg,#1A0610 0%,#2D0B1A 55%,#3D0F22 100%)',display:'flex',flexDirection:'column',position:'relative',overflow:'hidden'}}>
        {/* Orbs */}
        <div style={{position:'absolute',width:480,height:480,borderRadius:'50%',background:'rgba(245,151,30,0.12)',filter:'blur(100px)',top:-140,right:-80,pointerEvents:'none'}} />
        <div style={{position:'absolute',width:280,height:280,borderRadius:'50%',background:'rgba(99,102,241,0.13)',filter:'blur(80px)',bottom:-70,left:-50,pointerEvents:'none'}} />
        {/* Grid decoration */}
        <svg style={{position:'absolute',bottom:0,right:0,opacity:0.05,pointerEvents:'none'}} width="300" height="300" viewBox="0 0 300 300">
          {[0,1,2,3,4,5,6,7].map(i=><g key={i}><line x1={i*40} y1="0" x2={i*40} y2="300" stroke="#fff" strokeWidth="1"/><line x1="0" y1={i*40} x2="300" y2={i*40} stroke="#fff" strokeWidth="1"/></g>)}
        </svg>

        {/* Brand header */}
        <div style={{display:'flex',alignItems:'center',gap:12,padding:'28px 36px',position:'relative',zIndex:1}}>
          <div style={{width:36,height:36,borderRadius:9,background:'rgba(245,151,30,0.18)',border:'1.5px solid rgba(245,151,30,0.35)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:18}}>🏪</div>
          <span style={{fontSize:16,fontWeight:800,color:'#fff',letterSpacing:'-0.3px'}}>theshopclaude</span>
          <span style={{fontSize:11,fontWeight:600,color:'rgba(245,151,30,0.8)',background:'rgba(245,151,30,0.12)',border:'1px solid rgba(245,151,30,0.25)',padding:'3px 8px',borderRadius:12,marginLeft:4}}>ADMIN</span>
        </div>

        {/* Slider */}
        <div style={{flex:1,position:'relative',zIndex:1}}>
          <LoginSlider slides={ADMIN_SLIDES} />
        </div>
      </div>

      {/* ── Right: login form ── */}
      <div style={{width:460,background:'#fff',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'60px 52px'}}>
        <div style={{width:'100%',maxWidth:340}}>
          <div style={{marginBottom:36}}>
            <div style={{fontSize:26,fontWeight:800,color:'#0f172a',letterSpacing:'-0.5px',marginBottom:8}}>Admin Sign In</div>
            <div style={{fontSize:14,color:'#6b7280'}}>Super admin access only</div>
          </div>

          <form onSubmit={doLogin}>
            <div style={{marginBottom:16}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:6}}>Email</label>
              <input value={email} onChange={e=>setEmail(e.target.value)} type="email" required
                placeholder="owner@theshopclaude.com"
                style={{display:'block',width:'100%',padding:'12px 14px',border:'1.5px solid #e5e7eb',borderRadius:10,fontSize:14,boxSizing:'border-box',outline:'none',color:'#111'}}
                onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#e5e7eb'} />
            </div>
            <div style={{marginBottom:24}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:6}}>Password</label>
              <div style={{position:'relative'}}>
                <input value={password} onChange={e=>setPassword(e.target.value)} type={showAdminPw?'text':'password'} required
                  placeholder="••••••••••"
                  style={{display:'block',width:'100%',padding:'12px 44px 12px 14px',border:'1.5px solid #e5e7eb',borderRadius:10,fontSize:14,boxSizing:'border-box',outline:'none',color:'#111'}}
                  onFocus={e=>e.target.style.borderColor='#1E3A5F'} onBlur={e=>e.target.style.borderColor='#e5e7eb'} />
                <button type="button" onClick={()=>setShowAdminPw(p=>!p)}
                  style={{position:'absolute',right:12,top:'50%',transform:'translateY(-50%)',background:'none',border:'none',cursor:'pointer',fontSize:18,color:'#9ca3af',lineHeight:1,padding:0}}>
                  {showAdminPw?'🙈':'👁️'}
                </button>
              </div>
            </div>
            {loginErr && <div style={{marginBottom:16,padding:'10px 14px',background:'#fef2f2',border:'1px solid #fecaca',borderRadius:8,fontSize:13,color:'#dc2626',fontWeight:600}}>{loginErr}</div>}
            <button type="submit"
              style={{width:'100%',padding:'13px',background:'#1E3A5F',color:'#fff',border:'none',borderRadius:10,fontSize:15,fontWeight:700,cursor:'pointer',letterSpacing:'0.2px'}}>
              Sign In →
            </button>
          </form>
        </div>
      </div>
    </div>
  );

  /* ── Analytics computed from tenants ── */
  const now = new Date();
  const todayStr  = now.toISOString().slice(0, 10);
  const monthStr  = now.toISOString().slice(0, 7);
  const d7ago     = new Date(now - 7 * 86400000).toISOString().slice(0, 10);

  const activeCount   = tenants.filter(t => t.status === 'ACTIVE').length;
  const inactiveCount = tenants.filter(t => t.status !== 'ACTIVE').length;
  const paidTenants   = tenants.filter(t => t.status === 'ACTIVE' && (t.plan === 'STARTER' || t.plan === 'PRO'));
  const monthlyRevenue = paidTenants.reduce((s, t) => s + (t.plan === 'PRO' ? 1699 : 999), 0);

  const onboardedToday = tenants.filter(t => t.createdAt?.slice(0,10) === todayStr).length;
  const onboarded7d    = tenants.filter(t => t.createdAt?.slice(0,10) >= d7ago).length;
  const onboardedMonth = tenants.filter(t => t.createdAt?.slice(0,7) === monthStr).length;

  /* Bar chart data helpers */
  const getLast7DaysData = () => {
    return Array.from({length:7}, (_, i) => {
      const d = new Date(now - (6-i)*86400000);
      const ds = d.toISOString().slice(0,10);
      const label = d.toLocaleDateString('en-IN',{weekday:'short'}).slice(0,3);
      return { l: label, v: tenants.filter(t=>t.createdAt?.slice(0,10)===ds).length };
    });
  };

  const getLast12MonthsData = () => {
    return Array.from({length:12}, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - (11-i), 1);
      const ms = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
      const label = d.toLocaleDateString('en-IN',{month:'short'});
      return { l: label, v: tenants.filter(t=>t.createdAt?.slice(0,7)===ms).length };
    });
  };

  const getTodayHoursData = () => {
    return Array.from({length:8}, (_, i) => {
      const hour = i * 3;
      const label = `${hour}h`;
      const count = tenants.filter(t => {
        if (!t.createdAt?.startsWith(todayStr)) return false;
        const h = new Date(t.createdAt).getHours();
        return h >= hour && h < hour + 3;
      }).length;
      return { l: label, v: count };
    });
  };

  const getMonthDaysData = () => {
    const daysInMonth = new Date(now.getFullYear(), now.getMonth()+1, 0).getDate();
    const step = Math.ceil(daysInMonth / 10);
    return Array.from({length: Math.ceil(daysInMonth/step)}, (_, i) => {
      const dayStart = i*step+1, dayEnd = Math.min((i+1)*step, daysInMonth);
      const label = `${dayStart}`;
      const count = tenants.filter(t => {
        if (!t.createdAt?.startsWith(monthStr)) return false;
        const day = new Date(t.createdAt).getDate();
        return day >= dayStart && day <= dayEnd;
      }).length;
      return { l: label, v: count };
    });
  };

  const chartData = reportRange==='today' ? getTodayHoursData()
                  : reportRange==='7d'    ? getLast7DaysData()
                  : reportRange==='month' ? getMonthDaysData()
                  : getLast12MonthsData();

  const planColors  = { FREE:'#6b7280', STARTER:'#3b82f6', PRO:'#8b5cf6', TRIAL:'#f97316' };
  const NAV = [
    { id:'dashboard', icon:'📊', label:'Dashboard' },
    { id:'reports',   icon:'📈', label:'Reports & Analytics' },
    { id:'tenants',   icon:'🏬', label:'All Tenants' },
  ];

  return (
    <div style={{display:'flex',minHeight:'100vh',background:'#f3f4f6'}}>

      {/* ── Sidebar ── */}
      <aside style={{width:220,background:'#1E3A5F',display:'flex',flexDirection:'column',flexShrink:0}}>
        <div style={{padding:'24px 20px 20px',borderBottom:'1px solid rgba(255,255,255,0.1)'}}>
          <div style={{display:'flex',alignItems:'center',gap:10}}>
            <img src="/logo.png" alt="logo" style={{width:36,height:36,objectFit:'contain',borderRadius:6}} />
            <div>
              <div style={{fontSize:13,fontWeight:700,color:'#fff',lineHeight:1.2}}>ShopClaude</div>
              <div style={{fontSize:10,color:'rgba(255,255,255,0.5)'}}>Super Admin</div>
            </div>
          </div>
        </div>
        <nav style={{flex:1,padding:'16px 10px'}}>
          {NAV.map(n => (
            <button key={n.id} onClick={()=>setActivePage(n.id)} style={{
              display:'flex',alignItems:'center',gap:10,width:'100%',padding:'10px 12px',
              background: activePage===n.id ? 'rgba(255,255,255,0.15)' : 'transparent',
              border:'none',borderRadius:8,cursor:'pointer',marginBottom:4,
              color: activePage===n.id ? '#fff' : 'rgba(255,255,255,0.6)',
              fontSize:13,fontWeight: activePage===n.id ? 700 : 400,textAlign:'left',
              transition:'all 0.15s'
            }}>
              <span style={{fontSize:16}}>{n.icon}</span>{n.label}
            </button>
          ))}
        </nav>
        <div style={{padding:'16px 10px',borderTop:'1px solid rgba(255,255,255,0.1)'}}>
          <button onClick={()=>{localStorage.removeItem('gosuas_sa_token');setToken('');}} style={{
            display:'flex',alignItems:'center',gap:8,width:'100%',padding:'9px 12px',
            background:'transparent',border:'1px solid rgba(255,255,255,0.2)',borderRadius:8,
            cursor:'pointer',color:'rgba(255,255,255,0.6)',fontSize:13
          }}>
            🚪 Logout
          </button>
        </div>
      </aside>

      {/* ── Main ── */}
      <div style={{flex:1,display:'flex',flexDirection:'column',minWidth:0}}>
        <header style={{background:'#fff',borderBottom:'1px solid #e5e7eb',padding:'0 28px',height:52,display:'flex',alignItems:'center',justifyContent:'space-between',flexShrink:0}}>
          <div style={{fontSize:16,fontWeight:700,color:'#1f2937'}}>
            {NAV.find(n=>n.id===activePage)?.icon} {NAV.find(n=>n.id===activePage)?.label}
          </div>
          <button onClick={loadData} style={{background:'#f3f4f6',border:'1px solid #e5e7eb',borderRadius:6,padding:'5px 14px',cursor:'pointer',fontSize:13,color:'#374151'}}>
            ↻ Refresh
          </button>
        </header>

        <div style={{flex:1,overflowY:'auto',padding:24}}>

          {/* ══ DASHBOARD ══ */}
          {activePage==='dashboard' && (
            <div>
              <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(160px,1fr))',gap:16,marginBottom:24}}>
                {[
                  {label:'Total Shops',   val: tenants.length,    color:'#1E3A5F', icon:'🏬'},
                  {label:'Active',        val: activeCount,        color:'#16a34a', icon:'✅'},
                  {label:'Inactive',      val: inactiveCount,      color:'#dc2626', icon:'❌'},
                  {label:'STARTER',       val: stats?.starterPlan??0, color:'#3b82f6', icon:'⭐'},
                  {label:'PRO',           val: stats?.proPlan??0,     color:'#8b5cf6', icon:'💎'},
                  {label:'Monthly MRR',   val:`₹${monthlyRevenue.toLocaleString('en-IN')}`, color:'#F5971E', icon:'💰'},
                ].map(c => (
                  <div key={c.label} style={{background:'#fff',borderRadius:10,padding:'18px 20px',border:'1.5px solid #e5e7eb',boxShadow:'0 1px 4px rgba(0,0,0,0.04)'}}>
                    <div style={{fontSize:22,marginBottom:4}}>{c.icon}</div>
                    <div style={{fontSize:26,fontWeight:800,color:c.color}}>{c.val}</div>
                    <div style={{fontSize:12,color:'#6b7280',marginTop:2,fontWeight:600}}>{c.label}</div>
                  </div>
                ))}
              </div>

              {/* Quick onboarding summary */}
              <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:16,marginBottom:24}}>
                {[
                  {label:'Joined Today',      val: onboardedToday, color:'#1E3A5F'},
                  {label:'Last 7 Days',        val: onboarded7d,    color:'#3b82f6'},
                  {label:'This Month',         val: onboardedMonth,  color:'#8b5cf6'},
                ].map(c => (
                  <div key={c.label} style={{background:'#fff',borderRadius:10,padding:'16px 20px',border:'1.5px solid #e5e7eb',display:'flex',alignItems:'center',gap:16}}>
                    <div style={{width:48,height:48,borderRadius:12,background:c.color+'18',display:'flex',alignItems:'center',justifyContent:'center',fontSize:22}}>🏪</div>
                    <div>
                      <div style={{fontSize:22,fontWeight:800,color:c.color}}>{c.val}</div>
                      <div style={{fontSize:12,color:'#6b7280',fontWeight:600}}>{c.label}</div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Last 7 days bar + plan donut */}
              <div style={{display:'grid',gridTemplateColumns:'1fr 300px',gap:16}}>
                <div style={{background:'#fff',borderRadius:10,padding:'20px',border:'1.5px solid #e5e7eb'}}>
                  <div style={{fontSize:14,fontWeight:700,color:'#1f2937',marginBottom:16}}>Shops Onboarded — Last 7 Days</div>
                  <SaBarChart data={getLast7DaysData()} color='#1E3A5F' height={130} />
                </div>
                <div style={{background:'#fff',borderRadius:10,padding:'20px',border:'1.5px solid #e5e7eb'}}>
                  <div style={{fontSize:14,fontWeight:700,color:'#1f2937',marginBottom:12}}>Plan Distribution</div>
                  <div style={{display:'flex',flexDirection:'column',alignItems:'center'}}>
                    <SaDonut segments={[
                      {l:'FREE',    v:stats?.freePlan??0,    c:'#6b7280'},
                      {l:'STARTER', v:stats?.starterPlan??0, c:'#3b82f6'},
                      {l:'PRO',     v:stats?.proPlan??0,     c:'#8b5cf6'},
                    ]} size={120} />
                    <div style={{display:'flex',gap:12,marginTop:12,flexWrap:'wrap',justifyContent:'center'}}>
                      {[['FREE','#6b7280',stats?.freePlan],['STARTER','#3b82f6',stats?.starterPlan],['PRO','#8b5cf6',stats?.proPlan]].map(([l,c,v])=>(
                        <div key={l} style={{display:'flex',alignItems:'center',gap:4,fontSize:12}}>
                          <div style={{width:10,height:10,borderRadius:2,background:c}} />
                          <span style={{color:'#6b7280'}}>{l}: <strong style={{color:'#1f2937'}}>{v??0}</strong></span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ══ REPORTS & ANALYTICS ══ */}
          {activePage==='reports' && (
            <div>
              {/* KPI Cards */}
              <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(200px,1fr))',gap:16,marginBottom:24}}>
                {[
                  {label:'Active Shops',       val: activeCount,       sub:'Currently active tenants',   color:'#16a34a', icon:'✅'},
                  {label:'Inactive Shops',     val: inactiveCount,     sub:'Inactive / paused tenants',   color:'#dc2626', icon:'⏸'},
                  {label:'Total Subscription Revenue', val:`₹${monthlyRevenue.toLocaleString('en-IN')}`, sub:'Estimated MRR (monthly)', color:'#F5971E', icon:'💰'},
                  {label:'Paid Tenants',       val: paidTenants.length, sub:'STARTER + PRO plans',        color:'#3b82f6', icon:'💳'},
                  {label:'Joined Today',       val: onboardedToday,    sub:'New shops today',             color:'#1E3A5F', icon:'🆕'},
                  {label:'Joined This Month',  val: onboardedMonth,    sub:`${monthStr}`,                 color:'#8b5cf6', icon:'📅'},
                ].map(c => (
                  <div key={c.label} style={{background:'#fff',borderRadius:10,padding:'18px 20px',border:'1.5px solid #e5e7eb',boxShadow:'0 1px 4px rgba(0,0,0,0.04)'}}>
                    <div style={{fontSize:22,marginBottom:6}}>{c.icon}</div>
                    <div style={{fontSize:24,fontWeight:800,color:c.color}}>{c.val}</div>
                    <div style={{fontSize:13,fontWeight:700,color:'#1f2937',marginTop:2}}>{c.label}</div>
                    <div style={{fontSize:11,color:'#9ca3af',marginTop:2}}>{c.sub}</div>
                  </div>
                ))}
              </div>

              {/* Revenue by time range */}
              {(() => {
                const planAmt = t => t.plan==='PRO'?1699:t.plan==='STARTER'?999:0;
                const revToday   = tenants.filter(t=>t.createdAt?.slice(0,10)===todayStr).reduce((s,t)=>s+planAmt(t),0);
                const rev7d      = tenants.filter(t=>t.createdAt?.slice(0,10)>=d7ago).reduce((s,t)=>s+planAmt(t),0);
                const revMonth   = tenants.filter(t=>t.createdAt?.slice(0,7)===monthStr).reduce((s,t)=>s+planAmt(t),0);
                const revTotal   = tenants.reduce((s,t)=>s+planAmt(t),0);

                const rev12mData = Array.from({length:12},(_,i)=>{
                  const d  = new Date(now.getFullYear(),now.getMonth()-(11-i),1);
                  const ms = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
                  const label = d.toLocaleDateString('en-IN',{month:'short'});
                  const rev = tenants.filter(t=>t.createdAt?.slice(0,7)===ms).reduce((s,t)=>s+planAmt(t),0);
                  return { l:label, v:rev };
                });

                return (
                  <div style={{marginBottom:20}}>
                    {/* Revenue KPI row */}
                    <div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:14,marginBottom:16}}>
                      {[
                        {label:'Revenue Today',      val:revToday,  color:'#1E3A5F'},
                        {label:'Revenue Last 7 Days', val:rev7d,    color:'#3b82f6'},
                        {label:'Revenue This Month',  val:revMonth,  color:'#8b5cf6'},
                        {label:'Total Revenue (MRR)', val:revTotal,  color:'#F5971E'},
                      ].map(c=>(
                        <div key={c.label} style={{background:'#fff',borderRadius:10,padding:'16px 18px',border:'1.5px solid #e5e7eb',boxShadow:'0 1px 3px rgba(0,0,0,0.04)'}}>
                          <div style={{fontSize:11,fontWeight:700,color:'#9ca3af',letterSpacing:0.5,marginBottom:6,textTransform:'uppercase'}}>{c.label}</div>
                          <div style={{fontSize:22,fontWeight:800,color:c.color}}>₹{c.val.toLocaleString('en-IN')}</div>
                          <div style={{fontSize:11,color:'#9ca3af',marginTop:3}}>from subscriptions</div>
                        </div>
                      ))}
                    </div>

                    {/* Revenue bar chart — 12 months */}
                    <div style={{background:'#fff',borderRadius:10,border:'1.5px solid #e5e7eb',padding:'20px',marginBottom:0}}>
                      <div style={{fontSize:14,fontWeight:700,color:'#1f2937',marginBottom:14}}>💰 Subscription Revenue — Last 12 Months</div>
                      <SaBarChart data={rev12mData} color='#F5971E' height={150} />
                      <div style={{textAlign:'center',fontSize:12,color:'#9ca3af',marginTop:8}}>
                        Based on plan price at time of signup · Total: <strong style={{color:'#F5971E'}}>₹{revTotal.toLocaleString('en-IN')}/mo</strong>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Onboarding trend chart */}
              <div style={{background:'#fff',borderRadius:10,border:'1.5px solid #e5e7eb',padding:'20px',marginBottom:20}}>
                <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:16,flexWrap:'wrap',gap:10}}>
                  <div style={{fontSize:15,fontWeight:700,color:'#1f2937'}}>📈 Shops Onboarded Over Time</div>
                  <div style={{display:'flex',gap:6}}>
                    {[['today','Today'],['7d','7 Days'],['month','This Month'],['12m','12 Months']].map(([k,l])=>(
                      <button key={k} onClick={()=>setReportRange(k)} style={{
                        padding:'5px 12px',borderRadius:6,border:'1px solid',fontSize:12,fontWeight:600,cursor:'pointer',
                        background: reportRange===k ? '#1E3A5F' : '#fff',
                        color:      reportRange===k ? '#fff'    : '#6b7280',
                        borderColor:reportRange===k ? '#1E3A5F' : '#e5e7eb',
                      }}>{l}</button>
                    ))}
                  </div>
                </div>
                <SaBarChart data={chartData} color='#1E3A5F' height={160} />
                <div style={{textAlign:'center',fontSize:12,color:'#9ca3af',marginTop:8}}>
                  Total in range: <strong style={{color:'#1E3A5F'}}>{chartData.reduce((s,d)=>s+d.v,0)} shops</strong>
                </div>
              </div>

              {/* Active vs Inactive + Plan breakdown */}
              <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16}}>
                <div style={{background:'#fff',borderRadius:10,border:'1.5px solid #e5e7eb',padding:'20px'}}>
                  <div style={{fontSize:14,fontWeight:700,color:'#1f2937',marginBottom:16}}>Active vs Inactive</div>
                  <div style={{display:'flex',alignItems:'center',gap:24}}>
                    <SaDonut segments={[
                      {l:'Active',   v:activeCount,   c:'#16a34a'},
                      {l:'Inactive', v:inactiveCount, c:'#dc2626'},
                    ]} size={130} />
                    <div style={{flex:1}}>
                      {[['Active',activeCount,'#16a34a'],['Inactive',inactiveCount,'#dc2626']].map(([l,v,c])=>(
                        <div key={l} style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12}}>
                          <div style={{display:'flex',alignItems:'center',gap:8}}>
                            <div style={{width:12,height:12,borderRadius:3,background:c}} />
                            <span style={{fontSize:13,color:'#374151'}}>{l}</span>
                          </div>
                          <span style={{fontWeight:800,fontSize:18,color:c}}>{v}</span>
                        </div>
                      ))}
                      <div style={{marginTop:8,fontSize:12,color:'#9ca3af'}}>
                        Active rate: <strong style={{color:'#16a34a'}}>{tenants.length ? Math.round(activeCount/tenants.length*100) : 0}%</strong>
                      </div>
                    </div>
                  </div>
                </div>

                <div style={{background:'#fff',borderRadius:10,border:'1.5px solid #e5e7eb',padding:'20px'}}>
                  <div style={{fontSize:14,fontWeight:700,color:'#1f2937',marginBottom:16}}>Plan Breakdown</div>
                  <div style={{display:'flex',alignItems:'center',gap:24}}>
                    <SaDonut segments={[
                      {l:'FREE',    v:stats?.freePlan??0,    c:'#6b7280'},
                      {l:'STARTER', v:stats?.starterPlan??0, c:'#3b82f6'},
                      {l:'PRO',     v:stats?.proPlan??0,     c:'#8b5cf6'},
                    ]} size={130} />
           
                    <div style={{flex:1}}>
                      {[['FREE',stats?.freePlan??0,'#6b7280',0],['STARTER',stats?.starterPlan??0,'#3b82f6',999],['PRO',stats?.proPlan??0,'#8b5cf6',1699]].map(([l,v,c,price])=>(
                        <div key={l} style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:10}}>
                          <div style={{display:'flex',alignItems:'center',gap:8}}>
                            <div style={{width:12,height:12,borderRadius:3,background:c}} />
                            <span style={{fontSize:13,color:'#374151'}}>{l}</span>
                          </div>
                          <div style={{textAlign:'right'}}>
                            <div style={{fontWeight:800,fontSize:16,color:c}}>{v}</div>
                            {price>0 && <div style={{fontSize:10,color:'#9ca3af'}}>₹{(v*price).toLocaleString('en-IN')}/mo</div>}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ══ ALL TENANTS ══ */}
          {activePage==='tenants' && (
            <div style={{background:'#fff',borderRadius:12,border:'1.5px solid #e5e7eb',overflow:'hidden'}}>
              <div style={{overflowX:'auto'}}>
                <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                  <thead>
                    <tr style={{background:'#f9fafb'}}>
                      {['Shop Name','Subdomain','Owner Email','Phone','Plan','Subscription','Status','Products','Bills','Joined','Actions'].map(h => (
                        <th key={h} style={{padding:'10px 16px',textAlign:'left',fontWeight:600,color:'#6b7280',borderBottom:'1px solid #e5e7eb'}}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tenants.map((t,i) => {
                      const subAmt = t.plan==='PRO' ? 1699 : t.plan==='STARTER' ? 999 : 0;
                      return (
                      <tr key={t.id} style={{borderBottom:'1px solid #f3f4f6',background:i%2===0?'#fff':'#fafafa'}}>
                        <td style={{padding:'10px 16px',fontWeight:600,color:'#1f2937'}}>{t.name}</td>
                        <td style={{padding:'10px 16px',fontFamily:'monospace',color:'#4b5563'}}>{t.subdomain}</td>
                        <td style={{padding:'10px 16px',color:'#4b5563'}}>{t.ownerEmail}</td>
                        <td style={{padding:'10px 16px',color:'#4b5563'}}>{t.phoneNumber||'—'}</td>
                        <td style={{padding:'10px 16px'}}>
                          <span style={{background:(planColors[t.plan]||'#6b7280')+'22',color:planColors[t.plan]||'#6b7280',padding:'2px 10px',borderRadius:99,fontWeight:700,fontSize:12}}>
                            {t.plan}
                          </span>
                        </td>
                        <td style={{padding:'10px 16px',fontWeight:700,color: subAmt>0?'#16a34a':'#9ca3af'}}>
                          {subAmt>0 ? `₹${subAmt.toLocaleString('en-IN')}/mo` : '₹0'}
                        </td>
                        <td style={{padding:'10px 16px'}}>
                          <span style={{color:t.status==='ACTIVE'?'#16a34a':t.status==='TRIAL'?'#f97316':'#dc2626',fontWeight:600}}>{t.status}</span>
                        </td>
                        <td style={{padding:'10px 16px',textAlign:'center'}}>{t.productCount}</td>
                        <td style={{padding:'10px 16px',textAlign:'center'}}>{t.billCount}</td>
                        <td style={{padding:'10px 16px',color:'#9ca3af'}}>{t.createdAt?t.createdAt.slice(0,10):'—'}</td>
                        <td style={{padding:'10px 16px'}}>
                          <button onClick={()=>setEditPlan({id:t.id,name:t.name,plan:t.plan,status:t.status})}
                            style={{background:'#1E3A5F',color:'#fff',border:'none',borderRadius:6,padding:'4px 12px',cursor:'pointer',fontSize:12,fontWeight:600}}>
                            Edit
                          </button>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

        </div>
      </div>

      {/* Edit plan modal */}
      {editPlan && (
        <div style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.4)',display:'flex',alignItems:'center',justifyContent:'center',zIndex:999}}>
          <div style={{background:'#fff',borderRadius:12,padding:'32px 40px',width:400,boxShadow:'0 8px 32px rgba(0,0,0,0.15)'}}>
            <h3 style={{margin:'0 0 20px',color:'#1f2937'}}>Edit Plan — {editPlan.name}</h3>
            <label style={{fontSize:13,fontWeight:600,color:'#374151'}}>Plan</label>
            <select value={editPlan.plan} onChange={e=>setEditPlan(p=>({...p,plan:e.target.value}))}
              style={{display:'block',width:'100%',marginTop:4,marginBottom:14,padding:'8px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14}}>
              {['FREE','STARTER','PRO'].map(p=><option key={p} value={p}>{p}</option>)}
            </select>
            <label style={{fontSize:13,fontWeight:600,color:'#374151'}}>Status</label>
            <select value={editPlan.status} onChange={e=>setEditPlan(p=>({...p,status:e.target.value}))}
              style={{display:'block',width:'100%',marginTop:4,marginBottom:24,padding:'8px 12px',border:'1.5px solid #d1d5db',borderRadius:8,fontSize:14}}>
              {['ACTIVE','INACTIVE','TRIAL'].map(s=><option key={s} value={s}>{s}</option>)}
            </select>
            <div style={{display:'flex',gap:12}}>
              <button onClick={savePlan} disabled={saving}
                style={{flex:1,padding:'10px',background:'#1E3A5F',color:'#fff',border:'none',borderRadius:8,fontWeight:700,cursor:'pointer'}}>
                {saving?'Saving…':'Save'}
              </button>
              <button onClick={()=>setEditPlan(null)}
                style={{flex:1,padding:'10px',background:'#f3f4f6',color:'#374151',border:'none',borderRadius:8,fontWeight:700,cursor:'pointer'}}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// TenantRoot — entry point for tenant subdomains (e.g. gosuas.theshopclaude.com).
//
// On localhost, unauthenticated users see the LandingPage first so the flow is:
//   Landing → Sign In → Welcome Back (Login) → Dashboard
//
// On production subdomains (non-localhost) the existing direct-to-login behaviour
// is preserved — tenants don't want a marketing page in front of their admin login.
//
// Direct hash links (e.g. /#home, /#reports) always skip the landing so bookmarks
// and shared links continue to work correctly.
function TenantRoot() {
  const isLoggedIn = !!getToken();
  const isLocalhost = isLoopbackHost(window.location.hostname);
  const hash = window.location.hash.replace(/^#\/?/, '');
  const hasDirectAdminLink = ADMIN_PAGES.includes(hash);
  // An explicit /?tenant=<sub> link (e.g. "Go to My Store" after signup) targets
  // that store's login directly.
  const hasTenantLink = new URLSearchParams(window.location.search).has('tenant');

  // goToLogin starts true whenever we should skip the landing page:
  //   – already logged in
  //   – on a production subdomain (non-localhost)
  //   – URL contains a direct admin-page hash or an explicit tenant link
  const [goToLogin, setGoToLogin] = useState(
    isLoggedIn || !isLocalhost || hasDirectAdminLink || hasTenantLink
  );

  // Sign In pushes a history entry so the browser Back button returns from the
  // Welcome Back page to the landing page (URL stays "/").
  useEffect(() => {
    const onPop = (e) => {
      if (!getToken() && !e.state?.scLogin) setGoToLogin(false);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const handleSignIn = () => {
    window.history.pushState({ scLogin: true }, '');
    setGoToLogin(true);
  };

  if (goToLogin) return <App />;
  // LandingPage is lazy-loaded — it must render inside a Suspense boundary.
  return <Suspense fallback={null}><LandingPage onSignIn={handleSignIn} /></Suspense>;
}

const subdomain = getSubdomain();
const isShop = window.location.pathname.startsWith('/shop');

let rootElement;
if (subdomain === 'www') {
  rootElement = <Suspense fallback={null}><LandingPage /></Suspense>;
} else if (subdomain === 'admin') {
  rootElement = <SuperAdminApp />;
} else if (isShop) {
  rootElement = <ShopApp />;
} else {
  rootElement = <TenantRoot />;
}

createRoot(document.getElementById('root')).render(rootElement);