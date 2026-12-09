import type { TFunction } from "i18next";
import { zeroizeBuffers } from "./memory";

declare global {
  interface Window {
    onloadTurnstileCallback: () => void;
    turnstile: any;
  }
}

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

/**
 * Checks a plaintext password against context-specific/repetitive patterns and
 * the Have I Been Pwned k-Anonymity range API (NIST SP 800-63B-4 § 3.1.1.2).
 * Fails open if the HIBP API is unreachable so air-gapped or offline environments are not blocked.
 *
 * @param password - Raw plaintext password before client-side PBKDF2 hashing.
 * @param username - Optional username to detect context-specific reuse.
 * @returns Check result indicating whether the password was flagged and why.
 */
export async function checkPasswordBreached(
  password: string,
  username?: string
): Promise<{ breached: boolean; reason?: "breached" | "context_specific" | "repetitive" }> {
  const normalized = password.normalize("NFC");

  // Reject single-character repetition (e.g. "aaaaaaaaaaaa")
  if (/^(.)\1+$/u.test(normalized)) {
    return { breached: true, reason: "repetitive" };
  }

  // Reject passwords containing the username (>= 4 chars)
  if (username && username.trim().length >= 4) {
    if (normalized.toLowerCase().includes(username.trim().toLowerCase())) {
      return { breached: true, reason: "context_specific" };
    }
  }

  try {
    const encodedPassword = new TextEncoder().encode(normalized);
    let hashBuffer: ArrayBuffer | null = null;
    let prefix = "";
    let suffix = "";
    try {
      hashBuffer = await crypto.subtle.digest("SHA-1", encodedPassword);
      const sha1Hex = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();

      prefix = sha1Hex.slice(0, 5);
      suffix = sha1Hex.slice(5);
    } finally {
      zeroizeBuffers(encodedPassword, hashBuffer);
    }

    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true" },
      signal: AbortSignal.timeout(3000)
    });

    if (!res.ok) {
      return { breached: false };
    }

    const body = await res.text();
    const lines = body.split(/\r?\n/);
    for (const line of lines) {
      const [lineSuffix, countStr] = line.split(":");
      if (lineSuffix === suffix && Number(countStr) > 0) {
        return { breached: true, reason: "breached" };
      }
    }
  } catch {
    // Fail-open on network/timeout errors to preserve availability
  }

  return { breached: false };
}

/**
 * Checks if a response or its text content indicates a password breach/leak
 * (either returned explicitly from backend API or caught/blocked by custom WAF rules).
 *
 * @param res - The fetch Response object.
 * @param bodyText - The raw response body text.
 * @returns True if a password leak warning is detected.
 */
export function isPasswordLeaked(res: Response, bodyText: string): boolean {
  if (bodyText === "password_leaked") return true;
  if (res.status === 403 && (bodyText.includes("password_leaked") || bodyText.includes("password breached"))) {
    return true;
  }
  return false;
}

export interface CloudflareErrorInfo {
  isCf: boolean;
  isHtml: boolean;
  errorCode: string | null;
  errorDesc: string | null;
  rayId: string | null;
}

/**
 * Detects and parses Cloudflare error pages or HTML error responses.
 */
export function parseCloudflareError(bodyText?: string | null): CloudflareErrorInfo | null {
  if (!bodyText || typeof bodyText !== "string") return null;

  const trimmed = bodyText.trim();
  const isHtml = trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<html") || /<[a-z][\s\S]*>/i.test(trimmed);
  const isCf = trimmed.includes("cf-error-details") || 
               trimmed.includes("cf-wrapper") || 
               trimmed.includes("cf.errors.css") || 
               trimmed.includes("Cloudflare Ray ID") || 
               /Worker threw exception/i.test(trimmed);

  if (!isHtml && !isCf) return null;

  // Extract Code (e.g. 1101, 1020, 520, etc.)
  const codeMatch = trimmed.match(/class=["']cf-error-code["'][^>]*>([^<]+)</i) || 
                    trimmed.match(/Error\s+([0-9]{3,4})/i);
  const errorCode = codeMatch ? codeMatch[1].trim() : null;

  // Extract Description / Headline
  const descMatch = trimmed.match(/data-translate=["']error_desc["'][^>]*>([^<]+)</i) ||
                    trimmed.match(/class=["']cf-subheadline["'][^>]*>([^<]+)</i) ||
                    trimmed.match(/<title>([^<|]+)/i);
  const errorDesc = descMatch ? descMatch[1].trim() : null;

  // Extract Ray ID
  const rayMatch = trimmed.match(/Ray ID:\s*<strong[^>]*>([a-f0-9]+)<\/strong>/i) ||
                   trimmed.match(/Ray ID:\s*([a-f0-9]+)/i) ||
                   trimmed.match(/Cloudflare Ray ID:\s*<strong[^>]*>([a-f0-9]+)<\/strong>/i);
  const rayId = rayMatch ? rayMatch[1].trim() : null;

  return {
    isCf,
    isHtml,
    errorCode,
    errorDesc,
    rayId
  };
}

export type TranslationFunction = TFunction<any, any> | ((key: any, ...args: any[]) => string);

/**
 * Formats API errors into concise, user-friendly messages.
 * Automatically intercepts Cloudflare error pages and converts them to 1-2 sentence prompts.
 */
export function formatApiErrorMessage(err: any, t: TranslationFunction): string {
  if (!err) return t("auth.authFailed", "Authentication failed");

  const bodyText = typeof err === "string" ? err : err.bodyText || err.message || "";
  const cfError = parseCloudflareError(bodyText);

  if (cfError) {
    const rayIdSuffix = cfError.rayId ? ` (Ray ID: ${cfError.rayId})` : "";
    if (cfError.errorCode && cfError.errorDesc) {
      return t("auth.cfErrorWithDetails", {
        defaultValue: `Cloudflare 边缘节点异常 (错误代码 ${cfError.errorCode}: ${cfError.errorDesc})。服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        code: cfError.errorCode,
        desc: cfError.errorDesc,
        rayId: rayIdSuffix
      });
    }
    if (cfError.errorCode) {
      return t("auth.cfErrorCodeOnly", {
        defaultValue: `Cloudflare 边缘服务异常 (错误代码 ${cfError.errorCode})。服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        code: cfError.errorCode,
        rayId: rayIdSuffix
      });
    }
    if (cfError.isCf) {
      return t("auth.cfErrorGeneric", {
        defaultValue: `Cloudflare 边缘服务异常，服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        rayId: rayIdSuffix
      });
    }
    return t("auth.htmlErrorGeneric", {
      defaultValue: `服务器返回异常网页响应 (HTTP ${err.status || 500})，请稍后重试。`,
      status: err.status || 500
    });
  }

  // Handle specific backend error strings
  if (
    err?.status === 429 ||
    bodyText.toLowerCase().includes("too many") ||
    bodyText === "rate_limited"
  ) {
    return t("auth.tooManyAttempts", {
      defaultValue: "请求过于频繁或尝试次数过多，已被临时限制，请稍后再试。"
    });
  }

  if (bodyText.includes("row read limit") || bodyText.includes("exceeded D1") || bodyText === "database_unavailable") {
    return t("auth.dbQuotaExceeded", {
      defaultValue: "数据库每日免费读取配额已用尽，请等待次日自动重置或升级配额。"
    });
  }

  if (
    bodyText === "no_users_registered" ||
    bodyText.includes("no_users_registered")
  ) {
    return t("auth.noUsersRegistered", "系统尚无账号，请注册成为管理员。");
  }

  if (bodyText.includes("no such table") || bodyText.includes("SQLITE_ERROR")) {
    return t("auth.dbNotInitialized", {
      defaultValue: "数据库未初始化或缺少数据表，请在终端执行 'npm run db:migrate:prod' 应用数据库迁移。"
    });
  }

  if (bodyText === "invalid_credentials" || bodyText === "user_not_found") {
    return t("auth.authFailed", "Authentication failed, please check your username or password.");
  }
  if (bodyText === "invalid_totp" || bodyText === "Invalid TOTP code") {
    return t("auth.invalidTotp", "Invalid TOTP verification code.");
  }
  if (bodyText === "invalid_turnstile" || bodyText === "turnstile_failed") {
    return t("auth.turnstileRequired", "Please complete Turnstile verification.");
  }
  if (bodyText === "geolocation_missing") {
    return t("auth.geolocationRequired", "Geolocation retrieval failed, please re-enter.");
  }
  if (bodyText === "username_exists" || bodyText === "The username is already taken") {
    return t("auth.usernameExists", "Username already exists.");
  }
  if (bodyText === "Invalid login identifier") {
    return t("auth.formatTipLoginIdentifier", "Please enter a valid username or user ID.");
  }
  if (bodyText === "No account found for this Passkey") {
    return t("auth.findUsernameNotFound", "No account found for this Passkey.");
  }
  if (bodyText === "Challenge expired, please try again") {
    return t("auth.findUsernameChallengeExpired", "Verification challenge expired, please try again.");
  }
  if (bodyText === "Passkey verification failed") {
    return t("auth.passkeyAuthFailed", "Passkey verification failed or was cancelled");
  }
  if (bodyText === "max_users_reached") {
    return t("auth.maxUsersReached", "当前系统已达到账号数量上限，无法创建新账号。");
  }
  if (bodyText === "registration_disabled") {
    return t("auth.registrationDisabledDesc", "当前系统已暂停开放新账号注册，请联系系统管理员获取账号。");
  }
  if (bodyText === "invite_code_required") {
    return t("auth.inviteCodeRequired", "请输入 6 位邀请码。");
  }
  if (bodyText === "invite_code_invalid" || bodyText === "invalid_invite_code_format") {
    return t("auth.inviteCodeInvalid", "邀请码无效，请检查是否为正确的 6 位大写字母或数字。");
  }
  if (bodyText === "invite_code_expired") {
    return t("auth.inviteCodeExpired", "该邀请码已过期。");
  }
  if (bodyText === "invite_code_exhausted") {
    return t("auth.inviteCodeExhausted", "该邀请码可用次数已耗尽。");
  }
  if (bodyText === "invite_code_exists") {
    return t("account.inviteCodeExists", "该邀请码已存在，请更换其他邀请码。");
  }
  if (bodyText === "passwordless_cannot_disable") {
    return t("account.mfa.passwordlessLockedHint", "当前为无密码账号，不可停用无密码登录；如需停用请先增加密码。");
  }
  if (bodyText === "cannot_remove_last_mfa_without_password") {
    return t("account.mfa.cannotRemoveLastWithoutPassword", "无密码账号至少需要保留一种多因素认证方式（通行密钥或 TOTP），请先增加密码后再操作。");
  }
  if (bodyText === "password_leaked") {
    return t("auth.passwordLeaked", "Your password has been leaked.");
  }
  if (
    bodyText === "jwt_secret_preset" ||
    bodyText.includes("jwt_secret_preset") ||
    bodyText.includes("is a documentation placeholder")
  ) {
    return t("auth.jwtSecretPreset", "检测到正在使用预设的 JWT_SECRET，请在环境变量中修改并替换为自定义安全密钥后重新部署。");
  }
  if (bodyText.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as {
        error?: string;
        isDbMissing?: boolean;
        isJwtSecretMissing?: boolean;
        message?: string;
      };
      if (parsed.error === "configuration_error") {
        if (parsed.isJwtSecretMissing) {
          return t("auth.jwtSecretMissing", "缺少 JWT_SECRET，请在环境变量或 .dev.vars 中配置安全密钥。");
        }
        if (parsed.message) {
          return parsed.message;
        }
      }
      if (parsed.message && typeof parsed.message === "string") {
        if (parsed.message === "Invalid TOTP code") {
          return t("auth.invalidTotp", "Invalid TOTP verification code.");
        }
        return parsed.message;
      }
    } catch {
      // Fall through to plain-text error matching
    }
  }

  if (
    bodyText === "jwt_secret_missing" ||
    bodyText.includes("jwt_secret_missing") ||
    bodyText.includes('"isJwtSecretMissing":true') ||
    bodyText.includes('"isJwtSecretMissing": true') ||
    bodyText.includes("JWT_SECRET is missing") ||
    bodyText.includes("JWT_SECRET secret variable")
  ) {
    return t("auth.jwtSecretMissing", "缺少 JWT_SECRET，请在环境变量或 .dev.vars 中配置安全密钥。");
  }
  if (bodyText === "jwt_secret_invalid") {
    return t("auth.jwtSecretInvalid", "JWT_SECRET 密钥格式无效，请检查配置。");
  }

  // If bodyText is short and doesn't contain HTML markup, return it directly
  if (bodyText && bodyText.length < 200 && !bodyText.includes("<") && !bodyText.includes(">")) {
    return bodyText;
  }

  return t("auth.authFailed", "Authentication failed, please check your username or password.");
}

/**
 * Dynamically injects the Cloudflare Turnstile verification script into the document head.
 * Ensures the callback is registered and the script is loaded only once.
 *
 * @param onLoad - Callback function to invoke when Turnstile SDK is loaded and ready.
 */
export function loadTurnstileScript(onLoad: () => void): void {
  if (window.turnstile) {
    onLoad();
    return;
  }
  window.onloadTurnstileCallback = onLoad;
  if (!document.querySelector('script[src*="turnstile/v0/api.js"]')) {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onloadTurnstileCallback";
    script.async = true;
    script.defer = true;
    const nonce = (window as any).DNS_WORKER_CONFIG?.nonce;
    if (nonce) {
      script.nonce = nonce;
    }
    document.head.appendChild(script);
  }
}

/**
 * Hashes a TOTP token code with a given UUID salt using SHA-256 for secure transport.
 *
 * @param token - The 6-digit TOTP token.
 * @param salt - The random UUID salt.
 * @returns Hex-encoded SHA-256 hash string.
 */
export async function hashTotpToken(token: string, salt: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(token + salt);
  let hashBuffer: ArrayBuffer | null = null;
  try {
    hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  } finally {
    zeroizeBuffers(msgBuffer, hashBuffer);
  }
}

/**
 * Hashes a password on the client side using PBKDF2 with SHA-256 (600,000 iterations).
 *
 * @param password - The raw password.
 * @param salt - The salt (usually the username, lowercase).
 * @param iterations - The number of iterations (default 600000).
 * @returns Hex-encoded client hash string (length 64, >= 256 bits).
 */
export async function hashPasswordClient(password: string, salt: string, iterations: number = 600000): Promise<string> {
  const encoder = new TextEncoder();
  // Normalize Unicode passphrases with NFC per NIST SP 800-63B-4 § 3.1.1.2 (no-op for ASCII)
  const passwordBuffer = encoder.encode(password.normalize("NFC"));
  const saltBuffer = encoder.encode(salt.toLowerCase());
  let hashBuffer: ArrayBuffer | null = null;

  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      passwordBuffer,
      "PBKDF2",
      false,
      ["deriveBits", "deriveKey"]
    );

    hashBuffer = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: saltBuffer,
        iterations: iterations,
        hash: "SHA-256"
      },
      baseKey,
      256
    );

    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  } finally {
    zeroizeBuffers(passwordBuffer, saltBuffer, hashBuffer);
  }
}

/**
 * Converts a hexadecimal string to a Uint8Array.
 */
export function hexToUint8Array(hexString: string): Uint8Array {
  const bytes = new Uint8Array(hexString.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hexString.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Derives the stored hash from the client hash using PBKDF2 with 100,000 iterations.
 * This matches the backend hashPassword(clientHash, 2) implementation.
 */
export async function deriveStoredHashClient(clientHash: string, saltHex: string): Promise<string> {
  const encoder = new TextEncoder();
  const passwordBuffer = encoder.encode(clientHash);
  const salt = hexToUint8Array(saltHex);
  let hashBuffer: ArrayBuffer | null = null;
  let combined: Uint8Array | null = null;

  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      passwordBuffer,
      "PBKDF2",
      false,
      ["deriveBits", "deriveKey"]
    );

    hashBuffer = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: salt as any,
        iterations: 100000,
        hash: "SHA-256"
      },
      baseKey,
      256
    );

    combined = new Uint8Array(salt.length + hashBuffer.byteLength);
    combined.set(salt);
    combined.set(new Uint8Array(hashBuffer), salt.length);

    return btoa(String.fromCharCode(...combined));
  } finally {
    zeroizeBuffers(passwordBuffer, salt, hashBuffer, combined);
  }
}

/**
 * Computes the HMAC-SHA256 signature of the given data using the specified key.
 * Returns a hex-encoded signature.
 */
export async function hmacSha256(key: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyBuffer = encoder.encode(key);
  const dataBuffer = encoder.encode(data);
  let signature: ArrayBuffer | null = null;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBuffer,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    signature = await crypto.subtle.sign("HMAC", cryptoKey, dataBuffer);
    return Array.from(new Uint8Array(signature))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  } finally {
    zeroizeBuffers(keyBuffer, dataBuffer, signature);
  }
}

/**
 * Computes the PBKDF2 client hash of a 4-digit PIN for session locking (legacy v1),
 * retained for unlocking pre-v2 PBKDF2-stretched PIN accounts.
 */
export async function hashPin(pin: string, salt: string): Promise<string> {
  return hashPasswordClient(pin, salt);
}

/**
 * Computes the fast v2 PIN verifier (`"v2:" + SHA-256(pin:userId)`) without 600k PBKDF2 iterations,
 * because a 4-digit PIN (10,000 combinations) relies on server-side nonce challenge and 3-try lockout.
 *
 * @param pin - 4-digit numeric PIN.
 * @param userId - Account user ID used as domain-separation salt.
 * @returns Prefixed v2 verifier string (`v2:<64-hex>`).
 */
export async function hashPinV2(pin: string, userId: string): Promise<string> {
  const hashHex = await hashTotpToken(pin, `:${userId}`);
  return `v2:${hashHex}`;
}

/**
 * Legacy helper retained for pre-v2 PBKDF2-stretched PIN nonce challenges.
 */
export async function hashChallenge(pinHash: string, nonce: string): Promise<string> {
  return hashPasswordClient(pinHash, nonce, 10000);
}

import {
  generateMnemonic128,
  validateMnemonic128,
  validateLegacyRecoveryGroup,
  validateLegacy30DigitKey,
  validateRecoveryKeyInput,
  normalizeRecoveryKeyForHash,
  isWordInBip39List,
  splitMnemonicWords,
  suggestBip39Words,
  detectRecoveryKeyFormat,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  LEGACY_RECOVERY_DIGIT_COUNT,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationReason,
  type RecoveryKeyValidationResult,
} from "../../../src/lib/crypto/bip39";

export {
  generateMnemonic128,
  validateMnemonic128,
  validateLegacyRecoveryGroup,
  validateLegacy30DigitKey,
  validateRecoveryKeyInput,
  normalizeRecoveryKeyForHash,
  isWordInBip39List,
  splitMnemonicWords,
  suggestBip39Words,
  detectRecoveryKeyFormat,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  LEGACY_RECOVERY_DIGIT_COUNT,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationReason,
  type RecoveryKeyValidationResult,
};

/**
 * Validates a single 6-digit recovery key group using the Modulo 11 check algorithm.
 * Returns true if the 6-digit number is divisible by 11 with remainder 0.
 *
 * @param group - 6-digit numeric string
 * @returns boolean indicating validity
 */
export function validateRecoveryGroup(group: string): boolean {
  return validateLegacyRecoveryGroup(group);
}

/**
 * Formats a raw recovery key (either 12-word BIP-39 mnemonic or 30-digit legacy string).
 *
 * @param raw - Raw recovery key string
 * @returns Formatted recovery key
 */
export function formatRecoveryKey(raw: string): string {
  if (/[a-z]/i.test(raw)) {
    return splitMnemonicWords(raw).slice(0, MNEMONIC_WORD_COUNT).join(" ");
  }
  const digits = raw.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_DIGIT_COUNT);
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += 6) {
    groups.push(digits.slice(i, i + 6));
  }
  return groups.join("-");
}

