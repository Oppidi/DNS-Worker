/**
 * @file batchIngest.ts
 * @description Atomic batch ingestion of synchronized DNS logs into OPFS `main.local_logs`
 * and volatile `mem_plain.decrypted_logs`, respecting E2EE ciphertext-at-rest mode.
 */

import { getDatabase, isCiphertextAtRestMode } from '../database';
import type { SyncBatchPayload, WorkerLogEntry } from '../types';
import {
  buildDecryptedLookupKey,
  hasDecryptedSensitiveFields,
  resolveLogId,
  upsertMemPlainRows,
  type MemPlainEntry,
} from './memPlain';
import { advanceWatermarkAfterBatch } from './watermarks';

/**
 * Inserts or replaces a batch of logs in a single atomic transaction and advances
 * the profile's synchronization watermark.
 *
 * Under E2EE ciphertext-at-rest mode:
 * - Only ciphertext rows (`encrypted_payload`) are persisted to OPFS `main.local_logs` with redacted plaintext columns.
 * - Any accompanying decrypted payloads (or legacy unencrypted server rows) are stored exclusively in volatile `mem_plain`.
 *
 * @param payload - Batch ingestion details containing profileId and log entries.
 * @returns Object with the number of inserted records.
 */
export function handleSyncBatch(payload: SyncBatchPayload): { inserted: number } {
  const db = getDatabase();
  const { profileId, logs, decryptedLogs } = payload;
  if (!logs || logs.length === 0) return { inserted: 0 };

  const ciphertextAtRest = isCiphertextAtRestMode();
  const decryptedMap = new Map<string, WorkerLogEntry>();
  if (Array.isArray(decryptedLogs)) {
    for (const d of decryptedLogs) {
      if (hasDecryptedSensitiveFields(d)) {
        decryptedMap.set(buildDecryptedLookupKey(d), d);
      }
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const memEntries: MemPlainEntry[] = [];
  let insertedCount = 0;
  let opfsPersistedCount = 0;
  let batchMinTime = Infinity;
  let batchMaxTime = -Infinity;

  db.exec('BEGIN TRANSACTION;');
  try {
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO main.local_logs (
        profile_id, timestamp, id, domain, record_type, protocol, action, reason,
        client_ip, geo_country, answer, dest_geoip, ecs, upstream, upstream_protocol, latency, ttl,
        access_point_id, access_point_name, dest_country_code, dest_country, dest_isp,
        encrypt_version, kem_key_id, kem_ct, encrypted_payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);

    try {
      for (let i = 0; i < logs.length; i++) {
        const log = logs[i];
        const rowId = resolveLogId(log);

        if (ciphertextAtRest) {
          const hasPayload = Boolean(log.encrypted_payload);
          const candidateDecrypted =
            decryptedMap.get(`${log.timestamp}:${rowId}`) ??
            (hasDecryptedSensitiveFields(log) ? log : undefined);

          if (!hasPayload) {
            // Historical pre-E2EE unencrypted log: keep strictly in volatile RAM, never write plaintext to OPFS
            if (candidateDecrypted || (log.domain && log.domain !== '[Encrypted]')) {
              memEntries.push({
                log: candidateDecrypted ?? log,
                id: rowId,
                hasCiphertext: 0,
              });
            }
            insertedCount++;
            continue;
          }

          const persistedEncryptVersion =
            log.encrypt_version && log.encrypt_version > 0
              ? log.encrypt_version
              : log.kem_key_id
                ? 3
                : 1;

          insertStmt.bind([
            profileId,
            log.timestamp,
            rowId,
            '[Encrypted]',
            log.record_type || 'A',
            log.protocol || null,
            log.action || 'PASS',
            null,
            '[Encrypted]',
            '',
            null,
            null,
            null,
            null,
            log.upstream_protocol || null,
            log.latency !== undefined ? log.latency : null,
            log.ttl !== undefined && log.ttl !== null ? log.ttl : null,
            log.access_point_id || null,
            log.access_point_name || null,
            null,
            null,
            null,
            persistedEncryptVersion,
            log.kem_key_id || null,
            log.kem_ct || null,
            log.encrypted_payload || null,
          ]);
          insertStmt.step();
          insertStmt.reset();
          opfsPersistedCount++;
          if (log.timestamp < batchMinTime) batchMinTime = log.timestamp;
          if (log.timestamp > batchMaxTime) batchMaxTime = log.timestamp;

          if (candidateDecrypted) {
            memEntries.push({
              log: candidateDecrypted,
              id: rowId,
              hasCiphertext: 1,
            });
          }
          insertedCount++;
          continue;
        }

        if (log.timestamp < batchMinTime) batchMinTime = log.timestamp;
        if (log.timestamp > batchMaxTime) batchMaxTime = log.timestamp;

        insertStmt.bind([
          profileId,
          log.timestamp,
          rowId,
          log.domain || '',
          log.record_type || 'A',
          log.protocol || null,
          log.action || 'PASS',
          log.reason || null,
          log.client_ip || '',
          log.geo_country || null,
          log.answer || null,
          log.dest_geoip || null,
          log.ecs || null,
          log.upstream || null,
          log.upstream_protocol || null,
          log.latency !== undefined ? log.latency : null,
          log.ttl !== undefined && log.ttl !== null ? log.ttl : null,
          log.access_point_id || null,
          log.access_point_name || null,
          log.dest_country_code || null,
          log.dest_country || null,
          log.dest_isp || null,
          log.encrypt_version ?? 0,
          log.kem_key_id || null,
          log.kem_ct || null,
          log.encrypted_payload || null,
        ]);
        insertStmt.step();
        insertStmt.reset();
        opfsPersistedCount++;
        insertedCount++;
      }
    } finally {
      insertStmt.finalize();
    }

    if (memEntries.length > 0) {
      upsertMemPlainRows(db, profileId, memEntries, now);
    }

    if (opfsPersistedCount > 0) {
      advanceWatermarkAfterBatch(db, profileId, batchMinTime, batchMaxTime, opfsPersistedCount, now);
    }

    db.exec('COMMIT;');
    return { inserted: insertedCount };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}
