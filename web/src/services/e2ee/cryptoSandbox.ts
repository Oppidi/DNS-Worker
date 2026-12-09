/**
 * @file cryptoSandbox.ts
 * @description Worker-isolated E2EE cryptographic sandbox with seamless in-process fallback
 * for non-Worker test/SSR environments. Keeps unlocked private keys out of the main thread DOM heap
 * whenever Web Workers are available, and enforces ephemeral memory residency everywhere.
 */

import E2eeCryptoWorker from "../../web-worker/e2eeCrypto.worker?worker";
import type { LogEntry } from "../../views/LogsView/types";
import type { ProfileE2eeStatus } from "./types";
import { KeyStore, DEFAULT_E2EE_IDLE_TTL_MS } from "./keyStore";
import { DecryptEngine } from "./decryptEngine";
import {
  generatePqcKeyPairPayload,
  wrapPrivateKeyWithKek,
  unwrapPrivateKeyWithKek,
} from "./keyOperations";
import {
  extractLegacyCarryover,
  isKeyDescriptorCompatibleWithServer,
  summarizeUnlockedKey,
  type E2eeKeyAlgorithm,
  type UnlockedKeySummary,
} from "./keyCompatibility";
import {
  wrapPrivateKeyWithRecoveryKey,
  unwrapPrivateKeyWithRecoveryKey,
  type WrappedRecoveryKey,
} from "./recoveryKek";
import { zeroizeBuffers } from "../../utils/memory";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

function toDetachedCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  zeroizeBuffers(bytes);
  return copy.buffer;
}

/**
 * Coordinates E2EE key custody and log decryption inside an isolated Web Worker sandbox,
 * maintaining only non-secret unlock status flags synchronously on the main thread.
 */
export class E2eeCryptoSandbox {
  private worker: Worker | null = null;
  private pendingRequests = new Map<string, PendingRequest>();

  // Lightweight non-secret metadata mirror on main thread for synchronous UI checks
  private accountUnlocked = false;
  private profileUnlockedSet = new Set<string>();
  private cachedKeySummary: UnlockedKeySummary = { keyAlg: null, hasLegacyV2: false };
  private lastTouchedAt = 0;
  private lastWorkerTouchSentAt = 0;
  private idleTtlMs = DEFAULT_E2EE_IDLE_TTL_MS;
  private static readonly WORKER_TOUCH_THROTTLE_MS = 30_000;

  // Fallback runtime used only when Web Workers are unavailable (e.g. Node unit tests)
  private fallbackKeyStore = new KeyStore(this.idleTtlMs);
  private fallbackDecryptEngine = new DecryptEngine(this.fallbackKeyStore);

  private hasWorkerSupport(): boolean {
    return typeof Worker !== "undefined";
  }

  private getWorker(): Worker {
    if (!this.worker) {
      const worker = new E2eeCryptoWorker();
      worker.onmessage = (e: MessageEvent<{ id: string; success: boolean; data?: unknown; error?: string }>) => {
        const { id, success, data, error } = e.data;
        const pending = this.pendingRequests.get(id);
        if (!pending) return;
        this.pendingRequests.delete(id);
        if (success) {
          pending.resolve(data);
        } else {
          pending.reject(new Error(error || "E2EE crypto worker execution failed"));
        }
      };
      worker.onerror = (err: ErrorEvent) => {
        console.error("[E2eeCryptoSandbox] Worker error:", err);
        for (const [, pending] of this.pendingRequests.entries()) {
          pending.reject(new Error(`E2EE Worker error: ${err.message || "Worker failure"}`));
        }
        this.pendingRequests.clear();
        this.resetMirror(true);
      };
      this.worker = worker;
      // Ensure any idle TTL configured prior to worker creation takes effect immediately
      worker.postMessage({
        id: `init_ttl_${Date.now()}`,
        type: "SET_IDLE_TTL",
        payload: { idleTtlMs: this.idleTtlMs },
      });
    }
    return this.worker;
  }

  private sendWorkerRequest<T>(type: string, payload?: unknown, transferables: Transferable[] = []): Promise<T> {
    const worker = this.getWorker();
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ id, type, payload }, transferables);
    });
  }

  private resetMirror(notifyOnUnexpectedLoss: boolean = false): void {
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

  private normalizeWorkerSummary(res: {
    keyAlg?: E2eeKeyAlgorithm | null;
    hasLegacyV2?: boolean;
    isPqc?: boolean;
  }): UnlockedKeySummary {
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

  private markUnlocked(profileOrAccountKey: string, summary: UnlockedKeySummary): void {
    const now = Date.now();
    this.accountUnlocked = true;
    if (profileOrAccountKey && profileOrAccountKey !== "account") {
      this.profileUnlockedSet.add(profileOrAccountKey);
    }
    this.cachedKeySummary = summary;
    this.lastTouchedAt = now;
    this.lastWorkerTouchSentAt = now;
  }

  private expireMirrorIfIdle(): boolean {
    if (!this.accountUnlocked && this.profileUnlockedSet.size === 0) return false;
    if (this.lastTouchedAt > 0 && Date.now() - this.lastTouchedAt > this.idleTtlMs) {
      this.clearStorage(true);
      return true;
    }
    return false;
  }

  setIdleTtlMs(idleTtlMs: number): void {
    this.idleTtlMs = Math.max(1000, idleTtlMs);
    this.fallbackKeyStore.setIdleTtlMs(this.idleTtlMs);
    if (this.worker) {
      void this.sendWorkerRequest("SET_IDLE_TTL", { idleTtlMs: this.idleTtlMs }).catch(() => {});
    }
  }

  /**
   * Synchronizes active usage timestamps across the main thread and Web Worker KeyStore
   * so normal dashboard activity prevents unintended silent key eviction.
   */
  touchActivity(forceWorkerSync: boolean = false): void {
    if (!this.hasWorkerSupport()) {
      this.fallbackKeyStore.touch();
      return;
    }
    if (!this.accountUnlocked && this.profileUnlockedSet.size === 0) return;
    if (this.expireMirrorIfIdle()) return;

    const now = Date.now();
    this.lastTouchedAt = now;

    if (
      this.worker &&
      (forceWorkerSync || now - this.lastWorkerTouchSentAt >= E2eeCryptoSandbox.WORKER_TOUCH_THROTTLE_MS)
    ) {
      this.lastWorkerTouchSentAt = now;
      void this.sendWorkerRequest<{ unlocked: boolean }>("TOUCH_ACTIVITY")
        .then((res) => {
          if (!res.unlocked && this.accountUnlocked) {
            this.resetMirror(true);
          }
        })
        .catch(() => {});
    }
  }

  isUnlocked(): boolean {
    if (!this.hasWorkerSupport()) {
      return this.fallbackKeyStore.isUnlocked();
    }
    if (this.expireMirrorIfIdle()) return false;
    if (this.accountUnlocked) {
      this.touchActivity(false);
    }
    return this.accountUnlocked;
  }

  isProfileUnlocked(profileId: string): boolean {
    if (!this.hasWorkerSupport()) {
      return this.fallbackKeyStore.isProfileUnlocked(profileId);
    }
    if (this.expireMirrorIfIdle()) return false;
    const ok = this.accountUnlocked || this.profileUnlockedSet.has(profileId);
    if (ok) {
      this.touchActivity(false);
    }
    return ok;
  }

  isCurrentKeyCompatibleWithServer(serverPublicKeyJson?: string | null): boolean {
    if (!this.hasWorkerSupport()) {
      const current = this.fallbackKeyStore.getPrivateKey("account");
      return current ? this.fallbackKeyStore.isKeyCompatibleWithServer(current, serverPublicKeyJson) : false;
    }
    if (!this.isUnlocked()) return false;
    return isKeyDescriptorCompatibleWithServer(this.cachedKeySummary, serverPublicKeyJson);
  }

  async validateStatus(status: ProfileE2eeStatus): Promise<void> {
    if (!this.hasWorkerSupport()) {
      const before = this.fallbackKeyStore.isUnlocked();
      this.fallbackKeyStore.validateCachedKeyAgainstStatus(status);
      if (before && !this.fallbackKeyStore.isUnlocked()) {
        this.fallbackDecryptEngine.clearDekCache();
      }
      return;
    }
    if (!this.worker || !this.isUnlocked()) return;
    const res = await this.sendWorkerRequest<{
      unlocked: boolean;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>("VALIDATE_STATUS", { status });
    if (!res.unlocked) {
      this.resetMirror(true);
    } else {
      this.cachedKeySummary = this.normalizeWorkerSummary(res);
      const now = Date.now();
      this.lastTouchedAt = now;
      this.lastWorkerTouchSentAt = now;
    }
  }

  async generateAndWrapWithKek(
    profileKey: string,
    kek: Uint8Array
  ): Promise<{ publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string }; encryptedSk: string; iv: string }> {
    if (!this.hasWorkerSupport()) {
      try {
        const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload();
        const wrapped = await wrapPrivateKeyWithKek(kek, privateKeyObj);
        this.fallbackKeyStore.setPrivateKey(profileKey, privateKeyObj);
        this.markUnlocked(profileKey, summarizeUnlockedKey(privateKeyObj));
        return { publicKeyPayload, ...wrapped };
      } finally {
        zeroizeBuffers(kek);
      }
    }

    const kekBuffer = toDetachedCopy(kek);
    const res = await this.sendWorkerRequest<{
      publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string };
      encryptedSk: string;
      iv: string;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>("GENERATE_AND_WRAP_KEK", { profileKey, kekBuffer }, [kekBuffer]);

    this.markUnlocked(
      profileKey,
      res.keyAlg !== undefined ? this.normalizeWorkerSummary(res) : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
    );
    return {
      publicKeyPayload: res.publicKeyPayload,
      encryptedSk: res.encryptedSk,
      iv: res.iv,
    };
  }

  async generateAndWrapWithRecovery(
    plaintextRecoveryKey: string
  ): Promise<{ publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string }; recovery: WrappedRecoveryKey }> {
    if (!this.hasWorkerSupport()) {
      const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload();
      const recovery = await wrapPrivateKeyWithRecoveryKey(privateKeyObj, plaintextRecoveryKey);
      this.fallbackKeyStore.setPrivateKey("account", privateKeyObj);
      this.markUnlocked("account", summarizeUnlockedKey(privateKeyObj));
      return { publicKeyPayload, recovery };
    }

    const res = await this.sendWorkerRequest<{
      publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string };
      recovery: WrappedRecoveryKey;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>("GENERATE_AND_WRAP_RECOVERY", { plaintextRecoveryKey });

    this.markUnlocked(
      "account",
      res.keyAlg !== undefined ? this.normalizeWorkerSummary(res) : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
    );
    return {
      publicKeyPayload: res.publicKeyPayload,
      recovery: res.recovery,
    };
  }

  async rotateAndWrapWithKek(
    kek: Uint8Array
  ): Promise<{ publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string }; encryptedSk: string; iv: string }> {
    if (!this.hasWorkerSupport()) {
      try {
        const currentKey = this.fallbackKeyStore.getPrivateKey("account");
        const carryover = extractLegacyCarryover(currentKey);
        const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload(carryover);
        const wrapped = await wrapPrivateKeyWithKek(kek, privateKeyObj);
        this.fallbackKeyStore.setPrivateKey("account", privateKeyObj);
        this.markUnlocked("account", summarizeUnlockedKey(privateKeyObj));
        return { publicKeyPayload, ...wrapped };
      } finally {
        zeroizeBuffers(kek);
      }
    }

    const kekBuffer = toDetachedCopy(kek);
    const res = await this.sendWorkerRequest<{
      publicKeyPayload: { alg: "ML-KEM-1024"; pqc_pk: string };
      encryptedSk: string;
      iv: string;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>("ROTATE_AND_WRAP_KEK", { kekBuffer }, [kekBuffer]);

    this.markUnlocked(
      "account",
      res.keyAlg !== undefined ? this.normalizeWorkerSummary(res) : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
    );
    return {
      publicKeyPayload: res.publicKeyPayload,
      encryptedSk: res.encryptedSk,
      iv: res.iv,
    };
  }

  async unwrapWithKek(
    profileKey: string,
    kek: Uint8Array,
    altKek: Uint8Array | undefined,
    ciphertextBuf: Uint8Array,
    ivBuf: Uint8Array
  ): Promise<boolean> {
    if (!this.hasWorkerSupport()) {
      try {
        const privKey = await unwrapPrivateKeyWithKek(kek, altKek, ciphertextBuf, ivBuf);
        this.fallbackKeyStore.setPrivateKey(profileKey, privKey);
        this.markUnlocked(profileKey, summarizeUnlockedKey(privKey));
        return true;
      } finally {
        zeroizeBuffers(kek, altKek, ciphertextBuf, ivBuf);
      }
    }

    const kekBuffer = toDetachedCopy(kek);
    const altKekBuffer = altKek ? toDetachedCopy(altKek) : undefined;
    const ciphertextBuffer = toDetachedCopy(ciphertextBuf);
    const ivBuffer = toDetachedCopy(ivBuf);
    const transfers: Transferable[] = [kekBuffer, ciphertextBuffer, ivBuffer];
    if (altKekBuffer) transfers.push(altKekBuffer);

    const res = await this.sendWorkerRequest<{
      unlocked: boolean;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>(
      "UNWRAP_WITH_KEK",
      { profileKey, kekBuffer, altKekBuffer, ciphertextBuffer, ivBuffer },
      transfers
    );
    if (res.unlocked) {
      this.markUnlocked(profileKey, this.normalizeWorkerSummary(res));
    }
    return res.unlocked;
  }

  async unwrapWithRecoveryKey(
    encryptedSk: string,
    iv: string,
    salt: string,
    plaintextRecoveryKey: string
  ): Promise<boolean> {
    if (!this.hasWorkerSupport()) {
      const privKey = await unwrapPrivateKeyWithRecoveryKey(
        encryptedSk,
        iv,
        salt,
        plaintextRecoveryKey
      );
      this.fallbackKeyStore.setPrivateKey("account", privKey);
      this.markUnlocked("account", summarizeUnlockedKey(privKey));
      return true;
    }

    const res = await this.sendWorkerRequest<{
      unlocked: boolean;
      keyAlg?: E2eeKeyAlgorithm | null;
      hasLegacyV2?: boolean;
      isPqc?: boolean;
    }>(
      "UNWRAP_WITH_RECOVERY",
      { encryptedSk, iv, salt, plaintextRecoveryKey }
    );
    if (res.unlocked) {
      this.markUnlocked("account", this.normalizeWorkerSummary(res));
    }
    return res.unlocked;
  }

  async wrapCurrentWithKek(kek: Uint8Array): Promise<{ encryptedSk: string; iv: string }> {
    if (!this.hasWorkerSupport()) {
      try {
        const sk = this.fallbackKeyStore.getPrivateKey("account");
        if (!sk) {
          throw new Error("E2EE is locked in this session. Please unlock E2EE first.");
        }
        return await wrapPrivateKeyWithKek(kek, sk);
      } finally {
        zeroizeBuffers(kek);
      }
    }

    const kekBuffer = toDetachedCopy(kek);
    return await this.sendWorkerRequest<{ encryptedSk: string; iv: string }>(
      "WRAP_CURRENT_WITH_KEK",
      { kekBuffer },
      [kekBuffer]
    );
  }

  async wrapCurrentWithRecoveryKey(plaintextRecoveryKey: string): Promise<WrappedRecoveryKey | null> {
    if (!this.hasWorkerSupport()) {
      const sk = this.fallbackKeyStore.getPrivateKey("account");
      if (!sk) return null;
      return await wrapPrivateKeyWithRecoveryKey(sk, plaintextRecoveryKey);
    }

    return await this.sendWorkerRequest<WrappedRecoveryKey | null>(
      "WRAP_CURRENT_WITH_RECOVERY",
      { plaintextRecoveryKey }
    );
  }

  async decryptLogEntry(profileId: string, log: LogEntry): Promise<LogEntry> {
    if (!this.hasWorkerSupport()) {
      return await this.fallbackDecryptEngine.decryptLogEntry(profileId, log);
    }
    if (!this.isProfileUnlocked(profileId)) {
      const version = log.encrypt_version ?? (log.encrypted_payload ? 1 : 0);
      if (version === 0 || !log.encrypted_payload) return log;
      return {
        ...log,
        domain: log.domain || "[Encrypted]",
        client_ip: log.client_ip || "[Encrypted]",
      };
    }

    const res = await this.sendWorkerRequest<{ log: LogEntry; unlocked: boolean }>(
      "DECRYPT_ENTRY",
      { profileId, log }
    );
    if (!res.unlocked) {
      this.resetMirror(true);
    } else {
      const now = Date.now();
      this.lastTouchedAt = now;
      this.lastWorkerTouchSentAt = now;
    }
    return res.log;
  }

  async decryptLogsBatch(profileId: string, logs: LogEntry[]): Promise<LogEntry[]> {
    if (!logs || logs.length === 0) return logs;
    const hasEncrypted = logs.some((l) => (l.encrypt_version ?? (l.encrypted_payload ? 1 : 0)) > 0);
    if (!hasEncrypted) return logs;

    if (!this.hasWorkerSupport()) {
      return await this.fallbackDecryptEngine.decryptLogsBatch(profileId, logs);
    }

    if (!this.isProfileUnlocked(profileId)) {
      return logs.map((log) => {
        const version = log.encrypt_version ?? (log.encrypted_payload ? 1 : 0);
        if (version === 0 || !log.encrypted_payload) return log;
        return {
          ...log,
          domain: log.domain || "[Encrypted]",
          client_ip: log.client_ip || "[Encrypted]",
        };
      });
    }

    const res = await this.sendWorkerRequest<{ logs: LogEntry[]; unlocked: boolean }>(
      "DECRYPT_BATCH",
      { profileId, logs }
    );
    if (!res.unlocked) {
      this.resetMirror(true);
    } else {
      const now = Date.now();
      this.lastTouchedAt = now;
      this.lastWorkerTouchSentAt = now;
    }
    return res.logs;
  }

  deleteProfileKey(profileId: string): void {
    this.profileUnlockedSet.delete(profileId);
    this.fallbackKeyStore.deleteProfileKey(profileId);
    if (this.worker) {
      void this.sendWorkerRequest("DELETE_PROFILE_KEY", { profileId }).catch(() => {});
    }
  }

  clearDekCache(): void {
    this.fallbackDecryptEngine.clearDekCache();
  }

  clearStorage(notifyOnUnexpectedLoss: boolean = false): void {
    this.resetMirror(notifyOnUnexpectedLoss);
    this.fallbackKeyStore.clearStorage();
    this.fallbackDecryptEngine.clearDekCache();
    if (this.worker) {
      const activeWorker = this.worker;
      this.worker = null;
      for (const [, pending] of this.pendingRequests.entries()) {
        pending.reject(new Error("E2EE sandbox cleared"));
      }
      this.pendingRequests.clear();
      try {
        activeWorker.postMessage({ id: "clear", type: "CLEAR_STORAGE" });
        activeWorker.terminate();
      } catch {
        // Ignore termination failures
      }
    }
  }
}
