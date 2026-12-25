import { D1Database } from "@cloudflare/workers-types";

interface SettingCacheEntry {
  value: string | null;
  expiresAt: number;
}

/** Global in-memory cache for system settings per Worker isolate (5-minute TTL) */
const MEMORY_CACHE = new Map<string, SettingCacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000;

const SECURITY_CRITICAL_SETTING_KEYS = new Set([
  "invite_code_enabled",
  "registration_enabled",
  "turnstile_enabled_signup",
  "turnstile_enabled_login",
  "max_users",
  "system_lists_only",
]);

type SystemSettingsInvalidatePublisher = (keys: string[]) => void;
let systemSettingsInvalidatePublisher: SystemSettingsInvalidatePublisher | null = null;

/** Registers cluster IPC publisher for system settings invalidations. */
export function registerSystemSettingsInvalidatePublisher(publisher: SystemSettingsInvalidatePublisher): void {
  systemSettingsInvalidatePublisher = publisher;
}

/** Evicts specific keys from the local process MEMORY_CACHE. */
export function invalidateSystemSettingsCache(keys: string[]): void {
  for (const k of keys) {
    MEMORY_CACHE.delete(k);
  }
}

export class SystemSettingsModel {
  constructor(private db: D1Database) {}

  /**
   * Clears the in-memory cache for a specific key, or all keys if none provided.
   *
   * @param key - Optional setting key to clear. If omitted, clears entire cache.
   */
  static clearMemoryCache(key?: string): void {
    if (key) {
      MEMORY_CACHE.delete(key);
    } else {
      MEMORY_CACHE.clear();
    }
  }

  /**
   * Defensively creates system_settings table if it does not already exist.
   */
  private async ensureTable(): Promise<void> {
    try {
      await this.db.prepare(
        "CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)"
      ).run();
    } catch (e) {
      console.warn("[SystemSettingsModel] Failed to ensure system_settings table:", e);
    }
  }

  /**
   * Retrieves all system settings from D1 and populates the in-memory cache.
   *
   * @returns Record containing all setting key-value pairs.
   */
  async getAll(): Promise<Record<string, string>> {
    try {
      const { results } = await this.db.prepare("SELECT key, value FROM system_settings").all<{ key: string; value: string }>();
      const settings: Record<string, string> = {};
      const expiresAt = Date.now() + CACHE_TTL_MS;
      for (const row of results) {
        settings[row.key] = row.value;
        MEMORY_CACHE.set(row.key, { value: row.value, expiresAt });
      }
      return settings;
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      if (errorMsg.includes("no such table")) {
        await this.ensureTable();
        return {};
      }
      console.warn("[SystemSettingsModel] Failed to read all settings from DB (serving memory cache):", errorMsg);
      const fallbackSettings: Record<string, string> = {};
      for (const [k, v] of MEMORY_CACHE.entries()) {
        if (v.value !== null) fallbackSettings[k] = v.value;
      }
      return fallbackSettings;
    }
  }

  /**
   * Retrieves a single system setting by key, bypassing stale memory cache for security-gating keys.
   *
   * @param key - The setting key to look up.
   * @returns Setting value string, or null if not found.
   */
  async get(key: string): Promise<string | null> {
    if (!SECURITY_CRITICAL_SETTING_KEYS.has(key)) {
      const cached = MEMORY_CACHE.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
      }
    }

    try {
      const res = await this.db.prepare("SELECT value FROM system_settings WHERE key = ?").bind(key).first<{ value: string }>();
      const val = res ? res.value : null;
      MEMORY_CACHE.set(key, { value: val, expiresAt: Date.now() + CACHE_TTL_MS });
      return val;
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      if (errorMsg.includes("no such table")) {
        await this.ensureTable();
        return null;
      }
      console.warn(`[SystemSettingsModel] Failed to read key "${key}" from DB:`, errorMsg);
      // Do NOT cache null on transient DB errors; fail closed for security-sensitive settings.
      return null;
    }
  }

  /**
   * Updates or inserts a single system setting in D1 and refreshes the in-memory cache.
   *
   * @param key - Setting key.
   * @param value - Setting value string.
   * @returns Boolean indicating whether the operation succeeded.
   */
  async set(key: string, value: string): Promise<boolean> {
    const now = Math.floor(Date.now() / 1000);
    try {
      const result = await this.db.prepare(
        "INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
      ).bind(key, value, now).run();

      if (result.success) {
        MEMORY_CACHE.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      return result.success;
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      if (errorMsg.includes("no such table")) {
        await this.ensureTable();
        const retryResult = await this.db.prepare(
          "INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
        ).bind(key, value, now).run();
        if (retryResult.success) {
          MEMORY_CACHE.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return retryResult.success;
      }
      throw e;
    }
  }

  /**
   * Batch updates or inserts multiple system settings and refreshes the in-memory cache.
   *
   * @param settings - Key-value map of settings to persist.
   * @returns Boolean indicating whether the operation succeeded.
   */
  async setMany(settings: Record<string, string>): Promise<boolean> {
    const now = Math.floor(Date.now() / 1000);
    const stmts = Object.entries(settings).map(([key, value]) =>
      this.db.prepare("INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").bind(key, String(value), now)
    );
    try {
      if (stmts.length > 0) {
        await this.db.batch(stmts);
      }
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      if (errorMsg.includes("no such table")) {
        await this.ensureTable();
        if (stmts.length > 0) {
          await this.db.batch(stmts);
        }
      } else {
        throw e;
      }
    }
    const expiresAt = Date.now() + CACHE_TTL_MS;
    for (const [key, value] of Object.entries(settings)) {
      MEMORY_CACHE.set(key, { value: String(value), expiresAt });
    }
    if (systemSettingsInvalidatePublisher) {
      systemSettingsInvalidatePublisher(Object.keys(settings));
    }
    return true;
  }

  /**
   * Deletes one or more system setting overrides so callers revert to environment defaults.
   *
   * @param keys - Setting keys to delete.
   * @returns Boolean indicating whether the operation succeeded.
   */
  async deleteMany(keys: string[]): Promise<boolean> {
    if (keys.length === 0) return true;
    const stmts = keys.map((key) =>
      this.db.prepare("DELETE FROM system_settings WHERE key = ?").bind(key)
    );
    try {
      await this.db.batch(stmts);
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      if (errorMsg.includes("no such table")) {
        await this.ensureTable();
        return true;
      }
      throw e;
    }
    for (const key of keys) {
      MEMORY_CACHE.delete(key);
    }
    if (systemSettingsInvalidatePublisher) {
      systemSettingsInvalidatePublisher(keys);
    }
    return true;
  }
}
