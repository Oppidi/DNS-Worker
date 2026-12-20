import { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { SystemSettingsModel } from "../systemSettings";
import { KemKeyModel } from "../kemKey";
import { prepareBoundedLogDeleteStatement } from "./core";

export interface LowDiskEvictionResult {
  rowsLast24h: number;
  deletedLogs: number;
  deletedOrphanKeys: number;
  deletedOrphanRollups: number;
  evictedUpToTimestamp: number | null;
}

/**
 * Model responsible for enforcing log retention policies and purging
 * expired raw resolution logs and rollup records.
 */
export class LogRetentionModel {
  private readonly settingsModel: SystemSettingsModel;

  constructor(
    private readonly db: D1Database,
    settingsModel?: SystemSettingsModel
  ) {
    this.settingsModel = settingsModel ?? new SystemSettingsModel(db);
  }

  /**
   * Global log cleanup: runs on every cron trigger.
   *
   * Applies three independent safety caps:
   *   1. Time-based: deletes logs older than min(user_setting, MAX_LOG_RETENTION_DAYS).
   *      The global cap prevents users from setting arbitrarily long retention periods
   *      (e.g. 360 days) that would cause D1 to overflow.
   *   2. Batch limiting: deletes bounded rows per profile per run based on batchLimit
   *      to prevent write spikes.
   *   3. Daily quota budget: tracks deleted rows today via SystemSettingsModel,
   *      capping total deletions at dailyBudget per UTC day to prevent exhausting
   *      Cloudflare D1 daily write quota (100k writes/day).
   *
   * @param maxRetentionDays - Hard cap on log retention days (default 30).
   * @param batchLimit - Maximum total log rows deleted across all profiles in this run (default 1000).
   * @param dailyBudget - Maximum total log rows deleted across all profiles per day (default 20000).
   */
  async cleanupGlobal(
    maxRetentionDays = 30,
    batchLimit = 1000,
    dailyBudget = 20000
  ): Promise<number> {
    try {
      const { results: profiles } = await this.db.prepare(
        "SELECT id, settings FROM profiles"
      ).all<{ id: string; settings: string }>();

      if (!profiles || profiles.length === 0) {
        return 0;
      }

      // ── Daily Cleanup Budget Check ──────────────────────────────────────────
      const todayDate = new Date().toISOString().slice(0, 10);
      let deletedToday = 0;

      if (dailyBudget > 0) {
        try {
          const savedDate = await this.settingsModel.get("log_cleanup_daily_date");
          const savedCount = await this.settingsModel.get("log_cleanup_daily_count");
          if (savedDate === todayDate && savedCount) {
            deletedToday = parseInt(savedCount, 10) || 0;
          }
        } catch (err) {
          console.warn("[LogRetentionModel] Failed to read daily cleanup settings:", err);
        }
      }

      const remainingBudget = dailyBudget > 0 ? Math.max(0, dailyBudget - deletedToday) : batchLimit;
      const canDeleteLogs = dailyBudget <= 0 || remainingBudget > 0;

      if (dailyBudget > 0 && remainingBudget <= 0) {
        console.log(
          `[LogRetentionModel] cleanupGlobal: daily budget reached (${deletedToday}/${dailyBudget}), skipping raw log deletion for today (${todayDate})`
        );
      }

      // Distribute batchLimit evenly across profiles without exceeding effectiveBatchLimit / dailyBudget
      const effectiveBatchLimit = dailyBudget > 0 ? Math.min(batchLimit, remainingBudget) : batchLimit;
      const maxProfilesForLogs = effectiveBatchLimit > 0 ? Math.min(profiles.length, effectiveBatchLimit) : 0;
      const perProfileLimit = maxProfilesForLogs > 0 ? Math.floor(effectiveBatchLimit / maxProfilesForLogs) : 0;

      const rollupStatements: D1PreparedStatement[] = [];
      const logDeleteStatements: D1PreparedStatement[] = [];

      let logCleanupIndex = 0;
      for (const profile of profiles) {
        // ── 1. Time-based retention calculation ─────────────────────────────────
        let days = 30;
        try {
          const settings = JSON.parse(profile.settings);
          if (settings?.log_retention_days != null) {
            days = Number(settings.log_retention_days);
          }
        } catch {
          // Use default on parse error
        }

        // Enforce global hard cap: user setting cannot exceed maxRetentionDays
        const effectiveDays = Math.min(days, maxRetentionDays);
        const threshold = Math.floor(Date.now() / 1000 - effectiveDays * 24 * 3600);

        // Purge expired rollups matching retention policy across all metric types.
        // Specifying metric_type allows SQLite to utilize the composite primary key
        // (profile_id, metric_type, hour_timestamp) for instant index range seeks,
        // avoiding profile-wide table scans.
        const METRIC_TYPES = ['action', 'client', 'dest', 'domain', 'isp'] as const;
        for (const metric of METRIC_TYPES) {
          rollupStatements.push(
            this.db.prepare(
              "DELETE FROM hourly_rollups WHERE profile_id = ? AND metric_type = ? AND hour_timestamp < ?"
            ).bind(profile.id, metric, threshold)
          );
        }

        // Delete bounded number of rows per profile per hourly cron run if budget remains
        if (canDeleteLogs && perProfileLimit > 0 && logCleanupIndex < maxProfilesForLogs) {
          logCleanupIndex++;
          const deleteStmt = await prepareBoundedLogDeleteStatement(
            this.db,
            profile.id,
            threshold,
            perProfileLimit
          );
          if (deleteStmt) {
            logDeleteStatements.push(deleteStmt);
          }
        }
      }

      // Execute rollup deletions in chunks
      const CHUNK_SIZE = 50;
      if (rollupStatements.length > 0) {
        for (let i = 0; i < rollupStatements.length; i += CHUNK_SIZE) {
          const chunk = rollupStatements.slice(i, i + CHUNK_SIZE);
          await this.db.batch(chunk);
        }
      }

      // Execute log deletions in chunks and track affected rows
      let newlyDeletedLogs = 0;
      if (logDeleteStatements.length > 0) {
        for (let i = 0; i < logDeleteStatements.length; i += CHUNK_SIZE) {
          const chunk = logDeleteStatements.slice(i, i + CHUNK_SIZE);
          const results = await this.db.batch(chunk);
          if (Array.isArray(results)) {
            for (const res of results) {
              if (res?.meta?.changes !== undefined) {
                newlyDeletedLogs += res.meta.changes;
              } else if (res?.meta?.rows_written !== undefined) {
                newlyDeletedLogs += res.meta.rows_written;
              }
            }
          }
        }

        // Persist daily cleanup counter to system_settings
        if (dailyBudget > 0) {
          const updatedTotal = deletedToday + newlyDeletedLogs;
          try {
            await this.settingsModel.setMany({
              log_cleanup_daily_date: todayDate,
              log_cleanup_daily_count: String(updatedTotal)
            });
          } catch (err) {
            console.warn("[LogRetentionModel] Failed to persist daily cleanup count:", err);
          }
        }
      }

      // ── Orphan kem_keys cleanup (Zero Dependents) ───────────────────────────
      // Automatically purges kem_keys that have zero referencing logs in D1,
      // strictly ensuring keys with active dependent logs are preserved regardless of age.
      // Performance optimization: only run orphan key cleanup if logs were actually purged
      // in this run (newlyDeletedLogs > 0), OR once a day during the first UTC run.
      // This eliminates redundant subqueries during normal hours when zero logs were deleted.
      let isDailyOrphanCheckDue = false;
      try {
        const lastOrphanCleanupDate = await this.settingsModel.get("kem_orphan_cleanup_date");
        if (lastOrphanCleanupDate !== todayDate) {
          isDailyOrphanCheckDue = true;
        }
      } catch {
        // Fallback to checking newlyDeletedLogs only
      }

      if (newlyDeletedLogs > 0 || isDailyOrphanCheckDue) {
        if (isDailyOrphanCheckDue) {
          // Walk hourly_rollups distinct profile_ids via clustered PK seeks (O(distinct profiles))
          // instead of `profile_id NOT IN (SELECT id FROM profiles)` which forces a full-table scan.
          try {
            const validProfileIds = new Set(profiles.map((p) => p.id));
            const orphanRollupDeletes: D1PreparedStatement[] = [];
            let cursor = "";
            for (let step = 0; step < 200; step++) {
              const next = await this.db
                .prepare("SELECT profile_id FROM hourly_rollups WHERE profile_id > ? ORDER BY profile_id ASC LIMIT 1")
                .bind(cursor)
                .first<{ profile_id: string } | null>();
              if (!next?.profile_id) break;
              cursor = next.profile_id;
              if (!validProfileIds.has(cursor)) {
                orphanRollupDeletes.push(
                  this.db.prepare("DELETE FROM hourly_rollups WHERE profile_id = ?").bind(cursor)
                );
              }
            }
            if (orphanRollupDeletes.length > 0) {
              for (let i = 0; i < orphanRollupDeletes.length; i += CHUNK_SIZE) {
                await this.db.batch(orphanRollupDeletes.slice(i, i + CHUNK_SIZE));
              }
            }
          } catch {
            // Non-critical orphan rollup cleanup error
          }
        }

        try {
          const kemKeyModel = new KemKeyModel(this.db);
          const deletedOrphanKeys = await kemKeyModel.cleanupOrphans(86400, 100);
          if (isDailyOrphanCheckDue) {
            await this.settingsModel.set("kem_orphan_cleanup_date", todayDate).catch(() => {});
          }
          if (deletedOrphanKeys > 0) {
            console.log(
              `[LogRetentionModel] Cleaned up ${deletedOrphanKeys} orphaned kem_keys with zero referencing logs.`
            );
          }
        } catch (kemErr) {
          console.warn("[LogRetentionModel] Failed to cleanup orphaned kem_keys:", kemErr);
        }
      }

      console.log(
        `[LogRetentionModel] cleanupGlobal: processed ${profiles.length} profile(s), deleted=${newlyDeletedLogs}, maxRetentionDays=${maxRetentionDays}d, batchLimit=${batchLimit} (effective=${effectiveBatchLimit}, perProfile=${perProfileLimit}), dailyBudget=${dailyBudget} (today: ${deletedToday + newlyDeletedLogs}/${dailyBudget})`
      );
      return newlyDeletedLogs;
    } catch (e: any) {
      console.error("[LogRetentionModel] cleanupGlobal failed:", e.message || e);
      return 0;
    }
  }

  /**
   * Evicts the oldest resolution logs across all profiles in response to low disk space,
   * deleting a row count equal to the previous 24 hours of ingested logs by default.
   * Deletes in bounded chunks with WAL truncation (when supported by local SQLite) and
   * removes orphaned `kem_keys` and orphaned `hourly_rollups` so no orphan rows remain.
   *
   * @param targetRows - Optional override for rows to evict; defaults to logs written in the last 24h.
   * @param chunkSize - Maximum rows deleted per chunk (default 5000).
   * @returns Summary of evicted rows and cleaned-up orphan records.
   */
  async evictOldestForLowDisk(
    targetRows?: number,
    chunkSize = 5000
  ): Promise<LowDiskEvictionResult> {
    const empty: LowDiskEvictionResult = {
      rowsLast24h: 0,
      deletedLogs: 0,
      deletedOrphanKeys: 0,
      deletedOrphanRollups: 0,
      evictedUpToTimestamp: null,
    };

    try {
      const { results: profiles } = await this.db
        .prepare("SELECT id FROM profiles")
        .all<{ id: string }>();

      const validProfileIds = new Set((profiles || []).map((p) => p.id));
      const nowSec = Math.floor(Date.now() / 1000);
      const since24h = nowSec - 86400;

      // Sum rows written in the last 24h using clustered PK range counts per profile.
      let rowsLast24h = 0;
      for (const profileId of validProfileIds) {
        const countRow = await this.db
          .prepare("SELECT COUNT(*) AS cnt FROM logs WHERE profile_id = ? AND timestamp >= ?")
          .bind(profileId, since24h)
          .first<{ cnt: number } | null>();
        rowsLast24h += Number(countRow?.cnt || 0);
      }

      const rowsToEvict = targetRows !== undefined ? Math.max(0, Math.floor(targetRows)) : rowsLast24h;
      let deletedLogs = 0;
      let evictedUpToTimestamp: number | null = null;

      const localDb = this.db as unknown as {
        checkpoint?: (mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE') => void;
      };
      const hasCheckpoint = typeof localDb.checkpoint === 'function';
      const safeChunkSize = Math.max(100, Math.min(chunkSize, 10000));

      while (deletedLogs < rowsToEvict && validProfileIds.size > 0) {
        const remaining = rowsToEvict - deletedLogs;
        const perBatchLimit = Math.min(safeChunkSize, remaining);

        // Collect oldest candidate rows per profile, merge globally by (timestamp, id).
        const candidates: Array<{ profile_id: string; timestamp: number; id: number }> = [];
        for (const profileId of validProfileIds) {
          const { results } = await this.db
            .prepare(
              "SELECT profile_id, timestamp, id FROM logs WHERE profile_id = ? ORDER BY timestamp ASC, id ASC LIMIT ?"
            )
            .bind(profileId, perBatchLimit)
            .all<{ profile_id: string; timestamp: number; id: number }>();
          if (results && results.length > 0) {
            candidates.push(...results);
          }
        }

        if (candidates.length === 0) {
          break;
        }

        candidates.sort((a, b) => (a.timestamp - b.timestamp) || (a.id - b.id));
        const selected = candidates.slice(0, perBatchLimit);

        // Track maximum (timestamp, id) boundary per profile to execute PK range DELETEs.
        const boundaries = new Map<string, { timestamp: number; id: number }>();
        for (const row of selected) {
          boundaries.set(row.profile_id, { timestamp: row.timestamp, id: row.id });
          if (evictedUpToTimestamp === null || row.timestamp > evictedUpToTimestamp) {
            evictedUpToTimestamp = row.timestamp;
          }
        }

        let deletedInChunk = 0;
        for (const [profileId, boundary] of boundaries.entries()) {
          const res = await this.db
            .prepare(
              "DELETE FROM logs WHERE profile_id = ? AND timestamp <= ? AND (timestamp < ? OR id <= ?)"
            )
            .bind(profileId, boundary.timestamp, boundary.timestamp, boundary.id)
            .run();
          deletedInChunk += res.meta?.changes ?? res.meta?.rows_written ?? 0;
        }

        deletedLogs += deletedInChunk;
        if (hasCheckpoint && deletedInChunk > 0) {
          localDb.checkpoint?.('TRUNCATE');
        }
        if (deletedInChunk === 0) {
          break;
        }
      }

      // Clean up orphaned hourly_rollups belonging to deleted profiles (clustered PK cursor walk).
      let deletedOrphanRollups = 0;
      try {
        let cursor = "";
        for (let step = 0; step < 200; step++) {
          const next = await this.db
            .prepare("SELECT profile_id FROM hourly_rollups WHERE profile_id > ? ORDER BY profile_id ASC LIMIT 1")
            .bind(cursor)
            .first<{ profile_id: string } | null>();
          if (!next?.profile_id) break;
          cursor = next.profile_id;
          if (!validProfileIds.has(cursor)) {
            const delRes = await this.db
              .prepare("DELETE FROM hourly_rollups WHERE profile_id = ?")
              .bind(cursor)
              .run();
            deletedOrphanRollups += delRes.meta?.changes ?? delRes.meta?.rows_written ?? 0;
          }
        }
      } catch (err) {
        console.warn("[LogRetentionModel] Low-disk orphan rollup cleanup warning:", err);
      }

      // Clean up orphaned kem_keys referencing zero logs (5-min safety window protects in-flight keys).
      let deletedOrphanKeys = 0;
      try {
        const kemKeyModel = new KemKeyModel(this.db);
        const safetyWindowSec = 300;
        for (let iter = 0; iter < 20; iter++) {
          const removed = await kemKeyModel.cleanupOrphans(safetyWindowSec, 1000);
          deletedOrphanKeys += removed;
          if (removed < 1000) {
            break;
          }
        }
      } catch (err) {
        console.warn("[LogRetentionModel] Low-disk orphan kem_keys cleanup warning:", err);
      }

      if (hasCheckpoint && (deletedLogs > 0 || deletedOrphanKeys > 0 || deletedOrphanRollups > 0)) {
        localDb.checkpoint?.('TRUNCATE');
      }

      return {
        rowsLast24h,
        deletedLogs,
        deletedOrphanKeys,
        deletedOrphanRollups,
        evictedUpToTimestamp,
      };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[LogRetentionModel] evictOldestForLowDisk failed:", msg);
      return empty;
    }
  }
}
