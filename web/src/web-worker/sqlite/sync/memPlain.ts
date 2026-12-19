/**
 * @file memPlain.ts
 * @description Helpers for volatile `:memory:` plaintext cache management and
 * decrypted log identity matching under E2EE ciphertext-at-rest mode.
 */

import { MAX_EPHEMERAL_PLAINTEXT_ROWS } from '../database';
import type { SqliteDatabase, WorkerLogEntry } from '../types';

/**
 * Entry queued for insertion into the volatile `mem_plain.decrypted_logs` table.
 */
export interface MemPlainEntry {
  log: WorkerLogEntry;
  id: number;
  hasCiphertext: number;
}

/**
 * Resolves a deterministic log ID, falling back to a timestamp-derived random ID when absent.
 */
export function resolveLogId(log: WorkerLogEntry): number {
  return log.id !== undefined && log.id !== null
    ? log.id
    : log.timestamp * 1000 + Math.floor(Math.random() * 1000);
}

/**
 * Builds the composite lookup key matching decrypted entries against ingested ciphertext rows.
 */
export function buildDecryptedLookupKey(log: WorkerLogEntry): string {
  return `${log.timestamp}:${resolveLogId(log)}`;
}

/**
 * Returns true when a log entry carries decrypted plaintext fields.
 */
export function hasDecryptedSensitiveFields(log: WorkerLogEntry): boolean {
  return Boolean(log.domain && log.domain !== '[Encrypted]' && (log.encrypt_version ?? 0) === 0);
}

/**
 * Enforces an upper bound on volatile `:memory:` plaintext rows using oldest `last_accessed_at` eviction.
 */
export function enforceMemPlainCap(db: SqliteDatabase): void {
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

/**
 * Inserts or replaces decrypted rows inside the volatile `mem_plain.decrypted_logs` table
 * and enforces the row cap afterwards.
 */
export function upsertMemPlainRows(
  db: SqliteDatabase,
  profileId: string,
  entries: MemPlainEntry[],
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
