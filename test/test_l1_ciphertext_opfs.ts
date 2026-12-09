/**
 * @file test_l1_ciphertext_opfs.ts
 * @description End-to-end verification of the L1 OPFS ciphertext-at-rest + L0 volatile `:memory:`
 * (`mem_plain.decrypted_logs`) SQLite storage architecture under E2EE:
 * 1. Historical plaintext OPFS scrubbing when ciphertext-at-rest is enabled.
 * 2. Zero-plaintext enforcement on OPFS (`main.local_logs` holds only `[Encrypted]` + `encrypted_payload`).
 * 3. Pre-E2EE unencrypted rows stay strictly in `mem_plain` (`has_ciphertext = 0`), never persisted to OPFS.
 * 4. Locking (`clearEphemeralPlaintext`) wipes L0 RAM while preserving L1 OPFS ciphertext & watermarks.
 * 5. Locked analytics exclude `[Encrypted]` placeholders while keeping accurate action totals/trends.
 * 6. Re-unlock + `ensureWindowDecrypted` / `queryLogs(search)` / `queryAnalytics` materialize L0 RAM cleanly without mutating OPFS.
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase, SqlitePreparedStatement } from "../web/src/web-worker/sqlite/types";
import {
  _initWithCustomDatabaseForTesting,
  clearEphemeralPlaintext,
  setCiphertextAtRestMode,
} from "../web/src/web-worker/sqlite/database";
import {
  handleSyncBatch,
  handleUpdateLogsBatch,
  handleGetEncryptedLogs,
  handleGetWatermark,
} from "../web/src/web-worker/sqlite/sync";
import { handleQueryLogs } from "../web/src/web-worker/sqlite/query";
import { handleQueryAnalytics, handleQueryISPs } from "../web/src/web-worker/sqlite/analytics";
import { handleGetStorageInfo } from "../web/src/web-worker/sqlite/maintenance";
import {
  ensureWindowDecrypted,
  decryptRowsOnRead,
  type LocalBridgeRequester,
  type LogE2eeProvider,
} from "../web/src/services/localDb/logDecryption";
import { KeyStore } from "../web/src/services/e2ee/keyStore";
import { DecryptEngine } from "../web/src/services/e2ee/decryptEngine";
import type { LogEntry } from "../web/src/views/LogsView/types";
import {
  generatePqcLogKeyPair,
  encapsulatePqcDek,
  deriveCnsa2DekFromSharedSecret,
  encryptSensitiveLogDataWithDek,
} from "../src/lib/crypto/e2ee/pqc";
import { zeroizeBuffer } from "../src/utils/memory";

/**
 * Wraps Node's built-in `node:sqlite` DatabaseSync into the sqlite-wasm `SqliteDatabase` contract.
 */
function createNodeSqliteAdapter(rawDb: DatabaseSync): SqliteDatabase {
  const toParams = (values?: (string | number | null | undefined)[]): (string | number | null)[] =>
    (values ?? []).map((v) => (v === undefined ? null : v));

  return {
    exec(input) {
      if (typeof input === "string") {
        rawDb.exec(input);
        return;
      }
      const stmt = rawDb.prepare(input.sql);
      stmt.run(...toParams(input.bind));
    },
    selectObject(sql, binds) {
      const stmt = rawDb.prepare(sql);
      const row = stmt.get(...toParams(binds)) as Record<string, unknown> | undefined;
      return row;
    },
    prepare(sql): SqlitePreparedStatement {
      const stmt = rawDb.prepare(sql);
      let bound: (string | number | null)[] = [];
      let rows: Record<string, unknown>[] | null = null;
      let cursor = -1;

      return {
        bind(values) {
          bound = toParams(values);
          rows = null;
          cursor = -1;
        },
        step() {
          if (rows === null) {
            const trimmed = sql.trimStart().toUpperCase();
            if (trimmed.startsWith("SELECT") || trimmed.startsWith("WITH") || trimmed.startsWith("PRAGMA")) {
              rows = stmt.all(...bound) as Record<string, unknown>[];
            } else {
              stmt.run(...bound);
              rows = [];
              return false;
            }
          }
          cursor++;
          return cursor < rows.length;
        },
        get<T = Record<string, unknown>>() {
          if (!rows || cursor < 0 || cursor >= rows.length) {
            return {} as T;
          }
          return rows[cursor] as T;
        },
        reset() {
          rows = null;
          cursor = -1;
        },
        finalize() {},
      };
    },
  };
}

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Running L1 OPFS Ciphertext-at-Rest + L0 RAM Isolation Tests...\n");

  const rawDb = new DatabaseSync(":memory:");
  const adapter = createNodeSqliteAdapter(rawDb);
  const profileId = "prof_l1_e2ee";
  const nowSec = Math.floor(Date.now() / 1000);

  // Prepare real ML-KEM-1024 E2EE keys
  const keyPair = generatePqcLogKeyPair();
  const pkBytes = new Uint8Array(Buffer.from(keyPair.publicKeyBase64, "base64"));
  const { kemCtBase64, sharedSecret } = encapsulatePqcDek(pkBytes, "ML-KEM-1024");
  const serverDek = await deriveCnsa2DekFromSharedSecret(sharedSecret);
  zeroizeBuffer(sharedSecret);

  const keyStore = new KeyStore();
  keyStore.setPrivateKey("account", {
    alg: "ML-KEM-1024",
    seedBase64: keyPair.secretKeyBase64,
  });
  const decryptEngine = new DecryptEngine(keyStore);
  const cryptoProvider: LogE2eeProvider = {
    isProfileUnlocked: (pid: string) => keyStore.isProfileUnlocked(pid),
    decryptLogsBatch: (pid: string, logs: LogEntry[]) => decryptEngine.decryptLogsBatch(pid, logs),
  };

  // 1. Seed a legacy plaintext row BEFORE enabling E2EE, then activate ciphertext-at-rest
  console.log("1. Testing historical OPFS plaintext scrub on enabling ciphertext-at-rest...");
  _initWithCustomDatabaseForTesting(adapter, { isOpfs: true, ciphertextAtRest: false });
  handleSyncBatch({
    profileId,
    logs: [
      {
        id: 100,
        timestamp: nowSec - 600,
        domain: "old-plaintext.example",
        client_ip: "198.51.100.10",
        geo_country: "US",
        record_type: "A",
        action: "PASS",
        encrypt_version: 0,
      },
    ],
  });
  assert.equal(handleGetStorageInfo().totalRows, 1);

  const modeRes = setCiphertextAtRestMode(true);
  assert.equal(modeRes.ciphertextAtRest, true);
  assert.equal(handleGetStorageInfo().totalRows, 0, "Enabling ciphertextAtRest must scrub historical OPFS plaintext rows");
  assert.equal(handleGetWatermark({ profileId }), null, "Watermark must reset after plaintext scrub");
  console.log("   ✓ Historical plaintext OPFS rows and watermark scrubbed cleanly.\n");

  // 2. Sync encrypted E2EE logs alongside a paired decrypted batch (and one pre-E2EE server log)
  console.log("2. Testing SYNC_BATCH zero-plaintext OPFS isolation + RAM L0 storage...");
  const encPayload1 = await encryptSensitiveLogDataWithDek(serverDek, {
    domain: "secret-api.example.com",
    client_ip: "203.0.113.5",
    geo_country: "SG",
    dest_country_code: "US",
    dest_country: "United States",
    dest_isp: "Cloudflare, Inc.",
    reason: "External List",
  });
  const encPayload2 = await encryptSensitiveLogDataWithDek(serverDek, {
    domain: "tracker-ads.example.net",
    client_ip: "203.0.113.6",
    geo_country: "JP",
    dest_country_code: "DE",
    dest_country: "Germany",
    dest_isp: "Hetzner Online",
    reason: "Blocklist",
  });

  const rawEncryptedBatch: LogEntry[] = [
    {
      id: 201,
      timestamp: nowSec - 120,
      domain: "[Encrypted]",
      client_ip: "[Encrypted]",
      geo_country: "",
      record_type: "A",
      action: "PASS",
      encrypt_version: 3,
      kem_key_id: "kem_1",
      kem_ct: kemCtBase64,
      encrypted_payload: encPayload1,
    },
    {
      id: 202,
      timestamp: nowSec - 60,
      domain: "[Encrypted]",
      client_ip: "[Encrypted]",
      geo_country: "",
      record_type: "AAAA",
      action: "BLOCK",
      encrypt_version: 3,
      kem_key_id: "kem_1",
      kem_ct: kemCtBase64,
      encrypted_payload: encPayload2,
    },
    {
      id: 150,
      timestamp: nowSec - 300,
      domain: "pre-e2ee-legacy.example",
      client_ip: "198.51.100.55",
      geo_country: "US",
      record_type: "A",
      action: "PASS",
      encrypt_version: 0,
      encrypted_payload: null,
    },
  ];
  const decryptedBatch = await decryptEngine.decryptLogsBatch(profileId, rawEncryptedBatch);

  handleSyncBatch({
    profileId,
    logs: rawEncryptedBatch,
    decryptedLogs: decryptedBatch,
  });

  // Assert OPFS main.local_logs contains ONLY the 2 encrypted rows with scrubbed fields
  const rawDiskRows = rawDb
    .prepare("SELECT id, domain, client_ip, dest_isp, encrypt_version, encrypted_payload FROM main.local_logs ORDER BY id ASC")
    .all() as Array<{
    id: number;
    domain: string;
    client_ip: string;
    dest_isp: string | null;
    encrypt_version: number;
    encrypted_payload: string | null;
  }>;
  assert.equal(rawDiskRows.length, 2, "Only ciphertext rows may be written to OPFS main.local_logs");
  for (const row of rawDiskRows) {
    assert.equal(row.domain, "[Encrypted]", "OPFS domain must remain [Encrypted]");
    assert.equal(row.client_ip, "[Encrypted]", "OPFS client_ip must remain [Encrypted]");
    assert.equal(row.dest_isp, null, "OPFS dest_isp must remain null");
    assert.equal(row.encrypt_version, 3, "OPFS encrypt_version must preserve ciphertext version");
    assert.ok(row.encrypted_payload, "OPFS encrypted_payload must be retained");
  }

  // Assert search + analytics read from L1+L0 seamlessly, including session-only historical row
  const unlockedSearch = handleQueryLogs({
    profileId,
    search: "secret-api",
    since: nowSec - 1000,
    until: nowSec,
    limit: 50,
  });
  assert.equal(unlockedSearch.rows.length, 1);
  assert.equal(unlockedSearch.rows[0].domain, "secret-api.example.com");
  assert.equal(unlockedSearch.rows[0].encrypt_version, 0, "L0-joined row must report decrypted version 0");

  const sessionLegacySearch = handleQueryLogs({
    profileId,
    search: "pre-e2ee-legacy",
    since: nowSec - 1000,
    until: nowSec,
    limit: 50,
  });
  assert.equal(sessionLegacySearch.rows.length, 1, "Pre-E2EE RAM-only row must still be searchable in-session");

  const isps = handleQueryISPs({
    profileId,
    since: nowSec - 1000,
    until: nowSec,
  });
  assert.equal(isps.length, 2, "ISP query must aggregate decrypted ISPs from L0 RAM");
  console.log("   ✓ OPFS holds zero plaintext while search & analytics work transparently.\n");

  // 3. Test E2EE Lock / Tab Close: clearEphemeralPlaintext wipes L0 RAM, preserves L1 OPFS ciphertext
  console.log("3. Testing lock cleanup (clearEphemeralPlaintext preserves L1 OPFS ciphertext)...");
  clearEphemeralPlaintext();
  keyStore.clearStorage();
  decryptEngine.clearDekCache();

  const storageAfterLock = handleGetStorageInfo();
  assert.equal(storageAfterLock.totalRows, 2, "L1 OPFS encrypted rows must persist across lock");
  assert.equal(storageAfterLock.ephemeralPlaintextRows, 0, "L0 RAM table must be empty after lock");
  assert.ok(handleGetWatermark({ profileId }), "L1 OPFS sync_watermarks must stay intact across lock");

  const lockedAnalytics = handleQueryAnalytics({
    profileId,
    since: nowSec - 1000,
    until: nowSec,
    bucketSec: 3600,
  });
  assert.equal(lockedAnalytics.summary.reduce((s, x) => s + x.count, 0), 2, "Action totals stay accurate when locked");
  assert.equal(lockedAnalytics.top_allowed.length, 0, "Top domains must omit [Encrypted] placeholders when locked");
  assert.equal(lockedAnalytics.clients.length, 0, "Top clients must omit [Encrypted] placeholders when locked");
  console.log("   ✓ RAM L0 purged on lock; L1 OPFS ciphertext retained without polluting locked charts.\n");

  // 4. Test Unlock + Window Materialization from L1 OPFS without server network calls or OPFS writes
  console.log("4. Testing post-unlock re-materialization from L1 OPFS into L0 RAM...");
  keyStore.setPrivateKey("account", {
    alg: "ML-KEM-1024",
    seedBase64: keyPair.secretKeyBase64,
  });

  const workerBridgeMock: LocalBridgeRequester = {
    async init() {
      return true;
    },
    async sendRequest<T = unknown>(type: string, payload?: unknown): Promise<T> {
      if (type === "GET_ENCRYPTED_LOGS") {
        return handleGetEncryptedLogs(payload as Parameters<typeof handleGetEncryptedLogs>[0]) as T;
      }
      if (type === "UPDATE_LOGS_BATCH") {
        return handleUpdateLogsBatch(payload as Parameters<typeof handleUpdateLogsBatch>[0]) as T;
      }
      throw new Error(`Unexpected RPC: ${type}`);
    },
  };

  const materialized = await ensureWindowDecrypted(
    workerBridgeMock,
    cryptoProvider,
    profileId,
    nowSec - 1000,
    nowSec
  );
  assert.equal(materialized, 2, "Must decrypt all 2 encrypted L1 OPFS rows into RAM L0");

  // Second call on same cached window should find 0 uncached rows in L0!
  const secondMaterialize = await ensureWindowDecrypted(
    workerBridgeMock,
    cryptoProvider,
    profileId,
    nowSec - 1000,
    nowSec
  );
  assert.equal(secondMaterialize, 0, "Already materialized rows in mem_plain must be skipped");

  // Analytics & Search work immediately from L1 + L0
  const postUnlockAnalytics = handleQueryAnalytics({
    profileId,
    since: nowSec - 1000,
    until: nowSec,
    bucketSec: 3600,
  });
  assert.equal(postUnlockAnalytics.top_allowed[0]?.domain, "secret-api.example.com");
  assert.equal(postUnlockAnalytics.top_blocked[0]?.domain, "tracker-ads.example.net");

  // Opportunistic read decrypt check when L0 partially empty
  clearEphemeralPlaintext();
  const pagedLocked = handleQueryLogs({ profileId, since: nowSec - 1000, until: nowSec, limit: 10 });
  assert.equal(pagedLocked.rows.length, 2);
  assert.equal(pagedLocked.rows[0].encrypt_version, 3);
  const onReadDecrypted = await decryptRowsOnRead(workerBridgeMock, cryptoProvider, profileId, pagedLocked.rows);
  assert.equal(onReadDecrypted[0].encrypt_version, 0);
  await new Promise((r) => setTimeout(r, 20)); // allow background UPDATE_LOGS_BATCH to commit
  assert.equal(handleGetStorageInfo().ephemeralPlaintextRows, 2, "decryptRowsOnRead must populate L0 RAM");

  // Final OPFS integrity verification: zero plaintext still guaranteed on disk
  const finalDiskCheck = rawDb
    .prepare("SELECT count(*) as bad FROM main.local_logs WHERE domain != '[Encrypted]' OR client_ip != '[Encrypted]' OR encrypt_version = 0")
    .get() as { bad: number };
  assert.equal(finalDiskCheck.bad, 0, "OPFS disk table must remain 100% zero-plaintext after all read/search/unlock flows");
  console.log("   ✓ Post-unlock materialization & read caching verified with 0 OPFS plaintext leaks.\n");

  rawDb.close();
  console.log("All L1 OPFS ciphertext-at-rest + L0 RAM isolation tests passed.");
}

runTests().catch((err: unknown) => {
  console.error("Test failed:", err);
  process.exit(1);
});
