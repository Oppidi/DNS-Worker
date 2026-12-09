/**
 * @file e2ee.ts
 * @description Zero-Knowledge End-to-End Encryption (E2EE) cryptographic primitives.
 * Re-exports types, base64, recovery, classic ECDH, and post-quantum PQC hybrid encryption modules.
 */

export * from './e2ee/types';
export * from './e2ee/base64';
export * from './e2ee/recovery';
export * from './e2ee/classic';
export * from './e2ee/pqc';

import { fromBase64 } from './e2ee/base64';

/**
 * Validates that a client-supplied E2EE public key is a valid 1,568-byte pure ML-KEM-1024
 * (CNSA 2.0 / FIPS 203) public key. Optionally permits legacy 1,249-byte P256-MLKEM768 or
 * classical ECDH P-256 JWK keys when explicitly requested for compatibility verification.
 *
 * @param rawPublicKey - Parsed object or JSON string representing the client E2EE public key.
 * @param options - Optional validation flags (`allowLegacyV2`, `allowLegacyClassical` default to `false`).
 * @returns True if the public key matches the permitted algorithm and exact byte length.
 */
export function isValidE2eePublicKey(
  rawPublicKey: unknown,
  options?: { allowLegacyV2?: boolean; allowLegacyClassical?: boolean }
): boolean {
  let parsed: unknown = rawPublicKey;
  if (typeof rawPublicKey === 'string') {
    try {
      parsed = JSON.parse(rawPublicKey);
    } catch {
      return false;
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return false;
  }

  const obj = parsed as Record<string, unknown>;
  if ('pqc_pk' in obj) {
    if (typeof obj.pqc_pk !== 'string') {
      return false;
    }
    try {
      const bytes = fromBase64(obj.pqc_pk);
      if (obj.alg === 'ML-KEM-1024') {
        return bytes.byteLength === 1568;
      }
      if (options?.allowLegacyV2 && obj.alg === 'P256-MLKEM768') {
        return bytes.byteLength === 1249;
      }
      return false;
    } catch {
      return false;
    }
  }

  if (options?.allowLegacyClassical && obj.kty === 'EC') {
    return (
      obj.crv === 'P-256' &&
      typeof obj.x === 'string' &&
      obj.x.length >= 40 &&
      typeof obj.y === 'string' &&
      obj.y.length >= 40
    );
  }

  return false;
}
