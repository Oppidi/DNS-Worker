import { D1Database } from "@cloudflare/workers-types";
import { KemKeyRecord } from "../types";
import { normalizeKemCtToBase64 } from "../lib/crypto/e2ee/base64";

/**
 * Model responsible for lifecycle management and orphan cleanup of kem_keys.
 *
 * kem_keys store recipient-encapsulated post-quantum hybrid ciphertext (kem_ct)
 * required by the client to derive the DEK and decrypt query logs.
 *
 * CLEANUP RULE:
 * A kem_key must NEVER be deleted based solely on its expiration time (expires_at),
 * because doing so would make historical logs referencing this key permanently undecryptable.
 * Instead, a kem_key is eligible for automatic cleanup ONLY when no logs in the logs table
 * reference it (zero dependents), with a safety grace period to protect active in-memory
 * keys currently being rotated by running Worker isolates.
 */
let hasEnsuredKemIndexes = false;

/**
 * Ensures covering index exists on kem_keys(created_at) so orphan pre-checks
 * avoid scanning all historical keys.
 *
 * NOTE: idx_logs_kem_key_id is intentionally NOT created here; orphan checks
 * bind (profile_id, timestamp) against the clustered primary key of logs instead,
 * eliminating +1 row write amplification on every encrypted DNS log insert.
 *
 * @param db - D1Database instance.
 * @returns True if index creation was initiated or already performed.
 */
export async function ensureKemIndexes(db: D1Database): Promise<boolean> {
  if (hasEnsuredKemIndexes) return true;
  try {
    const stmt = db.prepare("CREATE INDEX IF NOT EXISTS idx_kem_keys_created_at ON kem_keys(created_at)");
    if (typeof stmt.run === "function") {
      await stmt.run();
    } else if (typeof stmt.bind === "function") {
      await (stmt.bind() as any).run();
    }

    hasEnsuredKemIndexes = true;
    return true;
  } catch (e) {
    console.warn("[KemKeyModel] Failed to ensure indexes:", e);
    return false;
  }
}

export class KemKeyModel {
  constructor(private readonly db: D1Database) {}

  /**
   * Resets the module-level flag for testing index creation.
   */
  static resetIndexFlag(): void {
    hasEnsuredKemIndexes = false;
  }

  /**
   * Retrieves a KEM key record by ID.
   *
   * @param id The kem_key unique identifier.
   * @returns KemKeyRecord or null if not found.
   */
  async getById(id: string): Promise<KemKeyRecord | null> {
    try {
      const row = await this.db
        .prepare("SELECT id, profile_id, kem_ct, created_at, expires_at FROM kem_keys WHERE id = ?")
        .bind(id)
        .first<KemKeyRecord | null>();
      if (!row) return null;
      return {
        ...row,
        kem_ct: normalizeKemCtToBase64(row.kem_ct) ?? "",
      };
    } catch (err) {
      console.error(`[KemKeyModel] Failed to fetch kem_key ${id}:`, err);
      return null;
    }
  }

  /**
   * Checks whether a specific kem_key is referenced by any logs using clustered PK bounds.
   *
   * @param id The kem_key unique identifier.
   * @returns True if at least one log references this key.
   */
  async hasDependents(id: string): Promise<boolean> {
    try {
      const key = await this.getById(id);
      if (!key) {
        return false;
      }
      const row = await this.db
        .prepare(
          "SELECT 1 FROM logs WHERE profile_id = ? AND timestamp >= ? AND timestamp <= ? AND kem_key_id = ? LIMIT 1"
        )
        .bind(key.profile_id, key.created_at - 300, key.expires_at + 3600, id)
        .first<{ 1: number } | null>();
      return row !== null;
    } catch (err) {
      console.error(`[KemKeyModel] Failed to check dependents for kem_key ${id}:`, err);
      return true; // Fail safe: assume it has dependents on error to prevent accidental deletion
    }
  }

  /**
   * Automatically purges orphaned kem_keys that have ZERO dependent rows in logs.
   *
   * Criterion: NOT EXISTS (SELECT 1 FROM logs WHERE logs.kem_key_id = kem_keys.id)
   * Notice: Time (expires_at) is NOT the deletion criterion. Even very old keys
   * are kept as long as logs reference them. A safety window (default 86400s = 24h)
   * protects newly minted keys in active isolate memory and recent retention periods
   * from triggering unnecessary subqueries.
   *
   * @param safetyWindowSec Minimum age in seconds before an unreferenced key can be purged (default 86400 = 24h).
   * @param batchLimit Maximum rows to delete in a single batch (default 100).
   * @returns Total number of orphaned keys deleted.
   */
  async cleanupOrphans(safetyWindowSec = 86400, batchLimit = 100): Promise<number> {
    const cutoffTimestamp = Math.floor(Date.now() / 1000) - safetyWindowSec;
    try {
      await ensureKemIndexes(this.db);

      // Fast index seek to check if any candidate keys older than the safety window exist.
      // If none exist, skip the correlated subquery entirely to save database read quota.
      const candidate = await this.db
        .prepare("SELECT id FROM kem_keys WHERE created_at <= ? LIMIT 1")
        .bind(cutoffTimestamp)
        .first<{ id: string } | null>();

      if (!candidate) {
        return 0;
      }

      // Bounded candidate batch (oldest batchLimit keys via idx_kem_keys_created_at) +
      // clustered-PK seek on logs(profile_id, timestamp, id) bounds both read quota and latency.
      const result = await this.db
        .prepare(`
          DELETE FROM kem_keys
          WHERE id IN (
            SELECT k.id FROM (
              SELECT id, profile_id, created_at, expires_at
              FROM kem_keys
              WHERE created_at <= ?
              ORDER BY created_at ASC
              LIMIT ?
            ) k
            WHERE NOT EXISTS (
              SELECT 1 FROM logs l
              WHERE l.profile_id = k.profile_id
                AND l.timestamp >= k.created_at - 300
                AND l.timestamp <= k.expires_at + 3600
                AND l.kem_key_id = k.id
            )
          )
        `)
        .bind(cutoffTimestamp, batchLimit)
        .run();

      const deletedCount = result.meta?.changes ?? result.meta?.rows_written ?? 0;
      return deletedCount;
    } catch (err) {
      console.error("[KemKeyModel] Failed to cleanup orphaned kem_keys:", err);
      return 0;
    }
  }

  /**
   * Automatically purges orphaned kem_keys specifically belonging to a single profile.
   * Useful when a profile's logs have been explicitly cleared or disabled.
   *
   * @param profileId Profile identifier.
   * @param safetyWindowSec Minimum age in seconds before an unreferenced key can be purged (default 86400 = 24h).
   * @returns Total number of orphaned keys deleted for this profile.
   */
  async cleanupProfileOrphans(profileId: string, safetyWindowSec = 86400): Promise<number> {
    const cutoffTimestamp = Math.floor(Date.now() / 1000) - safetyWindowSec;
    try {
      await ensureKemIndexes(this.db);

      // Fast check if any candidate keys exist for this profile
      const candidate = await this.db
        .prepare("SELECT id FROM kem_keys WHERE profile_id = ? AND created_at <= ? LIMIT 1")
        .bind(profileId, cutoffTimestamp)
        .first<{ id: string } | null>();

      if (!candidate) {
        return 0;
      }

      const result = await this.db
        .prepare(`
          DELETE FROM kem_keys
          WHERE profile_id = ?
            AND created_at <= ?
            AND NOT EXISTS (
              SELECT 1 FROM logs l
              WHERE l.profile_id = kem_keys.profile_id
                AND l.timestamp >= kem_keys.created_at - 300
                AND l.timestamp <= kem_keys.expires_at + 3600
                AND l.kem_key_id = kem_keys.id
            )
        `)
        .bind(profileId, cutoffTimestamp)
        .run();

      const deletedCount = result.meta?.changes ?? result.meta?.rows_written ?? 0;
      return deletedCount;
    } catch (err) {
      console.error(`[KemKeyModel] Failed to cleanup profile orphan kem_keys for ${profileId}:`, err);
      return 0;
    }
  }
}
