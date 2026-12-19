/**
 * @file decryption.ts
 * @description E2EE decryption batch updates and retrieval of encrypted L1 OPFS records.
 */

import { getDatabase, isCiphertextAtRestMode } from '../database';
import type {
  GetEncryptedLogsPayload,
  UpdateLogsBatchPayload,
  WorkerLogEntry,
} from '../types';
import { resolveLogId, upsertMemPlainRows } from './memPlain';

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
