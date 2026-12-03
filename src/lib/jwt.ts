import { zeroizeBuffers } from "../utils/memory";

export function base64urlEncode(buf: ArrayBuffer | Uint8Array | string): string {
  let stringToEncode = "";
  if (typeof buf === "string") {
    stringToEncode = buf;
  } else {
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.byteLength; i++) {
      stringToEncode += String.fromCharCode(bytes[i]);
    }
  }
  return btoa(stringToEncode)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function base64urlDecode(str: string): Uint8Array {
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export function stringToUint8Array(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

/** Minimum accepted JWT_SECRET length. The built-in generator produces 64 characters. */
export const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Placeholder values from documentation, wrangler.toml, and template files.
 * A deployment that kept one of these has a publicly known secret.
 */
export const PLACEHOLDER_JWT_SECRETS = new Set([
  "your_secure_random_string_here",
  "您的随机安全JWT密钥",
  "您的隨機安全JWT金鑰",
  "replace_with_a_secure_random_jwt_secret_string_32chars_min",
]);

/**
 * Checks whether the JWT secret is missing or empty.
 */
export function isMissingJwtSecret(secret: string | undefined | null): boolean {
  if (typeof secret !== "string") return true;
  return secret.trim().length === 0;
}

/**
 * Checks whether the JWT secret is a default preset or documentation placeholder.
 */
export function isPresetJwtSecret(secret: string | undefined | null): boolean {
  if (typeof secret !== "string") return false;
  return PLACEHOLDER_JWT_SECRETS.has(secret.trim());
}

/**
 * Returns detailed status of JWT_SECRET configuration:
 * - "valid": Configured with a non-preset string
 * - "preset": Configured with a documentation or default template preset string
 * - "missing": Not configured or empty string
 */
export function getJwtSecretStatus(secret: string | undefined | null): "valid" | "preset" | "missing" {
  if (isMissingJwtSecret(secret)) return "missing";
  if (isPresetJwtSecret(secret)) return "preset";
  return "valid";
}

/**
 * Whether JWT_SECRET is present and is not a documentation placeholder.
 * Does not block on string length to allow legacy deployments to continue operating.
 */
export function isUsableJwtSecret(secret: string | undefined | null): secret is string {
  return getJwtSecretStatus(secret) === "valid";
}

/**
 * Checks whether JWT_SECRET meets the recommended cryptographic length (>= 32 characters).
 * Shorter secrets are still usable to avoid breaking legacy deployments, but will trigger
 * a non-blocking warning in the administration dashboard and startup logs.
 */
export function isStrongJwtSecret(secret: string | undefined | null): boolean {
  if (!isUsableJwtSecret(secret)) return false;
  return secret.trim().length >= MIN_JWT_SECRET_LENGTH;
}

const JWT_KEY_SALT = "DNS_WORKER_JWT_KEY_SALT_v1";
const MAX_JWT_KEY_CACHE_SIZE = 16;

export type JwtSigningAlgorithm = "HS256" | "HS512";

/** Isolate-scoped CryptoKey cache avoiding repeated SHA-256 + importKey per HTTP request. */
const jwtKeyCache = new Map<string, CryptoKey>();

/**
 * Derives and caches a CryptoKey for JWT signing and verification.
 * Uses `HS256` by default to match the 256-bit derived HMAC key while supporting `"HS512"`
 * for verifying pre-migration tokens.
 *
 * @param secret - Raw secret configured in environment.
 * @param alg - HMAC JWT algorithm (`"HS256"` default or `"HS512"` for legacy verification).
 * @returns Cached or newly imported HMAC CryptoKey.
 */
export async function importJwtSecret(
  secret: string,
  alg: JwtSigningAlgorithm = "HS256"
): Promise<CryptoKey> {
  const cacheKey = `${alg}:${secret}`;
  const cached = jwtKeyCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const saltedData = new TextEncoder().encode(`${secret}:${JWT_KEY_SALT}`);
  let secretBytes: ArrayBuffer | null = null;
  try {
    secretBytes = await crypto.subtle.digest("SHA-256", saltedData);
    const hmacHash = alg === "HS512" ? "SHA-512" : "SHA-256";

    const imported = await crypto.subtle.importKey(
      "raw",
      secretBytes,
      { name: "HMAC", hash: hmacHash },
      false,
      ["sign", "verify"]
    );

    if (jwtKeyCache.size >= MAX_JWT_KEY_CACHE_SIZE) {
      const oldestKey = jwtKeyCache.keys().next().value;
      if (oldestKey !== undefined) {
        jwtKeyCache.delete(oldestKey);
      }
    }
    jwtKeyCache.set(cacheKey, imported);
    return imported;
  } finally {
    zeroizeBuffers(saltedData, secretBytes);
  }
}

function resolveKeyAlg(key: CryptoKey): JwtSigningAlgorithm {
  const algo = key.algorithm as { hash?: { name?: string } };
  return algo?.hash?.name === "SHA-512" ? "HS512" : "HS256";
}

export async function signJWT(payload: any, key: CryptoKey): Promise<string> {
  const alg = resolveKeyAlg(key);
  const header = { alg, typ: "JWT" };
  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    stringToUint8Array(dataToSign)
  );
  
  const encodedSignature = base64urlEncode(signatureBuffer);
  return `${dataToSign}.${encodedSignature}`;
}

export async function verifyJWT<T = any>(
  token: string,
  keyOrSecret: CryptoKey | string
): Promise<T | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let headerAlg: JwtSigningAlgorithm | null = null;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64urlDecode(encodedHeader))) as {
      alg?: unknown;
      typ?: unknown;
    };
    if (header?.alg === "HS256" || header?.alg === "HS512") {
      headerAlg = header.alg;
    }
  } catch {
    return null;
  }
  if (!headerAlg) {
    return null;
  }

  let verifyKey: CryptoKey;
  if (typeof keyOrSecret === "string") {
    verifyKey = await importJwtSecret(keyOrSecret, headerAlg);
  } else {
    if (resolveKeyAlg(keyOrSecret) !== headerAlg) {
      return null;
    }
    verifyKey = keyOrSecret;
  }

  const dataToVerify = `${encodedHeader}.${encodedPayload}`;
  const signatureBytes = base64urlDecode(encodedSignature);
  
  const isValid = await crypto.subtle.verify(
    "HMAC",
    verifyKey,
    signatureBytes,
    stringToUint8Array(dataToVerify)
  );
  
  if (!isValid) return null;
  
  try {
    const payloadBytes = base64urlDecode(encodedPayload);
    const payloadStr = new TextDecoder().decode(payloadBytes);
    const payload = JSON.parse(payloadStr) as any;
    
    // Check expiry
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) {
      return null;
    }
    
    return payload as T;
  } catch (e) {
    return null;
  }
}
