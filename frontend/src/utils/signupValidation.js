/**
 * Store Registration — Step 2 ("Your Details") field validation.
 *
 * Mirrors the backend checks in AuthService.signup() so the user sees the same
 * rule client-side before a request is ever sent. Each validator returns an
 * empty string when the value is valid, or a user-facing error message otherwise.
 */

const NAME_RE     = /^[A-Za-z][A-Za-z '-]{1,}$/; // starts with a letter, letters/spaces/'/- only, min 2 chars
const EMAIL_RE     = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE      = /^[6-9]\d{9}$/;
const PASSWORD_RE   = /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

/** Required. Min 2 chars, letters/spaces (and '/-) only — rejects numbers-only or symbols-only input. */
export function validateOwnerName(v) {
  const t = (v || '').trim();
  if (!t) return 'Name is required.';
  if (!NAME_RE.test(t)) return 'Enter a valid name (letters and spaces, minimum 2 characters).';
  return '';
}

/** Required. Must be a well-formed email address. */
export function validateOwnerEmail(v) {
  const t = (v || '').trim();
  if (!t) return 'Email is required.';
  if (!EMAIL_RE.test(t)) return 'Enter a valid email address.';
  return '';
}

/** Optional. If provided, must be exactly 10 digits starting with 6-9 (Indian mobile). */
export function validatePhone(v) {
  const t = (v || '').trim();
  if (!t) return '';
  if (!PHONE_RE.test(t)) return 'Enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.';
  return '';
}

/** Required. Min 8 chars with an uppercase letter, a lowercase letter, a number, and a special character. */
export function validateSignupPassword(v) {
  if (!v) return 'Password is required.';
  if (v.length < 8) return 'Password must be at least 8 characters.';
  if (!PASSWORD_RE.test(v)) return 'Password must include an uppercase letter, a lowercase letter, a number, and a special character.';
  return '';
}
