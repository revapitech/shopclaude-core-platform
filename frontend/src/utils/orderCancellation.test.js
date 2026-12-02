import { describe, it, expect } from 'vitest';
import { isOrderCancellable } from './orderCancellation.js';

describe('isOrderCancellable', () => {

  // ── 1. PENDING is always cancellable ──────────────────────────────────────

  it('PENDING is cancellable regardless of tenant policy', () => {
    expect(isOrderCancellable({ status: 'PENDING' }, { allowConfirmedOrderCancellation: false })).toBe(true);
    expect(isOrderCancellable({ status: 'PENDING' }, { allowConfirmedOrderCancellation: true })).toBe(true);
    expect(isOrderCancellable({ status: 'PENDING' }, {})).toBe(true);
  });

  // ── 2. CONFIRMED depends on tenant policy ─────────────────────────────────

  it('CONFIRMED is cancellable when the tenant policy allows it', () => {
    expect(isOrderCancellable({ status: 'CONFIRMED' }, { allowConfirmedOrderCancellation: true })).toBe(true);
  });

  it('CONFIRMED is NOT cancellable when the tenant policy disallows it', () => {
    expect(isOrderCancellable({ status: 'CONFIRMED' }, { allowConfirmedOrderCancellation: false })).toBe(false);
  });

  it('CONFIRMED defaults to cancellable when the policy is null/undefined/unset (matches backend default)', () => {
    expect(isOrderCancellable({ status: 'CONFIRMED' }, { allowConfirmedOrderCancellation: null })).toBe(true);
    expect(isOrderCancellable({ status: 'CONFIRMED' }, {})).toBe(true);
    expect(isOrderCancellable({ status: 'CONFIRMED' }, undefined)).toBe(true);
  });

  // ── 3. Terminal / shipped-or-later statuses are never cancellable ────────

  it('SHIPPED, DELIVERED and CANCELLED are never cancellable, even with a permissive policy', () => {
    const permissive = { allowConfirmedOrderCancellation: true };
    expect(isOrderCancellable({ status: 'SHIPPED' }, permissive)).toBe(false);
    expect(isOrderCancellable({ status: 'DELIVERED' }, permissive)).toBe(false);
    expect(isOrderCancellable({ status: 'CANCELLED' }, permissive)).toBe(false);
  });

  // ── 4. Defensive against missing/garbage input ────────────────────────────

  it('returns false for a missing or unrecognised status', () => {
    expect(isOrderCancellable({}, {})).toBe(false);
    expect(isOrderCancellable({ status: 'SOMETHING_ELSE' }, {})).toBe(false);
    expect(isOrderCancellable(null, {})).toBe(false);
  });
});
