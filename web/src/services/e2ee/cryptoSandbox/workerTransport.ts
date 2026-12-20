/**
 * @file workerTransport.ts
 * @description Manages Web Worker lifecycle, RPC correlation, and zero-copy transferable
 * buffer handoff for the E2EE crypto sandbox.
 */

import E2eeCryptoWorker from "../../../web-worker/e2eeCrypto.worker?worker";
import { zeroizeBuffers } from "../../../utils/memory";
import type { PendingRequest, WorkerResponseEnvelope } from "./types";

/**
 * Copies a byte view into a standalone ArrayBuffer suitable for Worker transfer,
 * zeroizing the source buffer immediately after copying.
 */
export function toDetachedCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  zeroizeBuffers(bytes);
  return copy.buffer;
}

/**
 * Returns whether the current runtime supports dedicated Web Workers.
 */
export function hasWorkerSupport(): boolean {
  return typeof Worker !== "undefined";
}

/**
 * Encapsulates lazy creation, message routing, error handling, and teardown
 * of the isolated E2EE Web Worker.
 */
export class WorkerTransport {
  private worker: Worker | null = null;
  private pendingRequests = new Map<string, PendingRequest>();
  private readonly getIdleTtlMs: () => number;
  private readonly onUnexpectedWorkerFailure: () => void;

  constructor(
    getIdleTtlMs: () => number,
    onUnexpectedWorkerFailure: () => void
  ) {
    this.getIdleTtlMs = getIdleTtlMs;
    this.onUnexpectedWorkerFailure = onUnexpectedWorkerFailure;
  }

  get hasActiveWorker(): boolean {
    return this.worker !== null;
  }

  private getOrCreateWorker(): Worker {
    if (!this.worker) {
      const worker = new E2eeCryptoWorker();
      worker.onmessage = (e: MessageEvent<WorkerResponseEnvelope>) => {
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
        this.onUnexpectedWorkerFailure();
      };
      this.worker = worker;
      // Ensure any idle TTL configured prior to worker creation takes effect immediately
      worker.postMessage({
        id: `init_ttl_${Date.now()}`,
        type: "SET_IDLE_TTL",
        payload: { idleTtlMs: this.getIdleTtlMs() },
      });
    }
    return this.worker;
  }

  send<T>(type: string, payload?: unknown, transferables: Transferable[] = []): Promise<T> {
    const worker = this.getOrCreateWorker();
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ id, type, payload }, transferables);
    });
  }

  clearAndTerminate(): void {
    if (!this.worker) return;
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
