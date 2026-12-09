/**
 * @file workerBridge.ts
 * @description Web Worker communication bridge and RPC message router for SQLite WASM.
 */

import SqliteWorker from '../../web-worker/sqlite.worker?worker';

interface PendingRequest {
  resolve: (val: any) => void;
  reject: (err: any) => void;
}

/**
 * Manages the background SQLite WASM Web Worker lifecycle and RPC requests.
 */
export class LocalDbWorkerBridge {
  private worker: Worker | null = null;
  private pendingRequests = new Map<string, PendingRequest>();
  private initPromise: Promise<boolean> | null = null;
  private isOpfs = false;
  private memoryOnlyMode = false;
  private ciphertextAtRest = false;
  private workerFailed = false;

  /**
   * Lazily spawns and configures the SQLite Web Worker event handlers.
   *
   * @returns Active Worker instance.
   */
  private getWorker(): Worker {
    if (!this.worker) {
      try {
        this.worker = new SqliteWorker();

        this.worker.onmessage = (e: MessageEvent) => {
          const { id, success, data, error } = e.data;
          const pending = this.pendingRequests.get(id);
          if (pending) {
            this.pendingRequests.delete(id);
            if (success) {
              pending.resolve(data);
            } else {
              pending.reject(new Error(error || 'Worker execution error'));
            }
          }
        };

        this.worker.onerror = (err: ErrorEvent) => {
          console.error('[LocalDbWorkerBridge] Worker fatal error:', err);
          this.workerFailed = true;
          for (const [, pending] of this.pendingRequests.entries()) {
            pending.reject(new Error(`SQLite Worker error: ${err.message || 'Load failure'}`));
          }
          this.pendingRequests.clear();
        };
      } catch (err) {
        console.error('[LocalDbWorkerBridge] Failed to instantiate worker:', err);
        this.workerFailed = true;
        throw err;
      }
    }
    return this.worker;
  }

  /**
   * Dispatches a typed RPC request to the SQLite worker and waits for response.
   *
   * @param type - Worker action type.
   * @param payload - Optional data payload.
   * @returns Promise resolving to the typed worker response.
   */
  sendRequest<T = any>(type: string, payload?: unknown): Promise<T> {
    const worker = this.getWorker();
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      worker.postMessage({ id, type, payload });
    });
  }

  /**
   * Resolves whether OPFS must enforce ciphertext-at-rest (L1) + volatile `:memory:` (L0)
   * isolation because E2EE is configured or currently unlocked.
   */
  private async shouldUseCiphertextAtRest(): Promise<boolean> {
    if (this.ciphertextAtRest) return true;
    try {
      const { e2ee } = await import('../e2ee');
      if (e2ee.isUnlocked()) {
        this.ciphertextAtRest = true;
        return true;
      }
      const status = await e2ee.getUserStatus().catch(() => null);
      if (status?.enabled || status?.hasKeys) {
        this.ciphertextAtRest = true;
        return true;
      }
    } catch {
      // Ignore if E2EE service unavailable
    }
    return false;
  }

  /**
   * Initializes the client SQLite WASM engine and OPFS storage with a 12s timeout guard.
   * When E2EE is enabled or unlocked, enables L1 OPFS ciphertext-at-rest mode so OPFS
   * persists only encrypted logs while decrypted plaintext remains in volatile RAM (`mem_plain`).
   *
   * @returns Promise resolving to true if SQLite WASM is ready.
   */
  async init(): Promise<boolean> {
    if (this.workerFailed) return false;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const ciphertextAtRest = await this.shouldUseCiphertextAtRest();
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SQLite Worker init timed out (12s)')), 12000)
        );
        const res = await Promise.race([
          this.sendRequest<{ ready: boolean; isOpfs: boolean; ciphertextAtRest?: boolean }>('INIT', {
            memoryOnly: this.memoryOnlyMode,
            ciphertextAtRest,
          }),
          timeoutPromise,
        ]);
        this.isOpfs = res.isOpfs;
        this.ciphertextAtRest = Boolean(res.ciphertextAtRest ?? ciphertextAtRest);
        console.log(
          `[LocalDbWorkerBridge] Initialized (storage: ${this.isOpfs ? 'OPFS' : 'IN-MEMORY'}, ciphertextAtRest: ${this.ciphertextAtRest})`
        );
        return res.ready;
      } catch (err) {
        console.warn('[LocalDbWorkerBridge] SQLite engine unavailable, falling back to server:', err);
        this.workerFailed = true;
        return false;
      }
    })();

    return this.initPromise;
  }

  /**
   * Enables or disables OPFS ciphertext-at-rest enforcement at runtime (scrubs historical OPFS plaintext when enabling).
   */
  async setCiphertextAtRestMode(enabled: boolean): Promise<void> {
    this.ciphertextAtRest = Boolean(enabled);
    if (this.workerFailed || !this.initPromise) return;
    await this.initPromise.catch(() => {});
    try {
      const res = await this.sendRequest<{ ready: boolean; isOpfs: boolean; ciphertextAtRest: boolean }>(
        'SET_CIPHERTEXT_MODE',
        { enabled: this.ciphertextAtRest }
      );
      this.isOpfs = res.isOpfs;
      this.ciphertextAtRest = res.ciphertextAtRest;
    } catch (err) {
      console.warn('[LocalDbWorkerBridge] Failed to update ciphertext-at-rest mode:', err);
    }
  }

  /**
   * Clears only volatile RAM (`mem_plain.decrypted_logs`) when E2EE locks or the tab closes,
   * preserving persistent L1 OPFS ciphertext rows across refreshes.
   */
  async clearEphemeralPlaintext(): Promise<void> {
    if (this.workerFailed || !this.initPromise) return;
    await this.initPromise.catch(() => {});
    try {
      await this.sendRequest('CLEAR_EPHEMERAL_PLAINTEXT');
    } catch (err) {
      console.warn('[LocalDbWorkerBridge] Failed to clear ephemeral plaintext cache:', err);
    }
  }

  /**
   * Transitions local SQLite into pure volatile in-memory mode and scrubs any prior OPFS files.
   */
  async enforceMemoryOnlyMode(): Promise<void> {
    this.memoryOnlyMode = true;
    if (this.workerFailed || !this.initPromise) return;
    await this.initPromise.catch(() => {});
    if (!this.isOpfs) return;
    try {
      const res = await this.sendRequest<{ ready: boolean; isOpfs: boolean }>('SWITCH_TO_MEMORY');
      this.isOpfs = res.isOpfs;
    } catch (err) {
      console.warn('[LocalDbWorkerBridge] Failed to transition SQLite to memory-only mode:', err);
    }
  }

  /**
   * Returns whether OPFS ciphertext-at-rest (E2EE L1 + RAM L0) mode is active.
   */
  isCiphertextAtRestMode(): boolean {
    return this.ciphertextAtRest;
  }

  /**
   * Returns whether pure volatile memory-only fallback mode is active (no OPFS disk persistence).
   */
  isMemoryOnlyMode(): boolean {
    return this.memoryOnlyMode;
  }

  /**
   * Returns whether persistent OPFS storage is active in the current browser.
   */
  getIsOpfs(): boolean {
    return this.isOpfs;
  }

  /**
   * Returns whether the worker has experienced a fatal initialization failure.
   */
  hasWorkerFailed(): boolean {
    return this.workerFailed;
  }
}
