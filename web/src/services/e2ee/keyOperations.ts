/**
 * @file keyOperations.ts
 * @description Local cryptographic key generation, wrapping, and unwrapping operations for Web Client E2EE.
 */

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { toBase64 } from "./crypto";
import type { UnlockedPrivateKey } from "./types";
import { zeroizeBuffer } from "../../utils/memory";

export interface GeneratedPqcPayload {
  publicKeyPayload: {
    alg: "ML-KEM-1024";
    pqc_pk: string;
  };
  privateKeyObj: UnlockedPrivateKey;
}

export interface LegacyKeyCarryover {
  legacyV2SeedBase64?: string;
  legacyKey?: JsonWebKey;
}

/**
 * Generates a CNSA 2.0 pure ML-KEM-1024 keypair from a 64-byte CSPRNG seed,
 * optionally carrying forward legacy v2 (P256-MLKEM768) and v1 (P-256) keys for historical log decryption.
 */
export function generatePqcKeyPairPayload(
  carryover?: JsonWebKey | LegacyKeyCarryover
): GeneratedPqcPayload {
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const pqcKeys = ml_kem1024.keygen(seed);
  try {
    const publicKeyPayload = {
      alg: "ML-KEM-1024" as const,
      pqc_pk: toBase64(pqcKeys.publicKey),
    };
    const legacyOptions: LegacyKeyCarryover =
      carryover && "kty" in carryover
        ? { legacyKey: carryover as JsonWebKey }
        : (carryover as LegacyKeyCarryover) || {};

    const privateKeyObj: UnlockedPrivateKey = {
      alg: "ML-KEM-1024",
      seedBase64: toBase64(seed),
      ...(legacyOptions.legacyV2SeedBase64 ? { legacyV2SeedBase64: legacyOptions.legacyV2SeedBase64 } : {}),
      ...(legacyOptions.legacyKey ? { legacyKey: legacyOptions.legacyKey } : {}),
    };

    return { publicKeyPayload, privateKeyObj };
  } finally {
    zeroizeBuffer(seed);
    zeroizeBuffer(pqcKeys.secretKey);
  }
}

/**
 * Encrypts and wraps an UnlockedPrivateKey with a Passkey-derived KEK via AES-GCM.
 */
export async function wrapPrivateKeyWithKek(
  kek: Uint8Array | ArrayBuffer,
  privateKeyObj: UnlockedPrivateKey
): Promise<{ encryptedSk: string; iv: string }> {
  const kekKey = await crypto.subtle.importKey(
    "raw",
    kek as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(privateKeyObj));
  try {
    const encryptedBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      kekKey,
      plaintext
    );

    return {
      encryptedSk: toBase64(encryptedBuf),
      iv: toBase64(iv),
    };
  } finally {
    zeroizeBuffer(plaintext);
  }
}

/**
 * Decrypts and unwraps an UnlockedPrivateKey with a primary and optional fallback KEK via AES-GCM.
 */
export async function unwrapPrivateKeyWithKek(
  kek: Uint8Array | ArrayBuffer,
  altKek: Uint8Array | ArrayBuffer | undefined,
  ciphertextBuf: Uint8Array,
  ivBuf: Uint8Array
): Promise<UnlockedPrivateKey> {
  let decryptedBuf: ArrayBuffer | null = null;

  try {
    const kekKey = await crypto.subtle.importKey(
      "raw",
      kek as BufferSource,
      { name: "AES-GCM" },
      false,
      ["decrypt"]
    );
    decryptedBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ivBuf as BufferSource },
      kekKey,
      ciphertextBuf as BufferSource
    );
  } catch {
    if (altKek) {
      try {
        const altKekKey = await crypto.subtle.importKey(
          "raw",
          altKek as BufferSource,
          { name: "AES-GCM" },
          false,
          ["decrypt"]
        );
        decryptedBuf = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: ivBuf as BufferSource },
          altKekKey,
          ciphertextBuf as BufferSource
        );
      } catch {}
    }
    if (!decryptedBuf) {
      throw new Error("Failed to decrypt private key with this Passkey. Please unlock using your Recovery Key.");
    }
  }

  try {
    return JSON.parse(new TextDecoder().decode(decryptedBuf)) as UnlockedPrivateKey;
  } finally {
    zeroizeBuffer(decryptedBuf);
  }
}
