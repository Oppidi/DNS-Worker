import { zeroizeBuffer } from "../../../utils/memory";
import { normalizeRecoveryKeyForHash } from "../bip39";

/**
 * @file recovery.ts
 * @description Key Encryption Key (KEK) derivation from high-entropy recovery keys via HKDF-SHA256,
 * retaining PBKDF2-HMAC-SHA256 backward compatibility for pre-migration wrapped blobs.
 */

export type RecoveryKekScheme = "hkdf-v1" | "pbkdf2-v1";

/** Salt prefix stored alongside new HKDF-SHA256 recovery key wraps. */
export const RECOVERY_HKDF_SALT_PREFIX = "hkdf-v1:";

/**
 * Encodes raw random salt bytes with the HKDF-v1 scheme marker.
 *
 * @param saltBytes - 16-byte random salt.
 * @param toBase64 - Base64 encoder function.
 * @returns Prefixed salt string for persistence.
 */
export function encodeRecoveryHkdfSalt(
  saltBytes: Uint8Array,
  toBase64: (buf: Uint8Array) => string
): string {
  return `${RECOVERY_HKDF_SALT_PREFIX}${toBase64(saltBytes)}`;
}

/**
 * Decodes a stored recovery salt string and determines which KEK derivation scheme wrapped it.
 *
 * @param storedSalt - Stored salt string (prefixed with `hkdf-v1:` or legacy raw Base64).
 * @param fromBase64 - Base64 decoder function.
 * @returns Raw salt bytes and resolved KDF scheme.
 */
export function decodeRecoverySalt(
  storedSalt: string,
  fromBase64: (b64: string) => Uint8Array
): { salt: Uint8Array; scheme: RecoveryKekScheme } {
  if (storedSalt.startsWith(RECOVERY_HKDF_SALT_PREFIX)) {
    return {
      salt: fromBase64(storedSalt.slice(RECOVERY_HKDF_SALT_PREFIX.length)),
      scheme: "hkdf-v1",
    };
  }
  return {
    salt: fromBase64(storedSalt),
    scheme: "pbkdf2-v1",
  };
}

/**
 * Derives a 256-bit Key Encryption Key (KEK) from a normalized plaintext Recovery Key.
 * Uses single-pass HKDF-SHA256 for `"hkdf-v1"` (~82-bit entropy recovery keys need no slow stretching),
 * and falls back to 100,000-round PBKDF2-HMAC-SHA256 for legacy `"pbkdf2-v1"` blobs.
 *
 * @param plaintextRecoveryKey - Plaintext 30-digit or raw recovery key.
 * @param salt - Decoded 16-byte random salt.
 * @param scheme - KDF scheme (`"hkdf-v1"` default or `"pbkdf2-v1"` for legacy unwrap).
 * @returns CryptoKey for AES-GCM wrap/unwrap.
 */
export async function deriveRecoveryKek(
  plaintextRecoveryKey: string,
  salt: Uint8Array,
  scheme: RecoveryKekScheme = "hkdf-v1"
): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  const normalized = normalizeRecoveryKeyForHash(plaintextRecoveryKey);
  const data = new TextEncoder().encode(normalized);

  try {
    if (scheme === "hkdf-v1") {
      const ikm = await subtle.importKey("raw", data, { name: "HKDF" }, false, ["deriveKey"]);
      return await subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: salt as BufferSource,
          info: new TextEncoder().encode("obex-recovery-kek-v1"),
        },
        ikm,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
    }

    const baseKey = await subtle.importKey("raw", data, { name: "PBKDF2" }, false, ["deriveKey"]);
    return await subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: salt as BufferSource,
        iterations: 100000,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    zeroizeBuffer(data);
  }
}
