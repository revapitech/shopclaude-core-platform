/**
 * Pure-function helper for subscription-expiry redirect decisions.
 *
 * Extracted from the Axios response interceptor in main.jsx so the guard
 * logic can be unit-tested without loading the full React app or any
 * browser-specific setup.
 */

/**
 * Inspects an Axios response error and returns the SPA hash to navigate to
 * if the server reported a subscription problem, or null if the error is
 * unrelated to subscription state.
 *
 * Rules:
 *   HTTP 402  +  body.error === "PLAN_EXPIRED"  →  '#plan'
 *   Any other status (401, 403, 500 …)           →  null
 *   HTTP 402  with any other error code          →  null  (not a subscription error)
 *   Network error (no response)                  →  null
 *
 * @param {unknown} err  Axios error (or anything — function is null-safe)
 * @returns {string|null}
 */
export function planExpiredRedirect(err) {
  if (err?.response?.status !== 402) return null;
  if (err?.response?.data?.error !== 'PLAN_EXPIRED') return null;
  return '#plan';
}