/**
 * @file runtimeSettings.ts
 * @description Single source of truth for runtime system settings migrated from environment variables
 * to `/system` (`system_settings` table). Implements DB-first resolution with environment variables
 * and built-in constants preserved strictly as fallbacks (`[as default]`).
 *
 * NOTE: `FAIL_OPEN_UPSTREAM` is intentionally excluded because it must remain available when the
 * database itself is unreachable.
 */

import type { Env } from "../types";
import {
  DEFAULT_ACCESS_TOKEN_EXPIRATION_MINUTES,
  DEFAULT_LOG_RETENTION_LIMITS,
  DEFAULT_PRESET_EXTERNAL_FILTERS,
  DEFAULT_PRESET_UPSTREAMS,
  DEFAULT_SUBSTITUTE_DOMAIN,
} from "../constants/presets";
import { DEFAULT_MIN_HTTP_VERSION_STRING } from "./httpVersion";
import { DEFAULT_PRESET_ECH_FRONTING_DOMAINS } from "../utils/ech/constants";
import { SystemSettingsModel } from "../models/systemSettings";

export type SystemSettingValueType = "int" | "float" | "boolean" | "string" | "json";

export type SystemSettingSection =
  | "quotas"
  | "sync"
  | "dns"
  | "session"
  | "snapshots"
  | "presets";

export interface SystemSettingSpec {
  /** Lowercase key persisted in `system_settings`. */
  key: string;
  /** Corresponding fallback environment variable name (marked `[as default]`). */
  envKey: keyof Env & string;
  /** Logical section for `/system` settings layout. */
  section: SystemSettingSection;
  /** Primitive validation type. */
  type: SystemSettingValueType;
  /** Built-in fallback serialized as string. */
  defaultValue: string;
  /** Optional minimum numeric value. */
  min?: number;
  /** Optional maximum numeric value. */
  max?: number;
  /** Optional enum allowlist for string settings. */
  allowedValues?: readonly string[];
  /** Maximum byte/character length allowed in `system_settings`. */
  maxLength?: number;
}

/**
 * Authoritative registry of environment-backed settings editable via `/system`.
 * `FAIL_OPEN_UPSTREAM` is excluded by design (database-independent emergency fallback).
 */
export const SYSTEM_SETTING_SPECS: readonly SystemSettingSpec[] = [
  // ── Quotas, Log Retention & Inactivity ────────────────────────────────────
  {
    key: "max_profiles_per_user",
    envKey: "MAX_PROFILES_PER_USER",
    section: "quotas",
    type: "int",
    defaultValue: "10",
    min: 1,
    max: 1000,
  },
  {
    key: "max_access_points_per_profile",
    envKey: "MAX_ACCESS_POINTS_PER_PROFILE",
    section: "quotas",
    type: "int",
    defaultValue: "100",
    min: 1,
    max: 10000,
  },
  {
    key: "max_log_retention_days",
    envKey: "MAX_LOG_RETENTION_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.globalMaxDays),
    min: 0,
    max: 3650,
  },
  {
    key: "default_log_retention_days",
    envKey: "DEFAULT_LOG_RETENTION_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.adminDefaultDays),
    min: 0,
    max: 3650,
  },
  {
    key: "normal_user_max_log_retention_days",
    envKey: "NORMAL_USER_MAX_LOG_RETENTION_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.normalMaxDays),
    min: 0,
    max: 3650,
  },
  {
    key: "normal_user_default_log_retention_days",
    envKey: "NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.normalDefaultDays),
    min: 0,
    max: 3650,
  },
  {
    key: "max_logs_per_profile",
    envKey: "MAX_LOGS_PER_PROFILE",
    section: "quotas",
    type: "int",
    defaultValue: "5000000",
    min: 0,
    max: 100000000,
  },
  {
    key: "inactivity_threshold_days",
    envKey: "INACTIVITY_THRESHOLD_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: "180",
    min: 0,
    max: 3650,
  },
  {
    key: "inactive_log_purge_days",
    envKey: "INACTIVE_LOG_PURGE_DAYS",
    section: "quotas",
    type: "int",
    defaultValue: "30",
    min: 0,
    max: 3650,
  },

  // ── Sync, Filtering & Cleanup ─────────────────────────────────────────────
  {
    key: "sync_profile_interval_sec",
    envKey: "SYNC_PROFILE_INTERVAL_SEC",
    section: "sync",
    type: "int",
    defaultValue: "86400",
    min: 60,
    max: 604800,
  },
  {
    key: "sync_timeout_ms",
    envKey: "SYNC_TIMEOUT_MS",
    section: "sync",
    type: "int",
    defaultValue: "120000",
    min: 1000,
    max: 600000,
  },
  {
    key: "bloom_false_positive_rate",
    envKey: "BLOOM_FALSE_POSITIVE_RATE",
    section: "sync",
    type: "float",
    defaultValue: "0.0001",
    min: 0.000001,
    max: 0.1,
  },
  {
    key: "max_sync_domains",
    envKey: "MAX_SYNC_DOMAINS",
    section: "sync",
    type: "int",
    defaultValue: "5000000",
    min: 1000,
    max: 20000000,
  },
  {
    key: "max_list_domains",
    envKey: "MAX_LIST_DOMAINS",
    section: "sync",
    type: "int",
    defaultValue: "5000000",
    min: 1000,
    max: 20000000,
  },
  {
    key: "max_list_bytes",
    envKey: "MAX_LIST_BYTES",
    section: "sync",
    type: "int",
    defaultValue: String(64 * 1024 * 1024),
    min: 65536,
    max: 512 * 1024 * 1024,
  },
  {
    key: "log_cleanup_batch_limit",
    envKey: "LOG_CLEANUP_BATCH_LIMIT",
    section: "sync",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.cleanupBatchLimit),
    min: 100,
    max: 500000,
  },
  {
    key: "log_cleanup_daily_budget",
    envKey: "LOG_CLEANUP_DAILY_BUDGET",
    section: "sync",
    type: "int",
    defaultValue: String(DEFAULT_LOG_RETENTION_LIMITS.cleanupDailyBudget),
    min: 0,
    max: 100000000,
  },

  // ── DNS & Protocol ────────────────────────────────────────────────────────
  {
    key: "dnssec_validation",
    envKey: "DNSSEC_VALIDATION",
    section: "dns",
    type: "boolean",
    defaultValue: "true",
  },
  {
    key: "substitute_domain",
    envKey: "SUBSTITUTE_DOMAIN",
    section: "dns",
    type: "string",
    defaultValue: DEFAULT_SUBSTITUTE_DOMAIN,
    maxLength: 253,
  },
  {
    key: "min_http_version",
    envKey: "MIN_HTTP_VERSION",
    section: "dns",
    type: "string",
    defaultValue: DEFAULT_MIN_HTTP_VERSION_STRING,
    allowedValues: ["1.0", "1.1", "2", "3"],
  },

  // ── Session & Security ────────────────────────────────────────────────────
  {
    key: "default_session_expiration_minutes",
    envKey: "DEFAULT_SESSION_EXPIRATION_MINUTES",
    section: "session",
    type: "int",
    defaultValue: "1440",
    min: 5,
    max: 525600,
  },
  {
    key: "optional_session_expiration_days",
    envKey: "OPTIONAL_SESSION_EXPIRATION_DAYS",
    section: "session",
    type: "int",
    defaultValue: "7",
    min: 1,
    max: 365,
  },
  {
    key: "access_token_expiration_minutes",
    envKey: "ACCESS_TOKEN_EXPIRATION_MINUTES",
    section: "session",
    type: "int",
    defaultValue: String(DEFAULT_ACCESS_TOKEN_EXPIRATION_MINUTES),
    min: 1,
    max: 1440,
  },
  {
    key: "session_geo_distance_km",
    envKey: "SESSION_GEO_DISTANCE_KM",
    section: "session",
    type: "int",
    defaultValue: "50",
    min: 1,
    max: 25000,
  },
  {
    key: "preauth_ttl_seconds",
    envKey: "PREAUTH_TTL_SECONDS",
    section: "session",
    type: "int",
    defaultValue: "300",
    min: 30,
    max: 3600,
  },
  {
    key: "e2ee_dek_ttl_sec",
    envKey: "E2EE_DEK_TTL_SEC",
    section: "session",
    type: "int",
    defaultValue: "14400",
    min: 60,
    max: 86400,
  },

  // ── Database Snapshots (Serverfull) ───────────────────────────────────────
  {
    key: "serverfull_snapshot_retention_days",
    envKey: "SERVERFULL_SNAPSHOT_RETENTION_DAYS",
    section: "snapshots",
    type: "int",
    defaultValue: "7",
    min: 0,
    max: 3650,
  },
  {
    key: "serverfull_snapshot_max_count",
    envKey: "SERVERFULL_SNAPSHOT_MAX_COUNT",
    section: "snapshots",
    type: "int",
    defaultValue: "3",
    min: 1,
    max: 100,
  },

  // ── Presets (Examples & Editable Defaults) ────────────────────────────────
  {
    key: "preset_upstreams",
    envKey: "PRESET_UPSTREAMS",
    section: "presets",
    type: "json",
    defaultValue: JSON.stringify(DEFAULT_PRESET_UPSTREAMS, null, 2),
    maxLength: 16384,
  },
  {
    key: "preset_external_filters",
    envKey: "PRESET_EXTERNAL_FILTERS",
    section: "presets",
    type: "json",
    defaultValue: JSON.stringify(DEFAULT_PRESET_EXTERNAL_FILTERS, null, 2),
    maxLength: 16384,
  },
  {
    key: "preset_ech_fronting_domains",
    envKey: "PRESET_ECH_FRONTING_DOMAINS",
    section: "presets",
    type: "json",
    defaultValue: JSON.stringify(DEFAULT_PRESET_ECH_FRONTING_DOMAINS, null, 2),
    maxLength: 16384,
  },
];

const SPEC_BY_KEY = new Map<string, SystemSettingSpec>(
  SYSTEM_SETTING_SPECS.map((spec) => [spec.key, spec])
);

/** Legacy admin keys managed directly by `/system` cards. */
const LEGACY_ADMIN_SETTING_KEYS: readonly string[] = [
  "turnstile_site_key",
  "turnstile_secret_key",
  "turnstile_enabled_signup",
  "turnstile_enabled_login",
  "registration_enabled",
  "invite_code_enabled",
  "max_users",
  "system_lists_only",
];

/** Complete allowlist of admin-editable `system_settings` keys. */
export const ALLOWED_ADMIN_SETTINGS_KEYS = new Set<string>([
  ...LEGACY_ADMIN_SETTING_KEYS,
  ...SYSTEM_SETTING_SPECS.map((spec) => spec.key),
]);

/** Tracks original un-overlaid `Env` objects without adding enumerable properties. */
const BASE_ENV_MAP = new WeakMap<Env, Env>();

/**
 * Returns the original un-overlaid environment object before DB settings were applied.
 */
export function getBaseEnv(env: Env): Env {
  return BASE_ENV_MAP.get(env) ?? env;
}

/**
 * Validates and normalizes an incoming admin setting value.
 * Returns `{ action: 'delete' }` when an optional migrated setting is cleared to empty string
 * so it falls back to the environment variable (`[as default]`).
 */
export function validateAndNormalizeAdminSetting(
  key: string,
  rawValue: unknown
): { ok: true; action: "set"; value: string } | { ok: true; action: "delete" } | { ok: false; error: string } {
  if (!ALLOWED_ADMIN_SETTINGS_KEYS.has(key)) {
    return { ok: false, error: `Unsupported setting key: ${key}` };
  }

  const spec = SPEC_BY_KEY.get(key);
  if (!spec) {
    // Legacy keys retain existing permissive string/number semantics
    if (typeof rawValue === "string") {
      if (key === "max_users") {
        const parsed = parseInt(rawValue, 10);
        return { ok: true, action: "set", value: isNaN(parsed) || parsed < 0 ? "0" : String(parsed) };
      }
      return { ok: true, action: "set", value: rawValue.slice(0, 1024) };
    }
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      if (key === "max_users") {
        return { ok: true, action: "set", value: rawValue < 0 ? "0" : String(Math.floor(rawValue)) };
      }
      return { ok: true, action: "set", value: String(rawValue) };
    }
    if (typeof rawValue === "boolean") {
      return { ok: true, action: "set", value: rawValue ? "true" : "false" };
    }
    return { ok: false, error: `Invalid value type for ${key}` };
  }

  const stringVal = typeof rawValue === "string"
    ? rawValue.trim()
    : typeof rawValue === "number" || typeof rawValue === "boolean"
      ? String(rawValue)
      : "";

  if (stringVal === "") {
    return { ok: true, action: "delete" };
  }

  const maxLen = spec.maxLength ?? 1024;
  if (stringVal.length > maxLen) {
    return { ok: false, error: `${key} exceeds maximum length of ${maxLen} characters` };
  }

  if (spec.type === "int") {
    const parsed = Number(stringVal);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      return { ok: false, error: `${key} must be an integer` };
    }
    if (spec.min !== undefined && parsed < spec.min) {
      return { ok: false, error: `${key} must be >= ${spec.min}` };
    }
    if (spec.max !== undefined && parsed > spec.max) {
      return { ok: false, error: `${key} must be <= ${spec.max}` };
    }
    return { ok: true, action: "set", value: String(parsed) };
  }

  if (spec.type === "float") {
    const parsed = Number(stringVal);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: `${key} must be a valid number` };
    }
    if (spec.min !== undefined && parsed < spec.min) {
      return { ok: false, error: `${key} must be >= ${spec.min}` };
    }
    if (spec.max !== undefined && parsed > spec.max) {
      return { ok: false, error: `${key} must be <= ${spec.max}` };
    }
    return { ok: true, action: "set", value: String(parsed) };
  }

  if (spec.type === "boolean") {
    const lower = stringVal.toLowerCase();
    if (lower === "true" || lower === "1") {
      return { ok: true, action: "set", value: "true" };
    }
    if (lower === "false" || lower === "0") {
      return { ok: true, action: "set", value: "false" };
    }
    return { ok: false, error: `${key} must be true or false` };
  }

  if (spec.type === "json") {
    try {
      const parsed: unknown = JSON.parse(stringVal);
      if (!Array.isArray(parsed)) {
        return { ok: false, error: `${key} must be a JSON array` };
      }
      if (key === "preset_ech_fronting_domains") {
        const valid = parsed.every((item) => typeof item === "string" && item.trim().length > 0 && item.trim().length <= 253);
        if (!valid) {
          return { ok: false, error: `${key} must be an array of non-empty domain strings` };
        }
        return { ok: true, action: "set", value: JSON.stringify(parsed.map((d) => (d as string).trim())) };
      }
      const validEntries = parsed.every(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).label === "string" &&
          (item as Record<string, unknown>).label !== "" &&
          typeof (item as Record<string, unknown>).url === "string" &&
          (item as Record<string, unknown>).url !== ""
      );
      if (!validEntries) {
        return { ok: false, error: `${key} items must contain non-empty label and url fields` };
      }
      const normalized = parsed.map((item) => {
        const rec = item as Record<string, unknown>;
        return { label: String(rec.label).trim(), url: String(rec.url).trim() };
      });
      return { ok: true, action: "set", value: JSON.stringify(normalized) };
    } catch {
      return { ok: false, error: `${key} must be valid JSON` };
    }
  }

  // String type
  if (spec.allowedValues && !spec.allowedValues.includes(stringVal)) {
    return { ok: false, error: `${key} must be one of: ${spec.allowedValues.join(", ")}` };
  }
  return { ok: true, action: "set", value: stringVal };
}

/**
 * Computes the effective default value for each migrated setting key from the raw base environment
 * and built-in constants (used by `/system` UI placeholders and Reset buttons).
 */
export function buildSystemSettingDefaults(env: Env): Record<string, string> {
  const baseEnv = getBaseEnv(env);
  const defaults: Record<string, string> = {};
  for (const spec of SYSTEM_SETTING_SPECS) {
    const raw = baseEnv[spec.envKey];
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      defaults[spec.key] = String(raw).trim();
    } else {
      defaults[spec.key] = spec.defaultValue;
    }
  }
  return defaults;
}

/**
 * Returns a shallow-cloned `Env` object with persisted `system_settings` values applied over the
 * matching environment variable fallbacks. Never overrides `FAIL_OPEN_UPSTREAM` or secrets.
 */
export function applySystemSettingsOverlay(baseEnv: Env, stored: Record<string, string>): Env {
  const effective: Env = { ...baseEnv };
  let appliedAny = false;
  for (const spec of SYSTEM_SETTING_SPECS) {
    const dbValue = stored[spec.key];
    if (dbValue !== undefined && dbValue !== null && String(dbValue).trim() !== "") {
      effective[spec.envKey] = dbValue;
      appliedAny = true;
    }
  }
  if (!appliedAny) {
    return baseEnv;
  }
  BASE_ENV_MAP.set(effective, baseEnv);
  return effective;
}

/**
 * Reads cached `system_settings` from `env.DB` and returns an effective `Env` overlay.
 * Fails open to the unmodified `env` if the database is unavailable or uninitialized.
 */
export async function resolveEffectiveEnv(env: Env): Promise<Env> {
  if (!env?.DB) {
    return env;
  }
  try {
    const baseEnv = getBaseEnv(env);
    const stored = await new SystemSettingsModel(baseEnv.DB).getAll();
    return applySystemSettingsOverlay(baseEnv, stored);
  } catch {
    return env;
  }
}
