/**
 * @file db.ts
 * @description SQLite D1Database adapter and automatic schema migration runner for Serverfull mode.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { D1Database, D1PreparedStatement, D1Result, D1ExecResult, D1DatabaseSession } from '@cloudflare/workers-types';
import { getPackageRoot } from './config';
import { SizeCappedMap } from '../pipeline/cache';
import { ensureExactDomainTables, replaceExactDomainHashes as replaceExactHashes, verifyExactRuleHit as verifyExactHit } from './exactSet';

/**
 * Normalizes input parameter values to primitive types safely bindable by SQLite and node:sqlite.
 *
 * SQLite natively supports: NULL, INTEGER, REAL, TEXT, and BLOB.
 * node:sqlite accepts:
 *   - null
 *   - number / bigint
 *   - string
 *   - Buffer / Uint8Array (BLOB)
 *
 * In older Node.js versions (< v26.8.0) and Bun, node:sqlite rejects raw ArrayBuffer instances
 * with "TypeError: Provided value cannot be bound to SQLite parameter (ERR_INVALID_ARG_TYPE)".
 * It also rejects boolean and undefined values.
 *
 * This normalizer converts:
 *   - undefined -> null
 *   - boolean -> 1 or 0
 *   - ArrayBuffer -> Buffer.from(val)
 *   - ArrayBufferView (Uint8Array, DataView, etc.) -> Buffer.from(val.buffer, val.byteOffset, val.byteLength)
 */
export function toSqliteParam(val: unknown): any {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'boolean') {
    return val ? 1 : 0;
  }
  if (val instanceof ArrayBuffer) {
    return Buffer.from(val);
  }
  if (ArrayBuffer.isView(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  }
  return val;
}

/**
 * Normalizes values returned by SQLite into standard Cloudflare D1 types.
 *
 * node:sqlite returns BLOB columns as Uint8Array instances. Cloudflare Workers D1
 * returns BLOB columns as ArrayBuffer instances. Converting Uint8Array to ArrayBuffer
 * guarantees 100% API parity with Workers D1.
 */
export function fromSqliteValue(val: unknown): any {
  if (val instanceof Uint8Array) {
    return val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
  }
  return val;
}

export function fromSqliteRow<T = unknown>(row: Record<string, any>): T {
  const normalized: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) {
    normalized[k] = fromSqliteValue(v);
  }
  return normalized as T;
}

export class NodeD1PreparedStatement implements D1PreparedStatement {
  private params: any[] = [];

  constructor(
    public readonly db: DatabaseSync,
    public readonly sql: string,
    private readonly getStmt?: (sql: string) => StatementSync,
    private readonly evictStmt?: (sql: string) => void
  ) {}

  private prepareStmt(): StatementSync {
    return this.getStmt ? this.getStmt(this.sql) : this.db.prepare(this.sql);
  }

  bind(...values: any[]): D1PreparedStatement {
    this.params = values.map(toSqliteParam);
    return this as unknown as D1PreparedStatement;
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    try {
      const stmt = this.prepareStmt();
      const row = stmt.get(...this.params) as Record<string, any> | undefined;
      if (!row) return null;
      if (colName) {
        return fromSqliteValue(row[colName] ?? null) as T;
      }
      return fromSqliteRow<T>(row);
    } catch (err: any) {
      this.evictStmt?.(this.sql);
      console.warn(`[SQLite D1] Query error in first(): ${err.message}\nSQL: ${this.sql}`);
      throw err;
    }
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    try {
      const stmt = this.prepareStmt();
      const rows = stmt.all(...this.params) as Record<string, any>[];
      const normalizedRows = rows.map(r => fromSqliteRow<T>(r));
      return {
        results: normalizedRows,
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: rows.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0
        }
      };
    } catch (err: any) {
      this.evictStmt?.(this.sql);
      console.warn(`[SQLite D1] Query error in all(): ${err.message}\nSQL: ${this.sql}`);
      throw err;
    }
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    try {
      const stmt = this.prepareStmt();
      const result = stmt.run(...this.params);
      const changes = Number(result.changes);
      const lastInsertRowid = Number(result.lastInsertRowid);
      return {
        results: [],
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: changes,
          last_row_id: lastInsertRowid,
          changed_db: changes > 0,
          changes: changes
        }
      };
    } catch (err: any) {
      this.evictStmt?.(this.sql);
      console.warn(`[SQLite D1] Query error in run(): ${err.message}\nSQL: ${this.sql}`);
      throw err;
    }
  }

  async raw<_T = unknown[]>(options?: { columnNames?: boolean }): Promise<any> {
    try {
      const stmt = this.prepareStmt();
      const rows = stmt.all(...this.params) as Record<string, any>[];
      const rawRows = rows.map(r => Object.values(r).map(fromSqliteValue));
      if (options?.columnNames && rows.length > 0) {
        return [Object.keys(rows[0]), ...rawRows];
      }
      return rawRows;
    } catch (err: any) {
      this.evictStmt?.(this.sql);
      console.warn(`[SQLite D1] Query error in raw(): ${err.message}\nSQL: ${this.sql}`);
      throw err;
    }
  }
}

export class NodeD1Database implements D1Database {
  private readonly stmtCache = new SizeCappedMap<string, StatementSync>(256);

  constructor(
    public readonly rawDb: DatabaseSync,
    public readonly dbPath?: string
  ) {}

  private getOrPrepareStatement = (sql: string): StatementSync => {
    const cached = this.stmtCache.get(sql);
    if (cached) {
      return cached;
    }
    const stmt = this.rawDb.prepare(sql);
    this.stmtCache.set(sql, stmt);
    return stmt;
  };

  private evictStatement = (sql: string): void => {
    this.stmtCache.delete(sql);
  };


  /**
   * Returns current filesystem space metrics for the directory hosting this SQLite file,
   * or null for in-memory databases or unsupported filesystems.
   */
  getDiskSpace(): { totalBytes: number; freeBytes: number; freeRatio: number } | null {
    if (!this.dbPath || this.dbPath === ':memory:') {
      return null;
    }
    try {
      const statFs = fs.statfsSync(path.dirname(this.dbPath));
      const totalBytes = Number(statFs.blocks) * Number(statFs.bsize);
      const freeBytes = Number(statFs.bavail) * Number(statFs.bsize);
      if (totalBytes <= 0) {
        return null;
      }
      return {
        totalBytes,
        freeBytes,
        freeRatio: freeBytes / totalBytes,
      };
    } catch {
      return null;
    }
  }

  /**
   * Performs a safe SQLite VACUUM and truncates the WAL write-ahead log to reclaim disk space.
   * Always checkpoints & truncates the WAL both before and after VACUUM (even on failure),
   * and skips VACUUM gracefully when free disk space is insufficient for compaction.
   */
  vacuum(): void {
    this.stmtCache.clear();
    // Flush and shrink existing WAL first so VACUUM does not compete with a huge WAL file for disk space.
    this.checkpoint('TRUNCATE');
    try {
      if (this.dbPath && this.dbPath !== ':memory:') {
        const pageCountRow = this.rawDb.prepare('PRAGMA page_count;').get() as { page_count?: number } | undefined;
        const freelistRow = this.rawDb.prepare('PRAGMA freelist_count;').get() as { freelist_count?: number } | undefined;
        const pageSizeRow = this.rawDb.prepare('PRAGMA page_size;').get() as { page_size?: number } | undefined;

        const pageCount = Number(pageCountRow?.page_count || 0);
        const freelistCount = Number(freelistRow?.freelist_count || 0);
        const pageSize = Number(pageSizeRow?.page_size || 4096);
        const liveBytes = Math.max(0, pageCount - freelistCount) * pageSize;

        try {
          const statFs = fs.statfsSync(path.dirname(this.dbPath));
          const freeDiskBytes = Number(statFs.bavail) * Number(statFs.bsize);
          // In WAL mode VACUUM builds a compacted copy of live pages and commits them through WAL.
          const requiredBytes = liveBytes * 2 + 64 * 1024 * 1024;
          if (freeDiskBytes < requiredBytes) {
            console.warn(
              `[SQLite D1] Skipping VACUUM: insufficient free disk space (${(freeDiskBytes / (1024 * 1024)).toFixed(1)} MiB free, ~${(requiredBytes / (1024 * 1024)).toFixed(1)} MiB needed for ${(liveBytes / (1024 * 1024)).toFixed(1)} MiB live data). WAL was checkpointed.`
            );
            return;
          }
        } catch {
          // If statfsSync is unavailable on this filesystem, proceed and let SQLite enforce limits.
        }
      }

      this.rawDb.exec('VACUUM;');
    } catch (err: unknown) {
      console.warn('[SQLite D1] VACUUM warning:', err);
    } finally {
      // Ensure the WAL file is always truncated after VACUUM, even if VACUUM threw (e.g. SQLITE_FULL).
      this.checkpoint('TRUNCATE');
    }
  }

  /**
   * Truncates oversized WAL files and reclaims unused SQLite pages via VACUUM
   * only when the freelist exceeds either the absolute byte threshold or the
   * fraction of total database pages.
   *
   * @param minFreeBytes - Minimum reclaimable freelist size in bytes (default 64 MiB).
   * @param minFreeRatio - Minimum freelist_count / page_count ratio (default 0.1).
   * @returns True when VACUUM was executed, false otherwise.
   */
  vacuumIfNeeded(minFreeBytes = 64 * 1024 * 1024, minFreeRatio = 0.1): boolean {
    try {
      // Always checkpoint & truncate an oversized WAL even when freelist is below threshold.
      if (this.dbPath && this.dbPath !== ':memory:') {
        const walPath = `${this.dbPath}-wal`;
        try {
          if (fs.existsSync(walPath) && fs.statSync(walPath).size >= 64 * 1024 * 1024) {
            this.stmtCache.clear();
            this.checkpoint('TRUNCATE');
          }
        } catch {
          // Non-fatal WAL size probe failure
        }
      }

      const pageCountRow = this.rawDb.prepare('PRAGMA page_count;').get() as { page_count?: number } | undefined;
      const freelistRow = this.rawDb.prepare('PRAGMA freelist_count;').get() as { freelist_count?: number } | undefined;
      const pageSizeRow = this.rawDb.prepare('PRAGMA page_size;').get() as { page_size?: number } | undefined;

      const pageCount = Number(pageCountRow?.page_count || 0);
      const freelistCount = Number(freelistRow?.freelist_count || 0);
      const pageSize = Number(pageSizeRow?.page_size || 4096);

      if (pageCount <= 0 || freelistCount <= 0) {
        return false;
      }

      const freeBytes = freelistCount * pageSize;
      const freeRatio = freelistCount / pageCount;

      if (freeBytes >= minFreeBytes || freeRatio >= minFreeRatio) {
        console.log(
          `[SQLite D1] Reclaiming ${(freeBytes / (1024 * 1024)).toFixed(1)} MiB (${(freeRatio * 100).toFixed(1)}% free pages) via VACUUM.`
        );
        this.vacuum();
        return true;
      }
      return false;
    } catch (err: unknown) {
      console.warn('[SQLite D1] vacuumIfNeeded check warning:', err);
      return false;
    }
  }

  /**
   * Flushes committed WAL write-ahead log pages back into the main database file.
   * - PASSIVE (default): checkpoints as many frames as possible without blocking concurrent readers or writers.
   * - TRUNCATE: blocks until all transactions finish and truncates the WAL file to zero bytes.
   */
  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): void {
    try {
      this.rawDb.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch (err: unknown) {
      console.warn(`[SQLite D1] Checkpoint (${mode}) warning:`, err);
    }
  }

  /**
   * Runs SQLite PRAGMA optimize to update internal query planner statistics on high-volume tables and indices.
   */
  optimize(): void {
    try {
      this.rawDb.exec('PRAGMA optimize;');
    } catch (err: unknown) {
      console.warn('[SQLite D1] PRAGMA optimize warning:', err);
    }
  }

  /**
   * Replaces the exact 64-bit domain hash index for a synchronized global filter list.
   */
  replaceExactDomainHashes(
    listUrl: string,
    flatHashes: Uint8Array,
    ruleCount: number,
    updatedAt: number
  ): void {
    try {
      this.stmtCache.clear();
      replaceExactHashes(
        this.rawDb,
        (mode) => this.checkpoint(mode),
        listUrl,
        flatHashes,
        ruleCount,
        updatedAt
      );
    } catch (err: unknown) {
      console.warn(`[SQLite D1] replaceExactDomainHashes warning for ${listUrl}:`, err);
    }
  }

  /**
   * Confirms whether a Bloom-hit candidate rule entry genuinely exists in the
   * Serverfull exact hash store (`null` means not all lists are indexed yet).
   */
  verifyExactRuleHit(listUrls: readonly string[], candidateEntry: string): boolean | null {
    return verifyExactHit(this.rawDb, listUrls, candidateEntry);
  }

  private batchMutex: Promise<void> = Promise.resolve();

  prepare(query: string): D1PreparedStatement {
    return new NodeD1PreparedStatement(
      this.rawDb,
      query,
      this.getOrPrepareStatement,
      this.evictStatement
    ) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const acquireLock = this.batchMutex;
    let releaseLock: () => void;
    this.batchMutex = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await acquireLock;
    try {
      this.rawDb.exec('BEGIN IMMEDIATE');
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const res = await stmt.run<T>();
          results.push(res);
        }
        this.rawDb.exec('COMMIT');
        return results;
      } catch (err) {
        this.rawDb.exec('ROLLBACK');
        throw err;
      }
    } finally {
      releaseLock!();
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.stmtCache.clear();
    this.rawDb.exec(query);
    return { count: 0, duration: 0 };
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump() is not supported in NodeD1Database');
  }

  close(): void {
    try {
      this.stmtCache.clear();
      this.rawDb.close();
    } catch {}
  }

  withSession(_constraintOrBookmark?: string): D1DatabaseSession {
    const session = Object.assign(this, {
      getBookmark: () => null
    });
    return session as unknown as D1DatabaseSession;
  }
}

/**
 * Runs all pending migrations from migrations/ directory.
 */
export function runMigrations(db: DatabaseSync, migrationsDir: string): void {
  // Ensure migrations tracking table exists (supports d1_migrations and imports legacy _cf_d1_migrations)
  db.exec(`
    CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  try {
    db.exec(`
      INSERT OR IGNORE INTO d1_migrations (name, applied_at)
        SELECT name, applied_at FROM _cf_d1_migrations;
    `);
  } catch {}

  if (!fs.existsSync(migrationsDir)) {
    console.warn(`[Migrations] Directory not found: ${migrationsDir}`);
    return;
  }

  const files = fs.readdirSync(migrationsDir)
    .filter((f: string) => f.endsWith('.sql'))
    .sort();

  const stmtGet = db.prepare('SELECT name FROM d1_migrations WHERE name = ?');
  const stmtInsertD1 = db.prepare('INSERT OR REPLACE INTO d1_migrations (name, applied_at) VALUES (?, ?)');

  let appliedCount = 0;
  for (const file of files) {
    const existing = stmtGet.get(file);
    if (existing) continue;

    const filePath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(filePath, 'utf-8');

    console.log(`[Migrations] Applying ${file}...`);
    const needsFkOff = /PRAGMA\s+foreign_keys\s*=\s*OFF|DROP\s+TABLE/i.test(sql);
    if (needsFkOff) {
      // SQLite ignores PRAGMA foreign_keys changes inside an active transaction
      db.exec('PRAGMA foreign_keys = OFF;');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      const appliedAt = Math.floor(Date.now() / 1000);
      stmtInsertD1.run(file, appliedAt);
      db.exec('COMMIT');
      appliedCount++;
    } catch (err: any) {
      db.exec('ROLLBACK');
      console.error(`[Migrations] Failed to apply ${file}:`, err.message || err);
      throw err;
    } finally {
      if (needsFkOff) {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  if (appliedCount > 0) {
    console.log(`[Migrations] Successfully applied ${appliedCount} migration(s).`);
  } else {
    console.log('[Migrations] Database schema is up-to-date.');
  }
}

/**
 * Initializes SQLite database for Serverfull mode with WAL mode and runs pending migrations.
 *
 * @param dbPath - Target SQLite database file path.
 * @param rootDir - Root directory containing migrations/ folder.
 * @param skipMigrations - When true, skips migration execution (e.g. for cluster worker processes).
 */
export function initServerfullDb(dbPath: string, rootDir: string = getPackageRoot(), skipMigrations = false): NodeD1Database {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Seamlessly migrate legacy database from ./data/dns_worker.sqlite if target database does not exist yet
  if (!fs.existsSync(dbPath)) {
    const legacyPath = path.join(process.cwd(), 'data', 'dns_worker.sqlite');
    if (fs.existsSync(legacyPath) && path.resolve(legacyPath) !== path.resolve(dbPath)) {
      try {
        fs.copyFileSync(legacyPath, dbPath);
        console.log(`[SQLite D1] Seamlessly migrated existing database from ${legacyPath} to ${dbPath}`);
      } catch {
        /* If copy fails, fresh database will be initialized */
      }
    }
  }

  console.log(`[SQLite D1] Connecting to database at: ${dbPath}`);
  const rawDb = new DatabaseSync(dbPath);

  // Configure SQLite for high concurrency, zero-copy memory reads & integrity
  rawDb.exec('PRAGMA journal_mode = WAL;');
  rawDb.exec('PRAGMA synchronous = NORMAL;');
  rawDb.exec('PRAGMA busy_timeout = 5000;');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  rawDb.exec('PRAGMA temp_store = MEMORY;');
  rawDb.exec('PRAGMA cache_size = -64000;'); // 64 MB in-memory page cache
  rawDb.exec('PRAGMA mmap_size = 268435456;'); // 256 MB zero-copy memory-mapped I/O
  rawDb.exec('PRAGMA wal_autocheckpoint = 1000;'); // Automatically checkpoint WAL every 1000 pages (~4MB)
  rawDb.exec('PRAGMA journal_size_limit = 67108864;'); // Cap retained WAL/journal size at 64 MiB after checkpoint

  // Run migrations if not skipped
  if (!skipMigrations) {
    const migrationsDir = path.join(rootDir, 'migrations');
    runMigrations(rawDb, migrationsDir);
  }

  // Ensure Serverfull-only exact domain hash verification tables exist
  ensureExactDomainTables(rawDb);

  return new NodeD1Database(rawDb, dbPath);
}
