import { zeroizeBuffers } from "../memory";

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
