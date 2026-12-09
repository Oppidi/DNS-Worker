/**
 * @file test_e2ee_key_residency.ts
 * @description Regression tests for E2EE in-memory key lifetime synchronization between
 * the main thread E2eeCryptoSandbox and the isolated Web Worker KeyStore.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { build } from "esbuild";
import { KeyStore } from "../web/src/services/e2ee/keyStore";
import type { ProfileE2eeStatus } from "../web/src/services/e2ee/types";

interface SandboxHandle {
  setIdleTtlMs(ms: number): void;
  unwrapWithRecoveryKey(c: string, i: string, s: string, rk: string): Promise<boolean>;
  touchActivity(forceWorkerSync?: boolean): void;
  isUnlocked(): boolean;
  validateStatus(status: ProfileE2eeStatus): Promise<void>;
}

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Running E2EE Key Residency & Split-Brain Prevention Tests...");

  // 1. KeyStore.touch() keeps key alive while active and still expires when genuinely idle
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    const store = new KeyStore(10_000);
    store.setPrivateKey("account", { alg: "ML-KEM-1024", seedBase64: "seed-v1" });

    fakeNow += 8_000;
    assert.equal(store.touch(), true, "touch() before expiry should return true");

    fakeNow += 8_000; // 16s total elapsed, only 8s since last touch()
    assert.equal(store.isUnlocked(), true, "Key touched during activity must not expire");

    fakeNow += 12_000; // 12s idle past last touch() (> 10s TTL)
    assert.equal(store.touch(), false, "Genuinely idle key past TTL must expire cleanly");
    assert.equal(store.isUnlocked(), false, "Expired key must be scrubbed from KeyStore");
    console.log("   ✓ KeyStore.touch() preserves active keys and enforces true idle TTL.");

    // 2. Bundle production E2eeCryptoSandbox (stubbing Vite `?worker` import with globalThis.Worker)
    const repoRoot = path.resolve(__dirname, "..");
    const sandboxEntry = path.join(repoRoot, "web/src/services/e2ee/cryptoSandbox.ts");
    const bundled = await build({
      entryPoints: [sandboxEntry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      plugins: [
        {
          name: "vite-worker-stub",
          setup(b) {
            b.onResolve({ filter: /\?worker$/ }, () => ({
              path: "vite-worker-stub",
              namespace: "vite-worker-stub",
            }));
            b.onLoad({ filter: /.*/, namespace: "vite-worker-stub" }, () => ({
              contents: "export default function WorkerCtor() { return new globalThis.Worker(); }",
              loader: "js",
            }));
          },
        },
      ],
    });

    const sentMessages: Array<{ id: string; type: string; payload?: Record<string, unknown> }> = [];
    const dispatchedEvents: string[] = [];

    class MockWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      private workerStore = new KeyStore();

      postMessage(msg: { id: string; type: string; payload?: Record<string, unknown> }): void {
        sentMessages.push(msg);
        if (msg.type === "SET_IDLE_TTL") {
          this.workerStore.setIdleTtlMs(Number(msg.payload?.idleTtlMs));
          this.reply(msg.id, true, { ok: true });
        } else if (msg.type === "UNWRAP_WITH_RECOVERY") {
          this.workerStore.setPrivateKey("account", { alg: "ML-KEM-1024", seedBase64: "worker-seed" });
          this.reply(msg.id, true, { unlocked: true, keyAlg: "ML-KEM-1024", hasLegacyV2: false, isPqc: true });
        } else if (msg.type === "TOUCH_ACTIVITY") {
          this.reply(msg.id, true, { unlocked: this.workerStore.touch() });
        } else if (msg.type === "VALIDATE_STATUS") {
          this.reply(msg.id, true, {
            unlocked: this.workerStore.isUnlocked(),
            keyAlg: "ML-KEM-1024",
            hasLegacyV2: false,
            isPqc: true,
          });
        } else if (msg.type === "CLEAR_STORAGE") {
          this.workerStore.clearStorage();
        }
      }

      terminate(): void {}

      private reply(id: string, success: boolean, data: unknown): void {
        queueMicrotask(() => {
          this.onmessage?.({ data: { id, success, data } } as MessageEvent);
        });
      }
    }

    const origWorker = (globalThis as unknown as { Worker?: unknown }).Worker;
    const origWindow = (globalThis as unknown as { window?: unknown }).window;

    (globalThis as unknown as { Worker: unknown }).Worker = MockWorker;
    (globalThis as unknown as { window: unknown }).window = {
      dispatchEvent(ev: Event) {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };

    try {
      const dataUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text, "utf8").toString("base64")}`;
      const mod = (await import(dataUrl)) as { E2eeCryptoSandbox: new () => SandboxHandle };
      const sandbox = new mod.E2eeCryptoSandbox();

      // Configure 24h idle TTL BEFORE worker has been spawned (no lock screen scenario)
      const dayTtlMs = 24 * 60 * 60 * 1000;
      sandbox.setIdleTtlMs(dayTtlMs);

      const ok = await sandbox.unwrapWithRecoveryKey("c", "i", "s", "RK-TEST");
      assert.equal(ok, true);

      const ttlMsg = sentMessages.find((m) => m.type === "SET_IDLE_TTL");
      assert.ok(ttlMsg, "Lazily created Worker must immediately receive pre-configured SET_IDLE_TTL");
      assert.equal(ttlMsg?.payload?.idleTtlMs, dayTtlMs);

      // Simulate 20 minutes passing with UI activity / isUnlocked() calls (no DECRYPT calls)
      // Previously, 15m+ without DECRYPT wiped the Worker KeyStore silently (split-brain bug).
      fakeNow += 20 * 60 * 1000;
      sandbox.touchActivity(false);
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(sandbox.isUnlocked(), true, "Active sandbox must stay unlocked past 15m when TTL=24h");
      const mockStatus: ProfileE2eeStatus = {
        enabled: true,
        hasKeys: true,
        publicKey: JSON.stringify({ alg: "ML-KEM-1024", pqc_pk: "pk" }),
        wrappedPasskeys: [],
        hasRecoveryKey: true,
        userPasskeyCount: 1,
        createdAt: null,
      };
      await sandbox.validateStatus(mockStatus);
      assert.equal(sandbox.isUnlocked(), true, "Worker KeyStore must remain unlocked after VALIDATE_STATUS");
      assert.ok(
        sentMessages.some((m) => m.type === "TOUCH_ACTIVITY"),
        "Activity heartbeat must synchronize Worker lastAccessedAt"
      );

      // Verify genuine expiration > 24h emits dns-worker:e2ee-updated cleanly
      fakeNow += dayTtlMs + 5_000;
      assert.equal(sandbox.isUnlocked(), false, "Key must expire once past full configured TTL");
      assert.ok(
        dispatchedEvents.includes("dns-worker:e2ee-updated"),
        "Unexpected idle expiration must notify UI listeners"
      );

      console.log("   ✓ Sandbox pre-spawn TTL propagation & Worker TOUCH_ACTIVITY sync verified.");
    } finally {
      (globalThis as unknown as { Worker?: unknown }).Worker = origWorker;
      (globalThis as unknown as { window?: unknown }).window = origWindow;
    }
  } finally {
    Date.now = origNow;
  }

  console.log("\n======================================================");
  console.log("  ALL E2EE KEY RESIDENCY TESTS PASSED!                ");
  console.log("======================================================");
}

runTests().catch((err) => {
  console.error("E2EE Key Residency Test Failed:", err);
  process.exit(1);
});
