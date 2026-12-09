/**
 * @file keyCompatibility.ts
 * @description Shared pure helpers for summarizing unlocked private key capabilities,
 * carrying forward historical keys during rotation, and verifying server public key compatibility.
 */

import type { LegacyKeyCarryover } from "./keyOperations";
import type { PqcAlgorithm, UnlockedPrivateKey } from "./types";

export type E2eeKeyAlgorithm = PqcAlgorithm | "ECDH-P256";

export interface UnlockedKeySummary {
  keyAlg: E2eeKeyAlgorithm | null;
  hasLegacyV2: boolean;
}

/**
 * Extracts non-secret algorithm capability metadata from an unlocked private key.
 *
 * @param privKey - Currently unlocked account or profile private key
 * @returns Non-secret algorithm descriptor suitable for main-thread UI state
 */
export function summarizeUnlockedKey(privKey?: UnlockedPrivateKey | null): UnlockedKeySummary {
  if (!privKey) {
    return { keyAlg: null, hasLegacyV2: false };
  }
  if ("seedBase64" in privKey) {
    return {
      keyAlg: privKey.alg || "P256-MLKEM768",
      hasLegacyV2: Boolean(privKey.legacyV2SeedBase64),
    };
  }
  return { keyAlg: "ECDH-P256", hasLegacyV2: false };
}

/**
 * Collects historical v2 (`P256-MLKEM768`) and v1 (`ECDH-P256`) key material from an active
 * key so users can continue decrypting older DNS logs after rotating to CNSA 2.0 `ML-KEM-1024`.
 *
 * @param currentKey - Existing unlocked account key prior to rotation
 * @returns Legacy key material to embed in the newly generated key payload
 */
export function extractLegacyCarryover(currentKey?: UnlockedPrivateKey | null): LegacyKeyCarryover {
  if (!currentKey) return {};
  if ("kty" in currentKey) {
    return { legacyKey: currentKey as JsonWebKey };
  }
  if ("seedBase64" in currentKey) {
    return {
      legacyV2SeedBase64:
        currentKey.alg === "ML-KEM-1024" ? currentKey.legacyV2SeedBase64 : currentKey.seedBase64,
      legacyKey: currentKey.legacyKey,
    };
  }
  return {};
}

/**
 * Checks whether an unlocked key summary satisfies the algorithm required by the server's
 * active public key JSON descriptor.
 *
 * @param summary - Active unlocked key capability descriptor
 * @param serverPublicKeyJson - Serialized public key stored on the server
 * @returns True if the unlocked key can decrypt new logs produced under the server key
 */
export function isKeyDescriptorCompatibleWithServer(
  summary: UnlockedKeySummary,
  serverPublicKeyJson?: string | null
): boolean {
  if (!summary.keyAlg) return false;
  if (!serverPublicKeyJson) return true;

  try {
    const parsed =
      typeof serverPublicKeyJson === "string"
        ? (JSON.parse(serverPublicKeyJson) as Record<string, unknown>)
        : (serverPublicKeyJson as Record<string, unknown>);

    const serverAlg: E2eeKeyAlgorithm =
      parsed.alg === "ML-KEM-1024"
        ? "ML-KEM-1024"
        : parsed.alg === "P256-MLKEM768" || Boolean(parsed.pqc_pk)
          ? "P256-MLKEM768"
          : "ECDH-P256";

    if (serverAlg === "ML-KEM-1024") {
      return summary.keyAlg === "ML-KEM-1024";
    }
    if (serverAlg === "P256-MLKEM768") {
      return summary.keyAlg === "P256-MLKEM768" || summary.hasLegacyV2;
    }
    return true;
  } catch {
    return true;
  }
}
