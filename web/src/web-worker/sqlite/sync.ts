/**
 * @file sync.ts
 * @description Synchronization, batch ingestion, E2EE decryption batch updates,
 * and sync watermark tracking for local-first SQLite logging.
 */

import {
  getDatabase,
  isCiphertextAtRestMode,
  MAX_EPHEMERAL_PLAINTEXT_ROWS,
} from './database';
import type {
  SqliteDatabase,
  SyncBatchPayload,
  UpdateWatermarkBoundsPayload,
  UpdateLogsBatchPayload,
  GetEncryptedLogsPayload,
  GetWatermarkPayload,
  SyncWatermarkRow,
  WorkerLogEntry,
} from './types';

function resolveLogId(log: WorkerLogEntry): number {
  return log.id !== undefined && log.id !== null
    ? log.id
    : log.timestamp * 1000 + Math.floor(Math.random() * 1000);
}

function buildDecryptedLookupKey(log: WorkerLogEntry): string {
  return `${log.timestamp}:${resolveLogId(log)}`;
}

function hasDecryptedSensitiveFields(log: WorkerLogEntry): boolean {
  return Boolean(log.domain && log.domain !== '[Encrypted]' && (log.encrypt_version ?? 0) === 0);
}

/**
 * Enforces an upper bound on volatile `:memory:` plaintext rows using oldest `last_accessed_at` eviction.
 */
function enforceMemPlainCap(db: SqliteDatabase): void {
  const countObj = db.selectObject(
    'SELECT count(*) as count FROM mem_plain.decrypted_logs;'
  ) as { count?: number } | undefined;
  const total = countObj?.count ? Number(countObj.count) : 0;
  const excess = total - MAX_EPHEMERAL_PLAINTEXT_ROWS;
  if (excess > 0) {
    db.exec({
      sql: `DELETE FROM mem_plain.decrypted_logs WHERE rowid IN (
        SELECT rowid FROM mem_plain.decrypted_logs ORDER BY last_accessed_at ASC, timestamp ASC LIMIT ?
      );`,
      bind: [excess],
    });
  }
}

function upsertMemPlainRows(
  db: SqliteDatabase,
  profileId: string,
  entries: { log: WorkerLogEntry; id: number; hasCiphertext: number }[],
  now: number
): void {
  if (entries.length === 0) return;

  const memStmt = db.prepare(`
    INSERT OR REPLACE INTO mem_plain.decrypted_logs (
      profile_id, timestamp, id, domain, client_ip, geo_country, answer,
      dest_geoip, dest_country_code, dest_country, dest_isp, ecs, upstream, reason,
      has_ciphertext, action, record_type, protocol, upstream_protocol, access_point_id, access_point_name,
      latency, ttl, kem_key_id, kem_ct, last_accessed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `);

  try {
    for (const item of entries) {
      const { log, id, hasCiphertext } = item;
      memStmt.bind([
        profileId,
        log.timestamp,
        id,
        log.domain || '',
        log.client_ip || '',
        log.geo_country || null,
        log.answer || null,
        log.dest_geoip || null,
        log.dest_country_code || null,
        log.dest_country || null,
        log.dest_isp || null,
        log.ecs || null,
        log.upstream || null,
        log.reason || null,
        hasCiphertext,
        log.action || 'PASS',
        log.record_type || 'A',
        log.protocol || null,
        log.upstream_protocol || null,
        log.access_point_id || null,
        log.access_point_name || null,
        log.latency !== undefined ? log.latency : null,
        log.ttl !== undefined && log.ttl !== null ? log.ttl : null,
        log.kem_key_id || null,
        log.kem_ct || null,
        now,
      ]);
      memStmt.step();
      memStmt.reset();
    }
  } finally {
    memStmt.finalize();
  }

  enforceMemPlainCap(db);
}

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
  const memEntries: { log: WorkerLogEntry; id: number; hasCiphertext: number }[] = [];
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
      const existing = db.selectObject(
        'SELECT latest_timestamp, earliest_timestamp, total_synced_count FROM sync_watermarks WHERE profile_id = ?;',
        [profileId]
      ) as Partial<SyncWatermarkRow> | undefined;

      if (existing && existing.latest_timestamp !== undefined && existing.earliest_timestamp !== undefined) {
        const newLatest = Math.max(Number(existing.latest_timestamp), batchMaxTime);
        const newEarliest = Math.min(Number(existing.earliest_timestamp), batchMinTime);
        const newCount = Number(existing.total_synced_count || 0) + opfsPersistedCount;

        db.exec({
          sql: `
            UPDATE sync_watermarks 
            SET latest_timestamp = ?, earliest_timestamp = ?, last_synced_at = ?, total_synced_count = ?
            WHERE profile_id = ?;
          `,
          bind: [newLatest, newEarliest, now, newCount, profileId],
        });
      } else {
        db.exec({
          sql: `
            INSERT INTO sync_watermarks (profile_id, latest_timestamp, earliest_timestamp, last_synced_at, total_synced_count)
            VALUES (?, ?, ?, ?, ?);
          `,
          bind: [profileId, batchMaxTime, batchMinTime, now, opfsPersistedCount],
        });
      }
    }

    db.exec('COMMIT;');
    return { inserted: insertedCount };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

/**
 * Retrieves the current watermark boundaries and statistics for a given profile.
 *
 * @param payload - Profile identification payload.
 * @returns SyncWatermarkRow if found, or null.
 */
export function handleGetWatermark(payload: GetWatermarkPayload): SyncWatermarkRow | null {
  const db = getDatabase();
  const row = db.selectObject(
    'SELECT latest_timestamp, earliest_timestamp, last_synced_at, total_synced_count FROM sync_watermarks WHERE profile_id = ?;',
    [payload.profileId]
  ) as unknown as SyncWatermarkRow | undefined;

  // Cross-check with actual logs in local_logs to ensure watermark never falsely claims historical coverage
  const actualBounds = db.selectObject(
    'SELECT MIN(timestamp) as min_ts, MAX(timestamp) as max_ts, COUNT(*) as cnt FROM local_logs WHERE profile_id = ?;',
    [payload.profileId]
  ) as { min_ts: number | null; max_ts: number | null; cnt: number } | undefined;

  if (!row) {
    if (actualBounds && actualBounds.cnt > 0 && actualBounds.min_ts !== null && actualBounds.max_ts !== null) {
      return {
        latest_timestamp: actualBounds.max_ts,
        earliest_timestamp: actualBounds.min_ts,
        last_synced_at: Math.floor(Date.now() / 1000),
        total_synced_count: actualBounds.cnt
      };
    }
    return null;
  }

  // If sync_watermarks claims earliest_timestamp is earlier than the actual oldest log in local_logs,
  // reconcile it using actualBounds.min_ts so missing historical intervals are not erroneously skipped!
  if (actualBounds && actualBounds.cnt > 0 && actualBounds.min_ts !== null) {
    const reconciledEarliest = Math.max(row.earliest_timestamp, actualBounds.min_ts);
    const reconciledLatest = Math.max(row.latest_timestamp, actualBounds.max_ts ?? row.latest_timestamp);
    return {
      ...row,
      earliest_timestamp: reconciledEarliest,
      latest_timestamp: reconciledLatest,
      total_synced_count: Math.max(row.total_synced_count || 0, actualBounds.cnt)
    };
  }

  return row;
}

/**
 * Stores decrypted log fields either exclusively in volatile `mem_plain` (under E2EE ciphertext-at-rest)
 * or updates local_logs directly when E2EE is disabled.
 *
 * @param payload - Batch containing decrypted log entries.
 * @returns Object with the count of updated records.
 */
export function handleUpdateLogsBatch(payload: UpdateLogsBatchPayload): { updated: number } {
  const db = getDatabase();
  const { profileId, logs } = payload;
  if (!logs || logs.length === 0) return { updated: 0 };

  if (isCiphertextAtRestMode()) {
    const now = Math.floor(Date.now() / 1000);
    const entries = logs.map((log) => ({
      log,
      id: resolveLogId(log),
      hasCiphertext: log.encrypted_payload ? 1 : 0,
    }));
    db.exec('BEGIN TRANSACTION;');
    try {
      upsertMemPlainRows(db, profileId, entries, now);
      db.exec('COMMIT;');
      return { updated: logs.length };
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  db.exec('BEGIN TRANSACTION;');
  try {
    const updateStmt = db.prepare(`
      UPDATE main.local_logs SET
        domain = ?, client_ip = ?, geo_country = ?, answer = ?,
        dest_geoip = ?, dest_country_code = ?, dest_country = ?, dest_isp = ?,
        ecs = ?, upstream = ?, reason = ?, encrypt_version = 0, encrypted_payload = NULL
      WHERE profile_id = ? AND timestamp = ? AND id = ?;
    `);

    try {
      for (const log of logs) {
        updateStmt.bind([
          log.domain || '',
          log.client_ip || '',
          log.geo_country || null,
          log.answer || null,
          log.dest_geoip || null,
          log.dest_country_code || null,
          log.dest_country || null,
          log.dest_isp || null,
          log.ecs || null,
          log.upstream || null,
          log.reason || null,
          profileId,
          log.timestamp,
          log.id,
        ]);
        updateStmt.step();
        updateStmt.reset();
      }
    } finally {
      updateStmt.finalize();
    }

    db.exec('COMMIT;');
    return { updated: logs.length };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

/**
 * Retrieves records that remain encrypted in L1 OPFS so the main thread can orchestrate
 * decryption with Passkey into volatile `mem_plain`.
 *
 * @param payload - Query options containing profileId, optional window bounds, and cursor pagination.
 * @returns Array of encrypted WorkerLogEntry records.
 */
export function handleGetEncryptedLogs(payload: GetEncryptedLogsPayload): { rows: WorkerLogEntry[] } {
  const db = getDatabase();
  const limit = Math.max(1, Math.min(payload.limit || 500, 1000));
  const conditions = ['m.profile_id = ?', 'm.encrypt_version > 0'];
  const binds: (string | number)[] = [payload.profileId];

  if (payload.since !== undefined) {
    conditions.push('m.timestamp >= ?');
    binds.push(payload.since);
  }
  if (payload.until !== undefined) {
    conditions.push('m.timestamp <= ?');
    binds.push(payload.until);
  }
  if (payload.excludeCachedInMemory) {
    conditions.push(
      'NOT EXISTS (SELECT 1 FROM mem_plain.decrypted_logs d WHERE d.profile_id = m.profile_id AND d.timestamp = m.timestamp AND d.id = m.id)'
    );
  }
  if (payload.beforeTimestamp !== undefined && payload.beforeId !== undefined) {
    conditions.push('(m.timestamp < ? OR (m.timestamp = ? AND m.id < ?))');
    binds.push(payload.beforeTimestamp, payload.beforeTimestamp, payload.beforeId);
  }
  binds.push(limit);

  const rows: WorkerLogEntry[] = [];
  const stmt = db.prepare(`
    SELECT m.* FROM main.local_logs m
    WHERE ${conditions.join(' AND ')}
    ORDER BY m.timestamp DESC, m.id DESC
    LIMIT ?;
  `);

  try {
    stmt.bind(binds);
    while (stmt.step()) {
      rows.push(stmt.get<WorkerLogEntry>({}));
    }
  } finally {
    stmt.finalize();
  }

  return { rows };
}

/**
 * Updates or establishes the watermark time boundaries for a profile after
 * completing synchronization of a time interval.
 *
 * @param payload - Profile ID and interval boundaries [start, end].
 * @returns Confirmation object.
 */
export function handleUpdateWatermarkBounds(payload: UpdateWatermarkBoundsPayload): { success: boolean } {
  const db = getDatabase();
  const { profileId, start, end } = payload;
  const now = Math.floor(Date.now() / 1000);

  const existing = db.selectObject(
    'SELECT latest_timestamp, earliest_timestamp, total_synced_count FROM sync_watermarks WHERE profile_id = ?;',
    [profileId]
  ) as Partial<SyncWatermarkRow> | undefined;

  if (existing && existing.latest_timestamp !== undefined && existing.earliest_timestamp !== undefined) {
    const newLatest = Math.max(Number(existing.latest_timestamp), end);
    const newEarliest = Math.min(Number(existing.earliest_timestamp), start);

    db.exec({
      sql: `
        UPDATE sync_watermarks 
        SET latest_timestamp = ?, earliest_timestamp = ?, last_synced_at = ?
        WHERE profile_id = ?;
      `,
      bind: [newLatest, newEarliest, now, profileId]
    });
  } else {
    db.exec({
      sql: `
        INSERT INTO sync_watermarks (profile_id, latest_timestamp, earliest_timestamp, last_synced_at, total_synced_count)
        VALUES (?, ?, ?, ?, 0);
      `,
      bind: [profileId, end, start, now]
    });
  }

  return { success: true };
}
