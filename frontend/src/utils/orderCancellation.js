/**
 * Pure-function mirror of the backend's eligibility rule
 * (ShopOrderCancellationService.isCancellable) for an online shop order.
 *
 * The UI never relies on this to DECIDE whether to show a Cancel button — the backend
 * already sends a computed `cancellable` flag on every order for that — but keeping an
 * independently testable copy of the same rule here lets it be unit-tested without
 * loading the full React app, and acts as a guard against the two implementations
 * silently drifting apart.
 */

const CANCELLABLE_BASE_STATUSES = new Set(['PENDING', 'CONFIRMED']);

/**
 * @param {{status: string}} order
 * @param {{allowConfirmedOrderCancellation?: boolean|null}} tenant
 * @returns {boolean}
 */
export function isOrderCancellable(order, tenant) {
  const status = order?.status;
  if (!CANCELLABLE_BASE_STATUSES.has(status)) return false;
  if (status === 'CONFIRMED') {
    const allowConfirmed = tenant?.allowConfirmedOrderCancellation;
    // null/undefined means "not yet configured" — treated as allowed, same as the backend.
    return allowConfirmed === null || allowConfirmed === undefined || allowConfirmed === true;
  }
  return true; // PENDING
}
