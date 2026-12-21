/**
 * @file types.ts
 * @description Shared internal and public request/response types for the E2EE crypto sandbox.
 */

import type { LogEntry } from "../../../views/LogsView/types";
import type { E2eeKeyAlgorithm } from "../keyCompatibility";
import type { WrappedRecoveryKey } from "../recoveryKek";

export interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface WorkerResponseEnvelope {
  id: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface WorkerKeySummaryFields {
  keyAlg?: E2eeKeyAlgorithm | null;
  hasLegacyV2?: boolean;
  isPqc?: boolean;
}

export interface PqcPublicKeyPayload {
  alg: "ML-KEM-1024";
  pqc_pk: string;
}

export interface WrappedKekPayload {
  publicKeyPayload: PqcPublicKeyPayload;
  encryptedSk: string;
  iv: string;
}

export interface WrappedRecoveryPayload {
  publicKeyPayload: PqcPublicKeyPayload;
  recovery: WrappedRecoveryKey;
}

export interface WorkerUnlockResponse extends WorkerKeySummaryFields {
  unlocked: boolean;
}

export interface WorkerWrappedKekResponse extends WrappedKekPayload, WorkerKeySummaryFields {}

export interface WorkerWrappedRecoveryResponse extends WrappedRecoveryPayload, WorkerKeySummaryFields {}

export interface WorkerDecryptEntryResponse {
  log: LogEntry;
  unlocked: boolean;
}

export interface WorkerDecryptBatchResponse {
  logs: LogEntry[];
  unlocked: boolean;
}

export const WORKER_TOUCH_THROTTLE_MS = 30_000;

/**
 * Replaces missing cleartext fields on an encrypted log entry with placeholder labels
 * when the E2EE sandbox is locked.
 */
export function maskLockedLogEntry(log: LogEntry): LogEntry {
  const version = log.encrypt_version ?? (log.encrypted_payload ? 1 : 0);
  if (version === 0 || !log.encrypted_payload) return log;
  return {
    ...log,
    domain: log.domain || "[Encrypted]",
    client_ip: log.client_ip || "[Encrypted]",
  };
}
