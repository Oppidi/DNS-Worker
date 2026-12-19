/**
 * @file fallbackRuntime.ts
 * @description In-process E2EE key custody and decryption fallback used exclusively
 * when Web Workers are unavailable (e.g., Node unit tests or SSR environments).
 */

import type { LogEntry } from "../../../views/LogsView/types";
import type { ProfileE2eeStatus } from "../types";
import { KeyStore } from "../keyStore";
import { DecryptEngine } from "../decryptEngine";
import {
  generatePqcKeyPairPayload,
  wrapPrivateKeyWithKek,
  unwrapPrivateKeyWithKek,
} from "../keyOperations";
import {
  extractLegacyCarryover,
  summarizeUnlockedKey,
  type UnlockedKeySummary,
} from "../keyCompatibility";
import {
  wrapPrivateKeyWithRecoveryKey,
  unwrapPrivateKeyWithRecoveryKey,
  type WrappedRecoveryKey,
} from "../recoveryKek";
import { zeroizeBuffers } from "../../../utils/memory";
import type { WrappedKekPayload, WrappedRecoveryPayload } from "./types";

/**
 * Provides synchronous and asynchronous E2EE operations backed by an in-process
 * KeyStore and DecryptEngine when no Web Worker runtime is present.
 */
export class FallbackCryptoRuntime {
  private readonly keyStore: KeyStore;
  private readonly decryptEngine: DecryptEngine;

  constructor(idleTtlMs: number) {
    this.keyStore = new KeyStore(idleTtlMs);
    this.decryptEngine = new DecryptEngine(this.keyStore);
  }

  setIdleTtlMs(idleTtlMs: number): void {
    this.keyStore.setIdleTtlMs(idleTtlMs);
  }

  touch(): void {
    this.keyStore.touch();
  }

  isUnlocked(): boolean {
    return this.keyStore.isUnlocked();
  }

  isProfileUnlocked(profileId: string): boolean {
    return this.keyStore.isProfileUnlocked(profileId);
  }

  isCurrentKeyCompatibleWithServer(serverPublicKeyJson?: string | null): boolean {
    const current = this.keyStore.getPrivateKey("account");
    return current ? this.keyStore.isKeyCompatibleWithServer(current, serverPublicKeyJson) : false;
  }

  validateStatus(status: ProfileE2eeStatus): void {
    const before = this.keyStore.isUnlocked();
    this.keyStore.validateCachedKeyAgainstStatus(status);
    if (before && !this.keyStore.isUnlocked()) {
      this.decryptEngine.clearDekCache();
    }
  }

  async generateAndWrapWithKek(
    profileKey: string,
    kek: Uint8Array,
    onUnlocked: (profileKey: string, summary: UnlockedKeySummary) => void
  ): Promise<WrappedKekPayload> {
    try {
      const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload();
      const wrapped = await wrapPrivateKeyWithKek(kek, privateKeyObj);
      this.keyStore.setPrivateKey(profileKey, privateKeyObj);
      onUnlocked(profileKey, summarizeUnlockedKey(privateKeyObj));
      return { publicKeyPayload, ...wrapped };
    } finally {
      zeroizeBuffers(kek);
    }
  }

  async generateAndWrapWithRecovery(
    plaintextRecoveryKey: string,
    onUnlocked: (profileKey: string, summary: UnlockedKeySummary) => void
  ): Promise<WrappedRecoveryPayload> {
    const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload();
    const recovery = await wrapPrivateKeyWithRecoveryKey(privateKeyObj, plaintextRecoveryKey);
    this.keyStore.setPrivateKey("account", privateKeyObj);
    onUnlocked("account", summarizeUnlockedKey(privateKeyObj));
    return { publicKeyPayload, recovery };
  }

  async rotateAndWrapWithKek(
    kek: Uint8Array,
    onUnlocked: (profileKey: string, summary: UnlockedKeySummary) => void
  ): Promise<WrappedKekPayload> {
    try {
      const currentKey = this.keyStore.getPrivateKey("account");
      const carryover = extractLegacyCarryover(currentKey);
      const { publicKeyPayload, privateKeyObj } = generatePqcKeyPairPayload(carryover);
      const wrapped = await wrapPrivateKeyWithKek(kek, privateKeyObj);
      this.keyStore.setPrivateKey("account", privateKeyObj);
      onUnlocked("account", summarizeUnlockedKey(privateKeyObj));
      return { publicKeyPayload, ...wrapped };
    } finally {
      zeroizeBuffers(kek);
    }
  }

  async unwrapWithKek(
    profileKey: string,
    kek: Uint8Array,
    altKek: Uint8Array | undefined,
    ciphertextBuf: Uint8Array,
    ivBuf: Uint8Array,
    onUnlocked: (profileKey: string, summary: UnlockedKeySummary) => void
  ): Promise<boolean> {
    try {
      const privKey = await unwrapPrivateKeyWithKek(kek, altKek, ciphertextBuf, ivBuf);
      this.keyStore.setPrivateKey(profileKey, privKey);
      onUnlocked(profileKey, summarizeUnlockedKey(privKey));
      return true;
    } finally {
      zeroizeBuffers(kek, altKek, ciphertextBuf, ivBuf);
    }
  }

  async unwrapWithRecoveryKey(
    encryptedSk: string,
    iv: string,
    salt: string,
    plaintextRecoveryKey: string,
    onUnlocked: (profileKey: string, summary: UnlockedKeySummary) => void
  ): Promise<boolean> {
    const privKey = await unwrapPrivateKeyWithRecoveryKey(
      encryptedSk,
      iv,
      salt,
      plaintextRecoveryKey
    );
    this.keyStore.setPrivateKey("account", privKey);
    onUnlocked("account", summarizeUnlockedKey(privKey));
    return true;
  }

  async wrapCurrentWithKek(kek: Uint8Array): Promise<{ encryptedSk: string; iv: string }> {
    try {
      const sk = this.keyStore.getPrivateKey("account");
      if (!sk) {
        throw new Error("E2EE is locked in this session. Please unlock E2EE first.");
      }
      return await wrapPrivateKeyWithKek(kek, sk);
    } finally {
      zeroizeBuffers(kek);
    }
  }

  async wrapCurrentWithRecoveryKey(plaintextRecoveryKey: string): Promise<WrappedRecoveryKey | null> {
    const sk = this.keyStore.getPrivateKey("account");
    if (!sk) return null;
    return await wrapPrivateKeyWithRecoveryKey(sk, plaintextRecoveryKey);
  }

  async decryptLogEntry(profileId: string, log: LogEntry): Promise<LogEntry> {
    return await this.decryptEngine.decryptLogEntry(profileId, log);
  }

  async decryptLogsBatch(profileId: string, logs: LogEntry[]): Promise<LogEntry[]> {
    return await this.decryptEngine.decryptLogsBatch(profileId, logs);
  }

  deleteProfileKey(profileId: string): void {
    this.keyStore.deleteProfileKey(profileId);
  }

  clearDekCache(): void {
    this.decryptEngine.clearDekCache();
  }

  clearStorage(): void {
    this.keyStore.clearStorage();
    this.decryptEngine.clearDekCache();
  }
}
