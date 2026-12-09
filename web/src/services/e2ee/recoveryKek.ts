/**
 * @file recoveryKek.ts
 * @description Key Encryption Key (KEK) derivation and private key wrapping / unwrapping
 * using 30-digit emergency recovery keys via HKDF-SHA256, retaining PBKDF2-HMAC-SHA256
 * backward compatibility for legacy wrapped recovery payloads.
 */

import type { UnlockedPrivateKey } from "./types";
import { toBase64, fromBase64 } from "./crypto";
import { zeroizeBuffer } from "../../utils/memory";
import { normalizeRecoveryKeyForHash } from "../../../../src/lib/crypto/bip39";

export type RecoveryKekScheme = "hkdf-v1" | "pbkdf2-v1";

/** Salt prefix stored alongside new HKDF-SHA256 recovery key wraps. */
export const RECOVERY_HKDF_SALT_PREFIX = "hkdf-v1:";

export interface WrappedRecoveryKey {
  encryptedSk: string;
  iv: string;
  salt: string;
}

/**
 * Decodes a stored recovery salt string and determines whether it uses `hkdf-v1` or legacy `pbkdf2-v1`.
 */
export function decodeRecoverySalt(storedSalt: string): { salt: Uint8Array; scheme: RecoveryKekScheme } {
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
 */
export async function deriveRecoveryKek(
  plaintextRecoveryKey: string,
  salt: Uint8Array,
  scheme: RecoveryKekScheme = "hkdf-v1"
): Promise<CryptoKey> {
  const normalized = normalizeRecoveryKeyForHash(plaintextRecoveryKey);
  const data = new TextEncoder().encode(normalized);

  try {
    if (scheme === "hkdf-v1") {
      const ikm = await crypto.subtle.importKey("raw", data, { name: "HKDF" }, false, ["deriveKey"]);
      return await crypto.subtle.deriveKey(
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

    const baseKey = await crypto.subtle.importKey("raw", data, { name: "PBKDF2" }, false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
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

/**
 * Wraps (encrypts) the private key using an HKDF-SHA256 Recovery Key KEK.
 */
export async function wrapPrivateKeyWithRecoveryKey(
  privateKey: UnlockedPrivateKey,
  plaintextRecoveryKey: string
): Promise<WrappedRecoveryKey> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveRecoveryKek(plaintextRecoveryKey, salt, "hkdf-v1");

  const plaintext = new TextEncoder().encode(JSON.stringify(privateKey));
  try {
    const ciphertextBuffer = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      kek,
      plaintext
    );

    return {
      encryptedSk: toBase64(ciphertextBuffer),
      iv: toBase64(iv),
      salt: `${RECOVERY_HKDF_SALT_PREFIX}${toBase64(salt)}`,
    };
  } finally {
    zeroizeBuffer(plaintext);
  }
}

/**
 * Unwraps (decrypts) the private key using a Recovery Key KEK, automatically supporting
 * both `"hkdf-v1"` and legacy `"pbkdf2-v1"` wrapped formats.
 */
export async function unwrapPrivateKeyWithRecoveryKey(
  encryptedSkBase64: string,
  ivBase64: string,
  saltBase64: string,
  plaintextRecoveryKey: string
): Promise<UnlockedPrivateKey> {
  const { salt, scheme } = decodeRecoverySalt(saltBase64);
  const iv = fromBase64(ivBase64);
  const ciphertext = fromBase64(encryptedSkBase64);
  const kek = await deriveRecoveryKek(plaintextRecoveryKey, salt, scheme);

  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    kek,
    ciphertext as BufferSource
  );

  try {
    return JSON.parse(new TextDecoder().decode(decryptedBuffer)) as UnlockedPrivateKey;
  } finally {
    zeroizeBuffer(decryptedBuffer);
  }
}
