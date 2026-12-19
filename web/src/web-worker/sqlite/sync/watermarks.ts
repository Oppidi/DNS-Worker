/**
 * @file watermarks.ts
 * @description Sync watermark querying, reconciliation against `local_logs`,
 * and boundary updates for per-profile incremental synchronization.
 */

import { getDatabase } from '../database';
import type {
  GetWatermarkPayload,
  SqliteDatabase,
  SyncWatermarkRow,
  UpdateWatermarkBoundsPayload,
} from '../types';

/**
 * Advances a profile's watermark boundaries and persisted row count after a batch insert
 * within an active database transaction.
 */
export function advanceWatermarkAfterBatch(
  db: SqliteDatabase,
  profileId: string,
  batchMinTime: number,
  batchMaxTime: number,
  opfsPersistedCount: number,
  now: number
): void {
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
