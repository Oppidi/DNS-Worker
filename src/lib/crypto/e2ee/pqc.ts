/**
 * @file pqc.ts
 * @description Post-Quantum Cryptography primitives: CNSA 2.0 pure ML-KEM-1024 (NIST FIPS 203)
 * with HKDF-SHA384, plus backward-compatible P256-MLKEM768 decryption/encapsulation helpers.
 */

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { ml_kem768_p256 } from "@noble/post-quantum/hybrid.js";
import {
  CompactEncryptedLogPayload,
  PqcAlgorithm,
  PqcKeyPair,
  SensitiveLogData,
  WrappedKeyData,
  RecoveryWrappedKeyData
} from './types';
import { toBase64, fromBase64 } from './base64';
import {
  deriveRecoveryKek,
  decodeRecoverySalt,
  encodeRecoveryHkdfSalt,
} from './recovery';
import { zeroizeBuffer } from '../../../utils/memory';

/**
 * Generates a CNSA 2.0 pure ML-KEM-1024 key pair from a 64-byte CSPRNG seed.
 *
 * @returns Object with `alg: "ML-KEM-1024"`, 1568-byte Base64 public key, and 64-byte Base64 seed.
 */
export function generatePqcLogKeyPair(): PqcKeyPair {
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const keys = ml_kem1024.keygen(seed);
  try {
    return {
      alg: "ML-KEM-1024",
      publicKeyBase64: toBase64(keys.publicKey),
      secretKeyBase64: toBase64(seed),
    };
  } finally {
    zeroizeBuffer(seed);
    zeroizeBuffer(keys.secretKey);
  }
}

/**
 * Encapsulates a shared secret using recipient's ML-KEM-1024 (1,568 B) or legacy P256-MLKEM768 (1,249 B) public key.
 *
 * @param publicKeyBytes - Encoded recipient public key bytes.
 * @param alg - Optional explicit algorithm hint; inferred from byte length if omitted.
 * @returns KEM ciphertext (Base64: 1,568 B for ML-KEM-1024, 1,153 B for v2) and 32-byte shared secret.
 */
export function encapsulatePqcDek(
  publicKeyBytes: Uint8Array,
  alg?: PqcAlgorithm
): {
  kemCtBase64: string;
  kemCtBytes: Uint8Array;
  sharedSecret: Uint8Array;
} {
  const resolvedAlg: PqcAlgorithm =
    alg ?? (publicKeyBytes.byteLength === 1568 ? "ML-KEM-1024" : "P256-MLKEM768");

  const res =
    resolvedAlg === "ML-KEM-1024"
      ? ml_kem1024.encapsulate(publicKeyBytes)
      : ml_kem768_p256.encapsulate(publicKeyBytes);

  return {
    kemCtBase64: toBase64(res.cipherText),
    kemCtBytes: res.cipherText,
    sharedSecret: res.sharedSecret,
  };
}

/**
 * Decapsulates a shared secret using recipient's ML-KEM-1024 seed/secret key or legacy P256-MLKEM768 seed.
 *
 * @param kemCtBytes - Encapsulated ciphertext bytes.
 * @param secretKeyOrSeedBytes - 64-byte seed or 3,168-byte secret key (ML-KEM-1024), or 32-byte seed (v2).
 * @param alg - Optional explicit algorithm hint; inferred from ciphertext length if omitted.
 * @returns 32-byte shared secret.
 */
export function decapsulatePqcDek(
  kemCtBytes: Uint8Array,
  secretKeyOrSeedBytes: Uint8Array,
  alg?: PqcAlgorithm
): Uint8Array {
  const resolvedAlg: PqcAlgorithm =
    alg ?? (kemCtBytes.byteLength === 1568 ? "ML-KEM-1024" : "P256-MLKEM768");

  if (resolvedAlg === "ML-KEM-1024") {
    if (secretKeyOrSeedBytes.byteLength === 64) {
      const expanded = ml_kem1024.keygen(secretKeyOrSeedBytes);
      try {
        return ml_kem1024.decapsulate(kemCtBytes, expanded.secretKey);
      } finally {
        zeroizeBuffer(expanded.secretKey);
      }
    }
    return ml_kem1024.decapsulate(kemCtBytes, secretKeyOrSeedBytes);
  }

  return ml_kem768_p256.decapsulate(kemCtBytes, secretKeyOrSeedBytes);
}

/**
 * Derives a 256-bit AES-GCM DEK from a 32-byte KEM shared secret via HKDF.
 * Defaults to SHA-256 / `obex-pqc-dek-v2` for backward compatibility; use `deriveCnsa2DekFromSharedSecret`
 * for CNSA 2.0 ML-KEM-1024 (`SHA-384` / `obex-cnsa2-dek-v3`).
 *
 * @param sharedSecret - 32-byte high-entropy shared secret.
 * @param hash - HKDF digest algorithm (`"SHA-256"` or `"SHA-384"`).
 * @param info - Domain separation context string.
 * @returns Non-extractable AES-256-GCM CryptoKey handle.
 */
export async function deriveDekFromSharedSecret(
  sharedSecret: Uint8Array,
  hash: "SHA-256" | "SHA-384" = "SHA-256",
  info: string = "obex-pqc-dek-v2"
): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  const hkdfKey = await subtle.importKey(
    "raw",
    sharedSecret as BufferSource,
    { name: "HKDF" },
    false,
    ["deriveKey"]
  );

  return await subtle.deriveKey(
    {
      name: "HKDF",
      hash,
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(info),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Derives a 256-bit AES-GCM DEK for CNSA 2.0 ML-KEM-1024 (`v3`) via HKDF-SHA384.
 *
 * @param sharedSecret - 32-byte ML-KEM-1024 shared secret.
 * @returns Non-extractable AES-256-GCM CryptoKey handle.
 */
export async function deriveCnsa2DekFromSharedSecret(sharedSecret: Uint8Array): Promise<CryptoKey> {
  return deriveDekFromSharedSecret(sharedSecret, "SHA-384", "obex-cnsa2-dek-v3");
}

/**
 * Encrypts sensitive DNS log data using a pre-derived AES-256-GCM DEK.
 * Produces a minimal compact payload containing only iv and ciphertext.
 *
 * @param dek 256-bit AES-GCM CryptoKey
 * @param sensitiveData Plaintext sensitive DNS log fields
 * @returns JSON-serialized CompactEncryptedLogPayload ({ iv, ciphertext })
 */
export async function encryptSensitiveLogDataWithDek(
  dek: CryptoKey,
  sensitiveData: SensitiveLogData
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(sensitiveData));
  try {
    const ciphertextBuffer = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      dek,
      plaintextBytes
    );

    const payload: CompactEncryptedLogPayload = {
      iv: toBase64(iv),
      ciphertext: toBase64(ciphertextBuffer),
    };

    return JSON.stringify(payload);
  } finally {
    zeroizeBuffer(plaintextBytes);
  }
}

/**
 * Decrypts sensitive DNS log data using a pre-derived AES-256-GCM DEK.
 *
 * @param dek 256-bit AES-GCM CryptoKey
 * @param encryptedPayloadStr JSON-serialized CompactEncryptedLogPayload ({ iv, ciphertext })
 * @returns Plaintext SensitiveLogData
 */
export async function decryptSensitiveLogDataWithDek(
  dek: CryptoKey,
  encryptedPayloadStr: string
): Promise<SensitiveLogData> {
  const payload: CompactEncryptedLogPayload = JSON.parse(encryptedPayloadStr);
  const iv = fromBase64(payload.iv);
  const ciphertext = fromBase64(payload.ciphertext);

  const decryptedBytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    dek,
    ciphertext as BufferSource
  );

  try {
    return JSON.parse(new TextDecoder().decode(decryptedBytes)) as SensitiveLogData;
  } finally {
    zeroizeBuffer(decryptedBytes);
  }
}

/**
 * Wraps (encrypts) the user's 32-byte PQC secret key seed with a Passkey-derived Key Encryption Key (KEK).
 *
 * @param secretKeyBytes 32-byte PQC secret key seed
 * @param kekRaw 256-bit raw key derived from Passkey assertion / PRF
 * @returns Base64-encoded encrypted secret key and IV
 */
export async function wrapPqcPrivateKeyWithKek(
  secretKeyBytes: Uint8Array,
  kekRaw: Uint8Array
): Promise<WrappedKeyData> {
  const subtle = crypto.subtle;
  const kek = await subtle.importKey(
    "raw",
    kekRaw as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuffer = await subtle.encrypt(
    { name: "AES-GCM", iv },
    kek,
    secretKeyBytes as BufferSource
  );

  return {
    encryptedSk: toBase64(encryptedBuffer),
    iv: toBase64(iv),
  };
}

/**
 * Unwraps (decrypts) the user's 32-byte PQC secret key seed using a Passkey-derived Key Encryption Key (KEK).
 *
 * @param encryptedSkBase64 Base64-encoded encrypted secret key
 * @param ivBase64 Base64-encoded IV
 * @param kekRaw 256-bit raw key derived from Passkey assertion / PRF
 * @returns 32-byte PQC secret key seed
 */
export async function unwrapPqcPrivateKeyWithKek(
  encryptedSkBase64: string,
  ivBase64: string,
  kekRaw: Uint8Array
): Promise<Uint8Array> {
  const subtle = crypto.subtle;
  const kek = await subtle.importKey(
    "raw",
    kekRaw as BufferSource,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );

  const iv = fromBase64(ivBase64);
  const ciphertext = fromBase64(encryptedSkBase64);

  const decryptedBuffer = await subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    kek,
    ciphertext as BufferSource
  );

  return new Uint8Array(decryptedBuffer);
}

/**
 * Wraps (encrypts) the user's 32-byte PQC secret key seed using a Recovery Key KEK.
 *
 * @param secretKeyBytes 32-byte PQC secret key seed
 * @param plaintextRecoveryKey Plaintext recovery key
 * @returns Base64 encoded encryptedSk, iv, and salt
 */
export async function wrapPqcPrivateKeyWithRecoveryKey(
  secretKeyBytes: Uint8Array,
  plaintextRecoveryKey: string
): Promise<RecoveryWrappedKeyData> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveRecoveryKek(plaintextRecoveryKey, salt, "hkdf-v1");

  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    kek,
    secretKeyBytes as BufferSource
  );

  return {
    encryptedSk: toBase64(ciphertextBuffer),
    iv: toBase64(iv),
    salt: encodeRecoveryHkdfSalt(salt, toBase64),
  };
}

/**
 * Unwraps (decrypts) the user's 32-byte PQC secret key seed using their Recovery Key.
 *
 * @param encryptedSkBase64 Base64 encoded encrypted secret key
 * @param ivBase64 Base64 encoded IV
 * @param saltBase64 Prefixed HKDF salt (`hkdf-v1:...`) or legacy Base64 salt
 * @param plaintextRecoveryKey Plaintext recovery key entered by user
 * @returns 32-byte PQC secret key seed
 */
export async function unwrapPqcPrivateKeyWithRecoveryKey(
  encryptedSkBase64: string,
  ivBase64: string,
  saltBase64: string,
  plaintextRecoveryKey: string
): Promise<Uint8Array> {
  const { salt, scheme } = decodeRecoverySalt(saltBase64, fromBase64);
  const iv = fromBase64(ivBase64);
  const ciphertext = fromBase64(encryptedSkBase64);
  const kek = await deriveRecoveryKek(plaintextRecoveryKey, salt, scheme);

  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    kek,
    ciphertext as BufferSource
  );

  return new Uint8Array(decryptedBuffer);
}
