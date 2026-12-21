import { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { ResolutionLog } from "../../types";
import { escapeLikePattern, normalizeBoundedLimit } from "../../utils/sql";
import { normalizeKemCtToBase64, normalizeLogBatchKemCt } from "../../lib/crypto/e2ee/base64";

let logSeqCounter = 0;

/**
 * Generates a unique, monotonically increasing 64-bit safe integer ID for log records.
 * Fits within JavaScript Number.MAX_SAFE_INTEGER (9,007,199,254,740,991) and is valid until year 2255.
 *
 * Combines milliseconds timestamp with local sequence counter to guarantee uniqueness
 * across micro-batches and concurrent resolutions.
 *
 * @returns Monotonically increasing 64-bit safe integer ID.
 */
export function generateLogId(): number {
  const seq = (logSeqCounter++) % 1000;
  return Date.now() * 1000 + seq;
}

/**
 * Filter and pagination options for retrieving raw resolution logs.
 */
export interface GetLogsOptions {
  since: number;
  until: number;
  status?: string;
  search?: string;
  before?: number;
  limit?: number;
  access_point_id?: string;
  dest_country?: string;
  isp?: string;
  export?: boolean;
  domain?: string;
  geo_country?: string;
  reason?: string;
  record_type?: string;
}

/**
 * Prepares a bounded single-range DELETE statement for expired logs of a profile
 * without using multi-column `(profile_id, timestamp, id) IN (SELECT ...)` subqueries,
 * which can degrade to N×M full-table scans on libSQL/Turso.
 *
 * @param db - D1Database instance.
 * @param profileId - Profile identifier.
 * @param olderThanTimestamp - Cutoff timestamp (exclusive) in seconds.
 * @param limit - Maximum number of log rows to delete in this batch (must be > 0).
 * @returns Prepared DELETE statement when expired logs exist, or null if none exist.
 */
export async function prepareBoundedLogDeleteStatement(
  db: D1Database,
  profileId: string,
  olderThanTimestamp: number,
  limit: number
): Promise<D1PreparedStatement | null> {
  if (limit <= 0) return null;

  const { results } = await db
    .prepare(
      "SELECT timestamp, id FROM logs WHERE profile_id = ? AND timestamp < ? ORDER BY timestamp ASC, id ASC LIMIT ?"
    )
    .bind(profileId, olderThanTimestamp, limit)
    .all<{ timestamp: number; id: number }>();

  if (!results || results.length === 0) {
    return null;
  }

  if (results.length < limit) {
    return db
      .prepare("DELETE FROM logs WHERE profile_id = ? AND timestamp < ?")
      .bind(profileId, olderThanTimestamp);
  }

  const boundary = results[results.length - 1];
  return db
    .prepare(
      "DELETE FROM logs WHERE profile_id = ? AND timestamp <= ? AND (timestamp < ? OR id <= ?)"
    )
    .bind(profileId, boundary.timestamp, boundary.timestamp, boundary.id);
}

/**
 * Core model handling raw resolution log persistence, point lookups,
 * filtered pagination, and profile-scoped deletions.
 */
export class LogCoreModel {
  constructor(private readonly db: D1Database) {}

  /**
   * Generates a prepared D1 INSERT statement for a single resolution log entry.
   *
   * @param log - Resolution log entry to insert.
   * @returns D1PreparedStatement ready for single or batch execution.
   */
  createInsertStatement(log: ResolutionLog): D1PreparedStatement {
    const logId = log.id ?? generateLogId();
    return this.db.prepare(
      "INSERT INTO logs (profile_id, timestamp, id, access_point_id, client_ip, geo_country, domain, record_type, protocol, action, reason, answer, dest_geoip, ecs, upstream, upstream_protocol, latency, ttl, dest_country_code, dest_country, dest_isp, encrypt_version, kem_key_id, encrypted_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      log.profile_id,
      log.timestamp,
      logId,
      log.access_point_id || null,
      log.client_ip,
      log.geo_country || null,
      log.domain,
      log.record_type,
      log.protocol || null,
      log.action,
      log.reason || null,
      log.answer || null,
      log.dest_geoip || null,
      log.ecs || null,
      log.upstream || null,
      log.upstream_protocol || null,
      log.latency || null,
      log.ttl ?? null,
      log.dest_country_code || null,
      log.dest_country || null,
      log.dest_isp || null,
      log.encrypt_version ?? 0,
      log.kem_key_id || null,
      log.encrypted_payload || null
    );
  }

  /**
   * Inserts a single resolution log synchronously into D1.
   *
   * @param log - Resolution log to insert.
   * @returns Promise resolving to true if inserted successfully.
   */
  async insert(log: ResolutionLog): Promise<boolean> {
    const result = await this.createInsertStatement(log).run();
    return result.success;
  }

  /**
   * Retrieves a paginated list of resolution logs based on provided query filters.
   *
   * @param profileId - Profile identifier.
   * @param options - Filtering and pagination options.
   * @returns Array of resolution log records.
   */
  async getLogs(profileId: string, options: GetLogsOptions): Promise<ResolutionLog[]> {
    let baseSelect = "";
    if (options.export) {
      baseSelect = `
        SELECT l.profile_id, l.access_point_id, l.timestamp, l.client_ip, l.geo_country, l.domain, l.record_type, l.protocol, l.action, l.reason, l.answer, l.dest_geoip, l.ecs, l.upstream, l.upstream_protocol, l.latency, l.ttl, l.dest_country_code, l.dest_country, l.dest_isp, l.encrypt_version, l.kem_key_id, l.encrypted_payload, k.kem_ct
        FROM logs l
        LEFT JOIN kem_keys k ON l.kem_key_id = k.id
      `;
    } else {
      baseSelect = `
        SELECT l.id, l.timestamp, l.client_ip, l.domain, l.action, l.record_type, l.protocol, l.upstream_protocol, l.latency, l.ttl, l.answer, l.geo_country, l.reason, l.access_point_id, l.dest_country_code, l.dest_country, l.dest_isp, l.encrypt_version, l.kem_key_id, l.encrypted_payload, k.kem_ct, ap.name as access_point_name 
        FROM logs l
        LEFT JOIN access_points ap ON l.access_point_id = ap.id
        LEFT JOIN kem_keys k ON l.kem_key_id = k.id
      `;
    }

    const whereClauses: string[] = ["l.profile_id = ?"];
    const params: (string | number)[] = [profileId];

    // Place equality filters first so SQLite query planner matches composite indexes prefix
    if (options.access_point_id) {
      whereClauses.push("l.access_point_id = ?");
      params.push(options.access_point_id);
    }
    if (options.status) {
      whereClauses.push("l.action = ?");
      params.push(options.status);
    }
    if (options.geo_country) {
      whereClauses.push("l.geo_country = ?");
      params.push(options.geo_country.toUpperCase());
    }
    if (options.reason) {
      whereClauses.push("l.reason = ?");
      params.push(options.reason);
    }
    if (options.domain) {
      whereClauses.push("l.domain = ?");
      params.push(options.domain);
    }
    if (options.record_type) {
      whereClauses.push("l.record_type = ?");
      params.push(options.record_type);
    }
    if (options.search) {
      whereClauses.push("l.domain LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(options.search)}%`);
    }
    if (options.before) {
      whereClauses.push("l.timestamp < ?");
      params.push(options.before);
    }

    whereClauses.push("l.timestamp >= ?");
    params.push(options.since);
    whereClauses.push("l.timestamp <= ?");
    params.push(options.until);

    if (options.dest_country) {
      whereClauses.push(`UPPER(CASE 
        WHEN l.dest_country_code IS NOT NULL AND l.dest_country_code != '' THEN l.dest_country_code
        WHEN l.dest_geoip IS NOT NULL AND l.dest_geoip != '' AND l.dest_geoip LIKE '{%' THEN json_extract(l.dest_geoip, '$.country_code')
        ELSE ''
      END) = ?`);
      params.push(options.dest_country.toUpperCase());
    }
    if (options.isp) {
      whereClauses.push(`(CASE 
        WHEN l.dest_isp IS NOT NULL AND l.dest_isp != '' THEN l.dest_isp
        WHEN l.dest_geoip IS NOT NULL AND l.dest_geoip != '' AND l.dest_geoip LIKE '{%' THEN COALESCE(NULLIF(json_extract(l.dest_geoip, '$.isp'), ''), json_extract(l.dest_geoip, '$.org'))
        ELSE ''
      END) = ?`);
      params.push(options.isp);
    }

    let queryStr = baseSelect + " WHERE " + whereClauses.join(" AND ");

    if (options.export) {
      queryStr += " ORDER BY l.timestamp DESC LIMIT 5000";
    } else {
      const limit = normalizeBoundedLimit(options.limit, 50, 1000);
      queryStr += " ORDER BY l.timestamp DESC LIMIT ?";
      params.push(limit);
    }

    const { results } = await this.db.prepare(queryStr).bind(...params).all<ResolutionLog>();
    return normalizeLogBatchKemCt(results);
  }

  /**
   * Retrieves a single resolution log by ID and optional timestamp for fast indexed lookup.
   *
   * @param profileId - Profile identifier.
   * @param logId - Unique log integer ID.
   * @param timestamp - Optional timestamp to hit primary key index prefix.
   * @returns Detailed log entry or null if not found.
   */
  async getLog(profileId: string, logId: number, timestamp?: number): Promise<ResolutionLog | null> {
    if (timestamp !== undefined && !isNaN(timestamp)) {
      const row = await this.db.prepare(`
        SELECT l.*, p.name as profile_name, ap.name as access_point_name, k.kem_ct
        FROM logs l 
        JOIN profiles p ON l.profile_id = p.id 
        LEFT JOIN access_points ap ON l.access_point_id = ap.id
        LEFT JOIN kem_keys k ON l.kem_key_id = k.id
        WHERE l.profile_id = ? AND l.timestamp = ? AND l.id = ?
      `)
        .bind(profileId, timestamp, logId)
        .first<ResolutionLog | null>();
      return row ? { ...row, kem_ct: normalizeKemCtToBase64(row.kem_ct) } : null;
    }

    const row = await this.db.prepare(`
      SELECT l.*, p.name as profile_name, ap.name as access_point_name, k.kem_ct
      FROM logs l 
      JOIN profiles p ON l.profile_id = p.id 
      LEFT JOIN access_points ap ON l.access_point_id = ap.id
      LEFT JOIN kem_keys k ON l.kem_key_id = k.id
      WHERE l.profile_id = ? AND l.id = ?
      LIMIT 1
    `)
      .bind(profileId, logId)
      .first<ResolutionLog | null>();
    return row ? { ...row, kem_ct: normalizeKemCtToBase64(row.kem_ct) } : null;
  }

  private async deleteAllLogsForProfileChunked(
    profileId: string,
    checkpoint: (mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE') => void,
    chunkSize = 5000
  ): Promise<void> {
    while (true) {
      const { results } = await this.db
        .prepare("SELECT timestamp, id FROM logs WHERE profile_id = ? ORDER BY timestamp ASC, id ASC LIMIT ?")
        .bind(profileId, chunkSize)
        .all<{ timestamp: number; id: number }>();

      if (!results || results.length === 0) {
        break;
      }

      if (results.length < chunkSize) {
        await this.db.prepare("DELETE FROM logs WHERE profile_id = ?").bind(profileId).run();
        checkpoint('TRUNCATE');
        break;
      }

      const boundary = results[results.length - 1];
      await this.db
        .prepare("DELETE FROM logs WHERE profile_id = ? AND timestamp <= ? AND (timestamp < ? OR id <= ?)")
        .bind(profileId, boundary.timestamp, boundary.timestamp, boundary.id)
        .run();
      checkpoint('TRUNCATE');
    }
  }

  /**
   * Deletes all logs belonging to all profiles of an owner.
   * On local SQLite (Serverfull), deletes logs in small chunks with WAL truncation
   * between chunks to prevent massive WAL file growth.
   *
   * @param ownerId - User identifier.
   * @returns Promise resolving to true if delete succeeded.
   */
  async deleteByOwner(ownerId: string): Promise<boolean> {
    const localDb = this.db as unknown as {
      checkpoint?: (mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE') => void;
    };
    if (typeof localDb.checkpoint === 'function') {
      const { results: profiles } = await this.db
        .prepare("SELECT id FROM profiles WHERE owner_id = ?")
        .bind(ownerId)
        .all<{ id: string }>();
      for (const profile of profiles || []) {
        await this.deleteAllLogsForProfileChunked(profile.id, localDb.checkpoint.bind(this.db));
      }
      const rollupRes = await this.db
        .prepare("DELETE FROM hourly_rollups WHERE profile_id IN (SELECT id FROM profiles WHERE owner_id = ?)")
        .bind(ownerId)
        .run();
      localDb.checkpoint('TRUNCATE');
      return rollupRes.success;
    }

    const batchResults = await this.db.batch([
      this.db.prepare("DELETE FROM logs WHERE profile_id IN (SELECT id FROM profiles WHERE owner_id = ?)").bind(ownerId),
      this.db.prepare("DELETE FROM hourly_rollups WHERE profile_id IN (SELECT id FROM profiles WHERE owner_id = ?)").bind(ownerId)
    ]);
    return batchResults.every(r => r.success);
  }

  /**
   * Deletes all logs and rollups belonging to a specific profile.
   * On local SQLite (Serverfull), deletes logs in small chunks with WAL truncation
   * between chunks to prevent massive WAL file growth.
   *
   * @param profileId - Profile identifier.
   * @returns Promise resolving to true if delete succeeded.
   */
  async deleteByProfile(profileId: string): Promise<boolean> {
    const localDb = this.db as unknown as {
      checkpoint?: (mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE') => void;
    };
    if (typeof localDb.checkpoint === 'function') {
      await this.deleteAllLogsForProfileChunked(profileId, localDb.checkpoint.bind(this.db));
      const rollupRes = await this.db
        .prepare("DELETE FROM hourly_rollups WHERE profile_id = ?")
        .bind(profileId)
        .run();
      localDb.checkpoint('TRUNCATE');
      return rollupRes.success;
    }

    const batchResults = await this.db.batch([
      this.db.prepare("DELETE FROM logs WHERE profile_id = ?").bind(profileId),
      this.db.prepare("DELETE FROM hourly_rollups WHERE profile_id = ?").bind(profileId)
    ]);
    return batchResults.every(r => r.success);
  }

  /**
   * Manually cleans up logs older than a given timestamp for a specific profile in bounded batches.
   * On local SQLite (Serverfull), checkpoints & truncates the WAL periodically during large purges
   * so the -wal file does not balloon on disk.
   *
   * @param profileId - Profile identifier.
   * @param olderThanTimestamp - Unix epoch timestamp threshold in seconds.
   * @param maxRows - Maximum number of raw log rows to delete (default 1000).
   * @returns Total number of rows deleted.
   */
  async cleanup(profileId: string, olderThanTimestamp: number, maxRows = 1000): Promise<number> {
    const localDb = this.db as unknown as {
      checkpoint?: (mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE') => void;
    };
    const hasCheckpoint = typeof localDb.checkpoint === 'function';
    let deletedSinceCheckpoint = 0;

    let totalDeleted = 0;
    const batchSize = Math.min(1000, maxRows);
    while (totalDeleted < maxRows) {
      const currentBatch = Math.min(batchSize, maxRows - totalDeleted);
      const stmt = await prepareBoundedLogDeleteStatement(
        this.db,
        profileId,
        olderThanTimestamp,
        currentBatch
      );
      if (!stmt) {
        break;
      }
      const result = await stmt.run();
      const count = result.meta?.changes || 0;
      totalDeleted += count;
      deletedSinceCheckpoint += count;
      if (hasCheckpoint && deletedSinceCheckpoint >= 5000) {
        localDb.checkpoint?.('TRUNCATE');
        deletedSinceCheckpoint = 0;
      }
      if (count < currentBatch) {
        break;
      }
    }

    if (hasCheckpoint && deletedSinceCheckpoint > 0) {
      localDb.checkpoint?.('TRUNCATE');
    }

    // Also purge expired hourly_rollups matching the same retention threshold
    const METRIC_TYPES = ["action", "client", "dest", "domain", "isp"] as const;
    await this.db.batch(
      METRIC_TYPES.map((metric) =>
        this.db
          .prepare("DELETE FROM hourly_rollups WHERE profile_id = ? AND metric_type = ? AND hour_timestamp < ?")
          .bind(profileId, metric, olderThanTimestamp)
      )
    );

    if (hasCheckpoint && totalDeleted > 0) {
      localDb.checkpoint?.('TRUNCATE');
    }

    return totalDeleted;
  }
}
