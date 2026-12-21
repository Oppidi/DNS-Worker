/**
 * @file mirrorState.ts
 * @description Maintains the lightweight, non-secret main-thread metadata mirror
 * used for synchronous UI unlock checks, idle TTL expiration, and worker touch throttling.
 */

import { DEFAULT_E2EE_IDLE_TTL_MS } from "../keyStore";
import type { UnlockedKeySummary } from "../keyCompatibility";
import { WORKER_TOUCH_THROTTLE_MS, type WorkerKeySummaryFields } from "./types";

/**
 * Tracks non-secret E2EE unlock state and activity timestamps synchronously on the main thread.
 */
export class SandboxMirrorState {
  accountUnlocked = false;
  profileUnlockedSet = new Set<string>();
  cachedKeySummary: UnlockedKeySummary = { keyAlg: null, hasLegacyV2: false };
  lastTouchedAt = 0;
  lastWorkerTouchSentAt = 0;
  idleTtlMs = DEFAULT_E2EE_IDLE_TTL_MS;

  /**
   * Clears mirrored unlock metadata and optionally notifies listeners if an active session
   * was unexpectedly lost (e.g., idle eviction or worker crash).
   */
  reset(notifyOnUnexpectedLoss: boolean = false): void {
    const wasUnlocked = this.accountUnlocked || this.profileUnlockedSet.size > 0;
    this.accountUnlocked = false;
    this.profileUnlockedSet.clear();
    this.cachedKeySummary = { keyAlg: null, hasLegacyV2: false };
    this.lastTouchedAt = 0;
    this.lastWorkerTouchSentAt = 0;
    if (notifyOnUnexpectedLoss && wasUnlocked && typeof window !== "undefined") {
      window.dispatchEvent(new Event("dns-worker:e2ee-updated"));
    }
  }

  /**
   * Normalizes key summary metadata returned by the worker, preserving backward compatibility
   * with legacy `isPqc`-only responses.
   */
  normalizeWorkerSummary(res: WorkerKeySummaryFields): UnlockedKeySummary {
    if (res.keyAlg !== undefined) {
      return {
        keyAlg: res.keyAlg,
        hasLegacyV2: Boolean(res.hasLegacyV2),
      };
    }
    return {
      keyAlg: res.isPqc ? "P256-MLKEM768" : "ECDH-P256",
      hasLegacyV2: false,
    };
  }

  markUnlocked(profileOrAccountKey: string, summary: UnlockedKeySummary): void {
    const now = Date.now();
    this.accountUnlocked = true;
    if (profileOrAccountKey && profileOrAccountKey !== "account") {
      this.profileUnlockedSet.add(profileOrAccountKey);
    }
    this.cachedKeySummary = summary;
    this.lastTouchedAt = now;
    this.lastWorkerTouchSentAt = now;
  }

  markActivitySynced(summary?: UnlockedKeySummary): void {
    if (summary !== undefined) {
      this.cachedKeySummary = summary;
    }
    const now = Date.now();
    this.lastTouchedAt = now;
    this.lastWorkerTouchSentAt = now;
  }

  setIdleTtlMs(idleTtlMs: number): number {
    this.idleTtlMs = Math.max(1000, idleTtlMs);
    return this.idleTtlMs;
  }

  isActive(): boolean {
    return this.accountUnlocked || this.profileUnlockedSet.size > 0;
  }

  isIdleExpired(): boolean {
    if (!this.isActive()) return false;
    return this.lastTouchedAt > 0 && Date.now() - this.lastTouchedAt > this.idleTtlMs;
  }

  /**
   * Updates the local activity timestamp and returns whether a worker touch sync should fire.
   */
  recordTouch(hasActiveWorker: boolean, forceWorkerSync: boolean): boolean {
    const now = Date.now();
    this.lastTouchedAt = now;
    if (
      hasActiveWorker &&
      (forceWorkerSync || now - this.lastWorkerTouchSentAt >= WORKER_TOUCH_THROTTLE_MS)
    ) {
      this.lastWorkerTouchSentAt = now;
      return true;
    }
    return false;
  }
}
