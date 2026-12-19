/**
 * @file index.ts
 * @description Worker-isolated E2EE cryptographic sandbox with seamless in-process fallback
 * for non-Worker test/SSR environments. Keeps unlocked private keys out of the main thread DOM heap
 * whenever Web Workers are available, and enforces ephemeral memory residency everywhere.
 */

import type { LogEntry } from "../../../views/LogsView/types";
import type { ProfileE2eeStatus } from "../types";
import { isKeyDescriptorCompatibleWithServer } from "../keyCompatibility";
import type { WrappedRecoveryKey } from "../recoveryKek";
import { FallbackCryptoRuntime } from "./fallbackRuntime";
import { SandboxMirrorState } from "./mirrorState";
import {
  maskLockedLogEntry,
  type WorkerDecryptBatchResponse,
  type WorkerDecryptEntryResponse,
  type WorkerUnlockResponse,
  type WorkerWrappedKekResponse,
  type WorkerWrappedRecoveryResponse,
  type WrappedKekPayload,
  type WrappedRecoveryPayload,
} from "./types";
import { WorkerTransport, hasWorkerSupport, toDetachedCopy } from "./workerTransport";

/**
 * Coordinates E2EE key custody and log decryption inside an isolated Web Worker sandbox,
 * maintaining only non-secret unlock status flags synchronously on the main thread.
 */
export class E2eeCryptoSandbox {
  private readonly mirror = new SandboxMirrorState();
  private readonly fallback = new FallbackCryptoRuntime(this.mirror.idleTtlMs);
  private readonly transport = new WorkerTransport(
    () => this.mirror.idleTtlMs,
    () => this.mirror.reset(true)
  );

  private expireMirrorIfIdle(): boolean {
    if (this.mirror.isIdleExpired()) {
      this.clearStorage(true);
      return true;
    }
    return false;
  }

  setIdleTtlMs(idleTtlMs: number): void {
    const clamped = this.mirror.setIdleTtlMs(idleTtlMs);
    this.fallback.setIdleTtlMs(clamped);
    if (this.transport.hasActiveWorker) {
      void this.transport.send("SET_IDLE_TTL", { idleTtlMs: clamped }).catch(() => {});
    }
  }

  /**
   * Synchronizes active usage timestamps across the main thread and Web Worker KeyStore
   * so normal dashboard activity prevents unintended silent key eviction.
   */
  touchActivity(forceWorkerSync: boolean = false): void {
    if (!hasWorkerSupport()) {
      this.fallback.touch();
      return;
    }
    if (!this.mirror.isActive()) return;
    if (this.expireMirrorIfIdle()) return;

    if (this.mirror.recordTouch(this.transport.hasActiveWorker, forceWorkerSync)) {
      void this.transport
        .send<{ unlocked: boolean }>("TOUCH_ACTIVITY")
        .then((res) => {
          if (!res.unlocked && this.mirror.accountUnlocked) {
            this.mirror.reset(true);
          }
        })
        .catch(() => {});
    }
  }

  isUnlocked(): boolean {
    if (!hasWorkerSupport()) {
      return this.fallback.isUnlocked();
    }
    if (this.expireMirrorIfIdle()) return false;
    if (this.mirror.accountUnlocked) {
      this.touchActivity(false);
    }
    return this.mirror.accountUnlocked;
  }

  isProfileUnlocked(profileId: string): boolean {
    if (!hasWorkerSupport()) {
      return this.fallback.isProfileUnlocked(profileId);
    }
    if (this.expireMirrorIfIdle()) return false;
    const ok = this.mirror.accountUnlocked || this.mirror.profileUnlockedSet.has(profileId);
    if (ok) {
      this.touchActivity(false);
    }
    return ok;
  }

  isCurrentKeyCompatibleWithServer(serverPublicKeyJson?: string | null): boolean {
    if (!hasWorkerSupport()) {
      return this.fallback.isCurrentKeyCompatibleWithServer(serverPublicKeyJson);
    }
    if (!this.isUnlocked()) return false;
    return isKeyDescriptorCompatibleWithServer(this.mirror.cachedKeySummary, serverPublicKeyJson);
  }

  async validateStatus(status: ProfileE2eeStatus): Promise<void> {
    if (!hasWorkerSupport()) {
      this.fallback.validateStatus(status);
      return;
    }
    if (!this.transport.hasActiveWorker || !this.isUnlocked()) return;
    const res = await this.transport.send<WorkerUnlockResponse>("VALIDATE_STATUS", { status });
    if (!res.unlocked) {
      this.mirror.reset(true);
    } else {
      this.mirror.markActivitySynced(this.mirror.normalizeWorkerSummary(res));
    }
  }

  async generateAndWrapWithKek(profileKey: string, kek: Uint8Array): Promise<WrappedKekPayload> {
    if (!hasWorkerSupport()) {
      return await this.fallback.generateAndWrapWithKek(profileKey, kek, (key, summary) => {
        this.mirror.markUnlocked(key, summary);
      });
    }

    const kekBuffer = toDetachedCopy(kek);
    const res = await this.transport.send<WorkerWrappedKekResponse>(
      "GENERATE_AND_WRAP_KEK",
      { profileKey, kekBuffer },
      [kekBuffer]
    );

    this.mirror.markUnlocked(
      profileKey,
      res.keyAlg !== undefined
        ? this.mirror.normalizeWorkerSummary(res)
        : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
    );
    return {
      publicKeyPayload: res.publicKeyPayload,
      encryptedSk: res.encryptedSk,
      iv: res.iv,
    };
  }

  async generateAndWrapWithRecovery(plaintextRecoveryKey: string): Promise<WrappedRecoveryPayload> {
    if (!hasWorkerSupport()) {
      return await this.fallback.generateAndWrapWithRecovery(plaintextRecoveryKey, (key, summary) => {
        this.mirror.markUnlocked(key, summary);
      });
    }

    const res = await this.transport.send<WorkerWrappedRecoveryResponse>(
      "GENERATE_AND_WRAP_RECOVERY",
      { plaintextRecoveryKey }
    );

    this.mirror.markUnlocked(
      "account",
      res.keyAlg !== undefined
        ? this.mirror.normalizeWorkerSummary(res)
        : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
    );
    return {
      publicKeyPayload: res.publicKeyPayload,
      recovery: res.recovery,
    };
  }

  async rotateAndWrapWithKek(kek: Uint8Array): Promise<WrappedKekPayload> {
    if (!hasWorkerSupport()) {
      return await this.fallback.rotateAndWrapWithKek(kek, (key, summary) => {
        this.mirror.markUnlocked(key, summary);
      });
    }

    const kekBuffer = toDetachedCopy(kek);
    const res = await this.transport.send<WorkerWrappedKekResponse>(
      "ROTATE_AND_WRAP_KEK",
      { kekBuffer },
      [kekBuffer]
    );

    this.mirror.markUnlocked(
      "account",
      res.keyAlg !== undefined
        ? this.mirror.normalizeWorkerSummary(res)
        : { keyAlg: "ML-KEM-1024", hasLegacyV2: false }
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
    if (!hasWorkerSupport()) {
      return await this.fallback.unwrapWithKek(
        profileKey,
        kek,
        altKek,
        ciphertextBuf,
        ivBuf,
        (key, summary) => {
          this.mirror.markUnlocked(key, summary);
        }
      );
    }

    const kekBuffer = toDetachedCopy(kek);
    const altKekBuffer = altKek ? toDetachedCopy(altKek) : undefined;
    const ciphertextBuffer = toDetachedCopy(ciphertextBuf);
    const ivBuffer = toDetachedCopy(ivBuf);
    const transfers: Transferable[] = [kekBuffer, ciphertextBuffer, ivBuffer];
    if (altKekBuffer) transfers.push(altKekBuffer);

    const res = await this.transport.send<WorkerUnlockResponse>(
      "UNWRAP_WITH_KEK",
      { profileKey, kekBuffer, altKekBuffer, ciphertextBuffer, ivBuffer },
      transfers
    );
    if (res.unlocked) {
      this.mirror.markUnlocked(profileKey, this.mirror.normalizeWorkerSummary(res));
    }
    return res.unlocked;
  }

  async unwrapWithRecoveryKey(
    encryptedSk: string,
    iv: string,
    salt: string,
    plaintextRecoveryKey: string
  ): Promise<boolean> {
    if (!hasWorkerSupport()) {
      return await this.fallback.unwrapWithRecoveryKey(
        encryptedSk,
        iv,
        salt,
        plaintextRecoveryKey,
        (key, summary) => {
          this.mirror.markUnlocked(key, summary);
        }
      );
    }

    const res = await this.transport.send<WorkerUnlockResponse>(
      "UNWRAP_WITH_RECOVERY",
      { encryptedSk, iv, salt, plaintextRecoveryKey }
    );
    if (res.unlocked) {
      this.mirror.markUnlocked("account", this.mirror.normalizeWorkerSummary(res));
    }
    return res.unlocked;
  }

  async wrapCurrentWithKek(kek: Uint8Array): Promise<{ encryptedSk: string; iv: string }> {
    if (!hasWorkerSupport()) {
      return await this.fallback.wrapCurrentWithKek(kek);
    }

    const kekBuffer = toDetachedCopy(kek);
    return await this.transport.send<{ encryptedSk: string; iv: string }>(
      "WRAP_CURRENT_WITH_KEK",
      { kekBuffer },
      [kekBuffer]
    );
  }

  async wrapCurrentWithRecoveryKey(plaintextRecoveryKey: string): Promise<WrappedRecoveryKey | null> {
    if (!hasWorkerSupport()) {
      return await this.fallback.wrapCurrentWithRecoveryKey(plaintextRecoveryKey);
    }

    return await this.transport.send<WrappedRecoveryKey | null>(
      "WRAP_CURRENT_WITH_RECOVERY",
      { plaintextRecoveryKey }
    );
  }

  async decryptLogEntry(profileId: string, log: LogEntry): Promise<LogEntry> {
    if (!hasWorkerSupport()) {
      return await this.fallback.decryptLogEntry(profileId, log);
    }
    if (!this.isProfileUnlocked(profileId)) {
      return maskLockedLogEntry(log);
    }

    const res = await this.transport.send<WorkerDecryptEntryResponse>(
      "DECRYPT_ENTRY",
      { profileId, log }
    );
    if (!res.unlocked) {
      this.mirror.reset(true);
    } else {
      this.mirror.markActivitySynced();
    }
    return res.log;
  }

  async decryptLogsBatch(profileId: string, logs: LogEntry[]): Promise<LogEntry[]> {
    if (!logs || logs.length === 0) return logs;
    const hasEncrypted = logs.some((l) => (l.encrypt_version ?? (l.encrypted_payload ? 1 : 0)) > 0);
    if (!hasEncrypted) return logs;

    if (!hasWorkerSupport()) {
      return await this.fallback.decryptLogsBatch(profileId, logs);
    }

    if (!this.isProfileUnlocked(profileId)) {
      return logs.map(maskLockedLogEntry);
    }

    const res = await this.transport.send<WorkerDecryptBatchResponse>(
      "DECRYPT_BATCH",
      { profileId, logs }
    );
    if (!res.unlocked) {
      this.mirror.reset(true);
    } else {
      this.mirror.markActivitySynced();
    }
    return res.logs;
  }

  deleteProfileKey(profileId: string): void {
    this.mirror.profileUnlockedSet.delete(profileId);
    this.fallback.deleteProfileKey(profileId);
    if (this.transport.hasActiveWorker) {
      void this.transport.send("DELETE_PROFILE_KEY", { profileId }).catch(() => {});
    }
  }

  clearDekCache(): void {
    this.fallback.clearDekCache();
  }

  clearStorage(notifyOnUnexpectedLoss: boolean = false): void {
    this.mirror.reset(notifyOnUnexpectedLoss);
    this.fallback.clearStorage();
    this.transport.clearAndTerminate();
  }
}
