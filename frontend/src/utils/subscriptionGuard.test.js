import { describe, it, expect } from 'vitest';
import { planExpiredRedirect } from './subscriptionGuard.js';

/** Build a minimal Axios-style error with the given HTTP status and body. */
function axiosError(status, data) {
  return { response: { status, data }, config: {} };
}

describe('planExpiredRedirect', () => {

  // ── 1. HTTP 402 PLAN_EXPIRED → redirect to plan page ─────────────────────

  it('returns "#plan" for 402 PLAN_EXPIRED', () => {
    expect(planExpiredRedirect(axiosError(402, { error: 'PLAN_EXPIRED' }))).toBe('#plan');
  });

  it('the returned hash is usable as window.location.hash directly', () => {
    const hash = planExpiredRedirect(axiosError(402, { error: 'PLAN_EXPIRED' }));
    expect(hash).toMatch(/^#\w+$/);  // safe to assign to window.location.hash
  });

  // ── 2. Unrelated 402 does NOT trigger subscription redirect ──────────────

  it('returns null for 402 with an unrelated error code', () => {
    expect(planExpiredRedirect(axiosError(402, { error: 'PAYMENT_REQUIRED' }))).toBeNull();
  });

  it('returns null for 402 with an empty body', () => {
    expect(planExpiredRedirect(axiosError(402, {}))).toBeNull();
  });

  it('returns null for 402 with a null body', () => {
    expect(planExpiredRedirect(axiosError(402, null))).toBeNull();
  });

  it('returns null for 402 with a string body (unexpected format)', () => {
    expect(planExpiredRedirect(axiosError(402, 'Payment required'))).toBeNull();
  });

  // ── 3. Other status codes never trigger subscription redirect ────────────

  it('returns null for 401 (session expiry — handled separately)', () => {
    expect(planExpiredRedirect(axiosError(401, { error: 'PLAN_EXPIRED' }))).toBeNull();
  });

  it('returns null for 403 (forbidden)', () => {
    expect(planExpiredRedirect(axiosError(403, { error: 'PLAN_EXPIRED' }))).toBeNull();
  });

  it('returns null for 500', () => {
    expect(planExpiredRedirect(axiosError(500, { error: 'PLAN_EXPIRED' }))).toBeNull();
  });

  it('returns null for 200 (successful response)', () => {
    expect(planExpiredRedirect(axiosError(200, { error: 'PLAN_EXPIRED' }))).toBeNull();
  });

  // ── 4. Network errors / missing response object ───────────────────────────

  it('returns null for a network error (no response property)', () => {
    expect(planExpiredRedirect({ config: {}, code: 'ECONNREFUSED' })).toBeNull();
  });

  it('returns null for null input (safe even when called with garbage)', () => {
    expect(planExpiredRedirect(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(planExpiredRedirect(undefined)).toBeNull();
  });
});