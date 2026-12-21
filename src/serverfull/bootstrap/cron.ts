/**
 * @file cron.ts
 * @description Non-overlapping 60-second background cron scheduler and periodic SQLite maintenance for Serverfull mode.
 */

import worker from '../../app';
import { LogModel } from '../../models/log';
import type { Env, ExecutionContext } from '../../types';

const LOW_DISK_FREE_RATIO_THRESHOLD = 0.1;

export interface SqliteMaintenanceHandle {
  rawDb: { close(): void };
  checkpoint?(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): void;
  optimize?(): void;
  vacuumIfNeeded?(minFreeBytes?: number, minFreeRatio?: number): boolean;
  getDiskSpace?(): { totalBytes: number; freeBytes: number; freeRatio: number } | null;
}

/**
 * Checks filesystem free ratio on local SQLite storage and evicts the oldest logs
 * (count matching the previous 24 hours of ingested logs) whenever free space drops below 10%.
 */
async function enforceLowDiskSoftCap(
  env: Env,
  localSqliteDb: SqliteMaintenanceHandle | null
): Promise<void> {
  if (!localSqliteDb?.getDiskSpace || !env.DB) {
    return;
  }
  const space = localSqliteDb.getDiskSpace();
  if (!space || space.freeRatio >= LOW_DISK_FREE_RATIO_THRESHOLD) {
    return;
  }
  const freePct = (space.freeRatio * 100).toFixed(1);
  console.warn(
    `[Low Disk Guard] Free disk space is ${freePct}% (< 10%). Evicting oldest logs matching last 24h ingestion volume.`
  );
  const logModel = new LogModel(env.DB);
  const res = await logModel.evictOldestForLowDisk();
  console.warn(
    `[Low Disk Guard] Eviction summary: rowsLast24h=${res.rowsLast24h}, deletedLogs=${res.deletedLogs}, deletedOrphanKeys=${res.deletedOrphanKeys}, deletedOrphanRollups=${res.deletedOrphanRollups}`
  );
  if (res.deletedLogs > 0 && localSqliteDb.vacuumIfNeeded) {
    localSqliteDb.vacuumIfNeeded();
  }
}

/**
 * Starts the 60-second background cron scheduler with a re-entrancy lock so long-running
 * list syncs or SQLite maintenance tasks never overlap across ticks and spike CPU.
 */
export function startServerfullCronLoop(
  env: Env,
  localSqliteDb: SqliteMaintenanceHandle | null
): NodeJS.Timeout {
  let cronCounter = 0;
  let isCronRunning = false;

  return setInterval(async () => {
    if (isCronRunning) {
      console.warn('[Cron Scheduler] Previous scheduled run is still in progress; skipping overlapping tick.');
      return;
    }
    isCronRunning = true;
    try {
      cronCounter++;
      // Periodic non-blocking WAL checkpoint and snapshot retention pruning every 10 minutes
      if (localSqliteDb?.checkpoint && cronCounter % 10 === 0) {
        localSqliteDb.checkpoint('PASSIVE');
        env.SERVERFULL_SNAPSHOT_BRIDGE?.getOverview().catch(() => {});
      }
      // Periodic PRAGMA optimize every 6 hours
      if (localSqliteDb?.optimize && cronCounter % 360 === 0) {
        localSqliteDb.optimize();
      }

      const scheduledEvent = {
        cron: '* * * * *',
        scheduledTime: Date.now(),
        type: 'scheduled' as const,
        noRetry() {},
      };
      const ctx: ExecutionContext = {
        waitUntil(promise: Promise<unknown>) {
          promise.catch((err) => console.error('[Cron Task Error]:', err));
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      await worker.scheduled(scheduledEvent as any, env, ctx);

      // Every 10 minutes (and after hourly cleanup), enforce <10% free-space soft cap on local SQLite
      if (localSqliteDb?.getDiskSpace && (cronCounter % 10 === 0 || cronCounter % 60 === 0)) {
        await enforceLowDiskSoftCap(env, localSqliteDb);
      }

      // After hourly scheduled log cleanup, reclaim disk space on local SQLite when freelist is significant
      if (localSqliteDb?.vacuumIfNeeded && cronCounter % 60 === 0) {
        localSqliteDb.vacuumIfNeeded();
      }
    } catch (err) {
      console.error('[Cron Scheduler Error]:', err);
    } finally {
      isCronRunning = false;
    }
  }, 60000);
}
