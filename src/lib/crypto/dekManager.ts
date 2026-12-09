/**
 * @file dekManager.ts
 * @description Zero-Knowledge Post-Quantum DEK (Data Encryption Key) Lifecycle Manager.
 * Operates as an independent key producer: generates and rotates ML-KEM-1024 / legacy v2 KEM keys per isolate,
 * persists kem_keys (containing ONLY client-decapsulatable binary ciphertext kem_ct BLOB) to D1,
 * and maintains an active in-memory pool for the configured DEK lifetime in the Worker isolate.
 *
 * NOTE: The server NEVER persists the plaintext DEK or any server-decryptable wrapper.
 * Once the isolate terminates, ephemeral shared secrets are destroyed from server memory,
 * ensuring strict forward secrecy and zero-knowledge data-at-rest encryption.
 */

import { D1Database } from "@cloudflare/workers-types";
import {
  encapsulatePqcDek,
  deriveDekFromSharedSecret,
  deriveCnsa2DekFromSharedSecret,
  fromBase64,
  PqcAlgorithm,
} from "./e2ee";
import { generateLogId } from "../../models/log/core";
import { zeroizeBuffer } from "../../utils/memory";

export interface ActiveDek {
  kemKeyId: string;
  dek: CryptoKey;
  encryptVersion: 2 | 3;
  alg: PqcAlgorithm;
  profileId: string;
  pqcPublicKeyBase64: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
}

/** Default DEK rotation window in seconds (4 hours = 14,400s). */
export const DEFAULT_DEK_LIFETIME_SEC = 14400;

/** Minimum allowed DEK rotation window in seconds (1 minute). */
export const MIN_DEK_LIFETIME_SEC = 60;

/** Maximum allowed DEK rotation window in seconds (7 days). */
export const MAX_DEK_LIFETIME_SEC = 7 * 86400;

/** Default DEK lifetime in milliseconds (4 hours). */
export const DEK_LIFETIME_MS = DEFAULT_DEK_LIFETIME_SEC * 1000;

/**
 * Resolves and bounds the E2EE DEK rotation lifetime in milliseconds from `E2EE_DEK_TTL_SEC`.
 *
 * @param rawTtlSec - Explicit `env.E2EE_DEK_TTL_SEC` value (falls back to `process.env.E2EE_DEK_TTL_SEC`).
 * @returns Bounded lifetime in milliseconds (default: 4 hours = 14,400,000 ms).
 */
export function resolveDekLifetimeMs(rawTtlSec?: string | number | null): number {
  const candidate =
    rawTtlSec !== undefined && rawTtlSec !== null && rawTtlSec !== ""
      ? rawTtlSec
      : typeof process !== "undefined"
        ? process.env?.E2EE_DEK_TTL_SEC
        : undefined;

  if (candidate === undefined || candidate === null || candidate === "") {
    return DEK_LIFETIME_MS;
  }

  const parsedSec = Number(candidate);
  if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
    return DEK_LIFETIME_MS;
  }

  const clampedSec = Math.min(
    MAX_DEK_LIFETIME_SEC,
    Math.max(MIN_DEK_LIFETIME_SEC, Math.floor(parsedSec))
  );
  return clampedSec * 1000;
}

/** In-memory pool of currently active DEKs per profile in this isolate */
const activeDekMap = new Map<string, ActiveDek>();

/** Monotonic generation counter per profile to prevent stale rotateDek from reviving invalidated keys */
const dekGenerations = new Map<string, number>();

/** Mutex to deduplicate concurrent in-flight DEK provisionings per profile in this isolate */
const inFlightDekPromises = new Map<string, { pk: string; alg: PqcAlgorithm; ttlMs: number; promise: Promise<ActiveDek> }>();

/**
 * Key Provider / Consumer Interface:
 * Retrieves the currently published DEK for a profile if still within its valid lifetime.
 * Returns null if not yet initialized or expired in this worker isolate.
 *
 * @param profileId Profile identifier
 * @returns ActiveDek or null if not yet initialized or expired
 */
export function getCurrentDek(profileId: string): ActiveDek | null {
  const existing = activeDekMap.get(profileId);
  if (existing && existing.expiresAt > Date.now()) {
    return existing;
  }
  return null;
}

/**
 * Key Producer Interface:
 * Ensures an active DEK is available in this isolate for the profile.
 * If none exists or the existing key has exceeded its rotation window,
 * generates a fresh post-quantum hybrid KEM key, writes kem_ct to D1,
 * and publishes the new key to the active in-memory pool.
 *
 * Uses inFlightDekPromises mutex to ensure parallel concurrent requests
 * do not generate duplicate keys simultaneously.
 *
 * @param db D1 Database instance
 * @param profileId Profile identifier
 * @param pqcPublicKeyBase64 1249-byte hybrid public key in Base64
 * @returns The active DEK
 */
export async function ensureActiveDek(
  db: D1Database,
  profileId: string,
  pqcPublicKeyBase64: string,
  alg: PqcAlgorithm = "ML-KEM-1024",
  dekLifetimeMs: number = resolveDekLifetimeMs()
): Promise<ActiveDek> {
  const now = Date.now();
  const existing = activeDekMap.get(profileId);

  // If existing key is still within its rotation window and matches the recipient public key, algorithm, and TTL, continue using it
  if (
    existing &&
    existing.expiresAt > now &&
    existing.pqcPublicKeyBase64 === pqcPublicKeyBase64 &&
    existing.alg === alg &&
    existing.ttlMs === dekLifetimeMs
  ) {
    return existing;
  }

  // Deduplicate concurrent in-flight requests for the same profile, public key, and TTL
  const inFlight = inFlightDekPromises.get(profileId);
  if (inFlight && inFlight.pk === pqcPublicKeyBase64 && inFlight.alg === alg && inFlight.ttlMs === dekLifetimeMs) {
    return await inFlight.promise;
  }

  let promise!: Promise<ActiveDek>;
  promise = (async () => {
    try {
      return await rotateDek(db, profileId, pqcPublicKeyBase64, alg, dekLifetimeMs);
    } finally {
      const current = inFlightDekPromises.get(profileId);
      if (current && current.promise === promise) {
        inFlightDekPromises.delete(profileId);
      }
    }
  })();

  inFlightDekPromises.set(profileId, { pk: pqcPublicKeyBase64, alg, ttlMs: dekLifetimeMs, promise });
  return await promise;
}

/**
 * Key Producer Interface:
 * Generates a new DEK via ML-KEM-1024 (v3) or legacy P256-MLKEM768 (v2) encapsulation,
 * persists binary kem_ct BLOB to D1 kem_keys, and atomically updates the in-memory active pool.
 *
 * @param db D1 Database instance
 * @param profileId Profile identifier
 * @param pqcPublicKeyBase64 Encoded public key in Base64 (1,568 B ML-KEM-1024 or 1,249 B v2)
 * @param alg Target KEM algorithm
 * @param dekLifetimeMs Rotation window duration in milliseconds (default: resolveDekLifetimeMs())
 * @returns Newly minted ActiveDek
 */
export async function rotateDek(
  db: D1Database,
  profileId: string,
  pqcPublicKeyBase64: string,
  alg?: PqcAlgorithm,
  dekLifetimeMs: number = resolveDekLifetimeMs()
): Promise<ActiveDek> {
  const startGen = dekGenerations.get(profileId) ?? 0;
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const ttlSec = Math.max(MIN_DEK_LIFETIME_SEC, Math.floor(dekLifetimeMs / 1000));
  const expiresAtSec = nowSec + ttlSec;

  // 1. Encapsulate with recipient's public key
  const pkBytes = fromBase64(pqcPublicKeyBase64);
  const resolvedAlg: PqcAlgorithm =
    alg ?? (pkBytes.byteLength === 1568 ? "ML-KEM-1024" : "P256-MLKEM768");
  const { kemCtBytes, sharedSecret } = encapsulatePqcDek(pkBytes, resolvedAlg);

  // 2. Derive 256-bit AES-GCM DEK (HKDF-SHA384 for CNSA 2.0 v3, HKDF-SHA256 for v2) and scrub raw shared secret
  let dek: CryptoKey;
  try {
    dek =
      resolvedAlg === "ML-KEM-1024"
        ? await deriveCnsa2DekFromSharedSecret(sharedSecret)
        : await deriveDekFromSharedSecret(sharedSecret);
  } finally {
    zeroizeBuffer(sharedSecret);
  }
  const encryptVersion: 2 | 3 = resolvedAlg === "ML-KEM-1024" ? 3 : 2;

  // 3. Generate unique kem_key_id and exact-slice ArrayBuffer for D1/SQLite/Turso BLOB binding
  const kemKeyId = `kem_${generateLogId()}`;
  const kemCtBlob = kemCtBytes.buffer.slice(
    kemCtBytes.byteOffset,
    kemCtBytes.byteOffset + kemCtBytes.byteLength
  ) as ArrayBuffer;

  // 4. Persist KEM ciphertext BLOB to kem_keys table in D1 (fail closed so logs never reference unpersisted keys)
  try {
    await db
      .prepare(
        "INSERT INTO kem_keys (id, profile_id, kem_ct, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"
      )
      .bind(kemKeyId, profileId, kemCtBlob, nowSec, expiresAtSec)
      .run();
  } catch (err) {
    console.error(`[DekManager] Failed to persist kem_key ${kemKeyId} to D1:`, err);
    throw err;
  }

  // 5. Publish to in-memory active pool only if not invalidated while awaiting D1
  const activeDek: ActiveDek = {
    kemKeyId,
    dek,
    encryptVersion,
    alg: resolvedAlg,
    profileId,
    pqcPublicKeyBase64,
    createdAt: now,
    expiresAt: now + ttlSec * 1000,
    ttlMs: ttlSec * 1000,
  };

  if ((dekGenerations.get(profileId) ?? 0) === startGen) {
    activeDekMap.set(profileId, activeDek);
  }
  return activeDek;
}

/**
 * Invalidates the active DEK for a profile (e.g. when user updates or disables E2EE).
 */
export function invalidateActiveDek(profileId: string): void {
  dekGenerations.set(profileId, (dekGenerations.get(profileId) ?? 0) + 1);
  activeDekMap.delete(profileId);
  inFlightDekPromises.delete(profileId);
}
