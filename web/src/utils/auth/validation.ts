/**
 * Username validation regular expression.
 * Requirements: 5-32 characters, starting with lowercase letter or underscore, followed by lowercase letters, numbers, underscores, or hyphens.
 */
export const USERNAME_REGEX = /^[a-z_][a-z0-9_-]{4,31}$/;
/**
 * User ID validation regular expression for login identifiers (allows 15-hex generated IDs and legacy IDs).
 */
export const USER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/;
/**
 * Password validation regular expression (NIST SP 800-63B-4 § 3.1.1.2).
 * Allows 12-128 characters including spaces and Unicode characters,
 * while disallowing ASCII control characters (0x00-0x1F, 0x7F) and whitespace-only passwords.
 */
export const PASSWORD_REGEX = /^(?!\s+$)[^\p{Cc}]{12,128}$/u;
/**
 * Access key validation regular expression.
 * Requirements: 5-12 alphanumeric characters only (supporting 5-char z-base-32 tokens).
 */
export const ACCESS_KEY_REGEX = /^[a-zA-Z0-9]{5,12}$/;
/**
 * TOTP token validation regular expression.
 * Requirements: exactly 6 digits.
 */
export const TOTP_TOKEN_REGEX = /^\d{6}$/;
/**
 * Profile name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing control characters and whitespace-only names.
 */
export const PROFILE_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;
/**
 * Access Point (AP) name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing control characters and whitespace-only names.
 */
export const AP_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;
/**
 * Passkey name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing control characters and whitespace-only names (same as AP_NAME_REGEX).
 */
export const PASSKEY_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;
/**
 * PIN validation regular expression.
 * Requirements: exactly 4 digits.
 */
export const PIN_REGEX = /^\d{4}$/;
/**
 * Invite code validation regular expression.
 * Requirements: exactly 6 uppercase ASCII letters or digits.
 */
export const INVITE_CODE_REGEX = /^[A-Z0-9]{6}$/;

/**
 * Validates whether an invite code conforms to the 6-char uppercase alphanumeric format.
 */
export function validateInviteCode(code: string): boolean {
  return INVITE_CODE_REGEX.test(code.trim().toUpperCase());
}

/**
 * Validates whether a passkey name matches the required format (1-30 Unicode characters).
 *
 * @param name - The passkey name to validate.
 * @returns True if valid.
 */
export function validatePasskeyName(name: string): boolean {
  return PASSKEY_NAME_REGEX.test(name.trim());
}

/**
 * Validates whether a username matches the required 5-32 character Unix-style format.
 *
 * @param username - The username to validate.
 * @returns True if valid.
 */
export function validateUsername(username: string): boolean {
  return USERNAME_REGEX.test(username);
}

/**
 * Validates whether a string is a valid login identifier (username or user ID).
 *
 * @param identifier - Username or user ID entered by the user.
 * @returns True if valid username or user ID format.
 */
export function validateLoginIdentifier(identifier: string): boolean {
  const trimmed = identifier.trim();
  return USERNAME_REGEX.test(trimmed) || USER_ID_REGEX.test(trimmed);
}

/**
 * Validates whether a password matches the required 12-128 character Unicode/ASCII format.
 *
 * @param password - The password to validate.
 * @returns True if valid.
 */
export function validatePassword(password: string): boolean {
  return PASSWORD_REGEX.test(password);
}
