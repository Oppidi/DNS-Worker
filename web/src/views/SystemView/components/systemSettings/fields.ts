/**
 * @file fields.ts
 * @description Structured schema describing each `/system` settings section and field
 * backed by `system_settings` with environment-variable defaults (`[as default]`).
 */

import type { PresetEditorMode } from "./PresetListEditor";

export type SettingFieldKind = "number" | "boolean" | "text" | "select" | "json";

export interface SettingFieldDef {
  key: string;
  envName: string;
  labelKey: string;
  labelFallback: string;
  helperKey?: string;
  helperFallback?: string;
  /** Compact inline unit tag displayed inside numeric input rightElement. */
  unit?: string;
  kind: SettingFieldKind;
  presetMode?: PresetEditorMode;
  min?: number;
  max?: number;
  step?: number;
  options?: Array<{ label: string; value: string }>;
}

export interface SettingSectionDef {
  id: string;
  titleKey: string;
  titleFallback: string;
  descriptionKey: string;
  descriptionFallback: string;
  accentClass: string;
  gridColsClass: string;
  serverfullOnly?: boolean;
  fields: SettingFieldDef[];
}

export const SYSTEM_SETTING_SECTIONS: readonly SettingSectionDef[] = [
  {
    id: "quotas",
    titleKey: "system.settings.sections.quotas",
    titleFallback: "Quotas, Log Retention & Inactivity",
    descriptionKey: "system.settings.sections.quotasDesc",
    descriptionFallback: "Leave blank to inherit the environment default.",
    accentClass: "text-indigo-500",
    gridColsClass: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
    fields: [
      {
        key: "max_profiles_per_user",
        envName: "MAX_PROFILES_PER_USER",
        labelKey: "system.settings.fields.maxProfilesPerUser",
        labelFallback: "Max Profiles per User",
        kind: "number",
        min: 1,
        max: 1000,
      },
      {
        key: "max_access_points_per_profile",
        envName: "MAX_ACCESS_POINTS_PER_PROFILE",
        labelKey: "system.settings.fields.maxApsPerProfile",
        labelFallback: "Max Access Points per Profile",
        kind: "number",
        min: 1,
        max: 10000,
      },
      {
        key: "max_logs_per_profile",
        envName: "MAX_LOGS_PER_PROFILE",
        labelKey: "system.settings.fields.maxLogsPerProfile",
        labelFallback: "Max Log Rows per Profile",
        helperKey: "system.settings.fields.zeroUnlimited",
        helperFallback: "0 means unlimited.",
        unit: "rows",
        kind: "number",
        min: 0,
        max: 100000000,
      },
      {
        key: "max_log_retention_days",
        envName: "MAX_LOG_RETENTION_DAYS",
        labelKey: "system.settings.fields.maxLogRetentionDays",
        labelFallback: "Admin Max Retention",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "default_log_retention_days",
        envName: "DEFAULT_LOG_RETENTION_DAYS",
        labelKey: "system.settings.fields.defaultLogRetentionDays",
        labelFallback: "Admin Default Retention",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "inactivity_threshold_days",
        envName: "INACTIVITY_THRESHOLD_DAYS",
        labelKey: "system.settings.fields.inactivityThresholdDays",
        labelFallback: "Account Inactivity Cleanup",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "normal_user_max_log_retention_days",
        envName: "NORMAL_USER_MAX_LOG_RETENTION_DAYS",
        labelKey: "system.settings.fields.normalUserMaxRetention",
        labelFallback: "User Max Retention",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "normal_user_default_log_retention_days",
        envName: "NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS",
        labelKey: "system.settings.fields.normalUserDefaultRetention",
        labelFallback: "User Default Retention",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "inactive_log_purge_days",
        envName: "INACTIVE_LOG_PURGE_DAYS",
        labelKey: "system.settings.fields.inactiveLogPurgeDays",
        labelFallback: "Inactive Log Purge",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
    ],
  },
  {
    id: "sync",
    titleKey: "system.settings.sections.sync",
    titleFallback: "Blocklist Sync, Filtering & Cleanup",
    descriptionKey: "system.settings.sections.syncDesc",
    descriptionFallback: "Controls sync cadence, list limits, Bloom accuracy, and log cleanup quotas.",
    accentClass: "text-cyan-500",
    gridColsClass: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    fields: [
      {
        key: "sync_profile_interval_sec",
        envName: "SYNC_PROFILE_INTERVAL_SEC",
        labelKey: "system.settings.fields.syncIntervalSec",
        labelFallback: "Auto Sync Interval",
        unit: "s",
        kind: "number",
        min: 60,
        max: 604800,
      },
      {
        key: "sync_timeout_ms",
        envName: "SYNC_TIMEOUT_MS",
        labelKey: "system.settings.fields.syncTimeoutMs",
        labelFallback: "List Fetch Timeout",
        unit: "ms",
        kind: "number",
        min: 1000,
        max: 600000,
      },
      {
        key: "bloom_false_positive_rate",
        envName: "BLOOM_FALSE_POSITIVE_RATE",
        labelKey: "system.settings.fields.bloomFpr",
        labelFallback: "Bloom False Positive Rate",
        helperKey: "system.settings.fields.bloomFprHelper",
        helperFallback: "Changing this triggers a full rebuild of cached filter lists.",
        kind: "number",
        min: 0.000001,
        max: 0.1,
        step: 0.0001,
      },
      {
        key: "max_sync_domains",
        envName: "MAX_SYNC_DOMAINS",
        labelKey: "system.settings.fields.maxSyncDomains",
        labelFallback: "Max Sync Domains",
        kind: "number",
        min: 1000,
        max: 20000000,
      },
      {
        key: "max_list_domains",
        envName: "MAX_LIST_DOMAINS",
        labelKey: "system.settings.fields.maxListDomains",
        labelFallback: "Max Domains per List",
        kind: "number",
        min: 1000,
        max: 20000000,
      },
      {
        key: "max_list_bytes",
        envName: "MAX_LIST_BYTES",
        labelKey: "system.settings.fields.maxListBytes",
        labelFallback: "Max List Size",
        unit: "B",
        kind: "number",
        min: 65536,
        max: 536870912,
      },
      {
        key: "log_cleanup_batch_limit",
        envName: "LOG_CLEANUP_BATCH_LIMIT",
        labelKey: "system.settings.fields.logCleanupBatchLimit",
        labelFallback: "Cleanup Batch Limit",
        unit: "rows",
        kind: "number",
        min: 100,
        max: 500000,
      },
      {
        key: "log_cleanup_daily_budget",
        envName: "LOG_CLEANUP_DAILY_BUDGET",
        labelKey: "system.settings.fields.logCleanupDailyBudget",
        labelFallback: "Cleanup Daily Budget",
        helperKey: "system.settings.fields.zeroUnlimited",
        helperFallback: "0 means unlimited.",
        unit: "rows",
        kind: "number",
        min: 0,
        max: 100000000,
      },
    ],
  },
  {
    id: "dns",
    titleKey: "system.settings.sections.dns",
    titleFallback: "DNS & Protocol",
    descriptionKey: "system.settings.sections.dnsDesc",
    descriptionFallback: "Protocol baseline and DNSSEC validation policy.",
    accentClass: "text-emerald-500",
    gridColsClass: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
    fields: [
      {
        key: "dnssec_validation",
        envName: "DNSSEC_VALIDATION",
        labelKey: "system.settings.fields.dnssecValidation",
        labelFallback: "DNSSEC Validation",
        kind: "boolean",
      },
      {
        key: "min_http_version",
        envName: "MIN_HTTP_VERSION",
        labelKey: "system.settings.fields.minHttpVersion",
        labelFallback: "Min Inbound DoH HTTP",
        helperKey: "system.settings.fields.minHttpVersionHelper",
        helperFallback: "Setting 3 may block clients that only support HTTP/1.1 or HTTP/2.",
        kind: "select",
        options: [
          { label: "HTTP/1.0", value: "1.0" },
          { label: "HTTP/1.1", value: "1.1" },
          { label: "HTTP/2", value: "2" },
          { label: "HTTP/3", value: "3" },
        ],
      },
      {
        key: "substitute_domain",
        envName: "SUBSTITUTE_DOMAIN",
        labelKey: "system.settings.fields.substituteDomain",
        labelFallback: "Substitute Domain",
        kind: "text",
      },
    ],
  },
  {
    id: "session",
    titleKey: "system.settings.sections.session",
    titleFallback: "Session & Security",
    descriptionKey: "system.settings.sections.sessionDesc",
    descriptionFallback: "Controls session lifetimes, geo-anomaly threshold, pre-auth window, and E2EE DEK rotation.",
    accentClass: "text-amber-500",
    gridColsClass: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
    fields: [
      {
        key: "default_session_expiration_minutes",
        envName: "DEFAULT_SESSION_EXPIRATION_MINUTES",
        labelKey: "system.settings.fields.defaultSessionMinutes",
        labelFallback: "Default Session",
        unit: "min",
        kind: "number",
        min: 5,
        max: 525600,
      },
      {
        key: "optional_session_expiration_days",
        envName: "OPTIONAL_SESSION_EXPIRATION_DAYS",
        labelKey: "system.settings.fields.optionalSessionDays",
        labelFallback: "Remember-Me Session",
        unit: "d",
        kind: "number",
        min: 1,
        max: 365,
      },
      {
        key: "access_token_expiration_minutes",
        envName: "ACCESS_TOKEN_EXPIRATION_MINUTES",
        labelKey: "system.settings.fields.accessTokenMinutes",
        labelFallback: "Access Token TTL",
        unit: "min",
        kind: "number",
        min: 1,
        max: 1440,
      },
      {
        key: "session_geo_distance_km",
        envName: "SESSION_GEO_DISTANCE_KM",
        labelKey: "system.settings.fields.sessionGeoDistanceKm",
        labelFallback: "Geo Distance Threshold",
        unit: "km",
        kind: "number",
        min: 1,
        max: 25000,
      },
      {
        key: "preauth_ttl_seconds",
        envName: "PREAUTH_TTL_SECONDS",
        labelKey: "system.settings.fields.preauthTtlSeconds",
        labelFallback: "MFA Pre-Auth TTL",
        unit: "s",
        kind: "number",
        min: 30,
        max: 3600,
      },
      {
        key: "e2ee_dek_ttl_sec",
        envName: "E2EE_DEK_TTL_SEC",
        labelKey: "system.settings.fields.e2eeDekTtlSec",
        labelFallback: "E2EE DEK Rotation",
        unit: "s",
        kind: "number",
        min: 60,
        max: 86400,
      },
    ],
  },
  {
    id: "snapshots",
    titleKey: "system.settings.sections.snapshots",
    titleFallback: "Database Snapshots (Serverfull)",
    descriptionKey: "system.settings.sections.snapshotsDesc",
    descriptionFallback: "Retention policy for local .sqlite.zst snapshots.",
    accentClass: "text-purple-500",
    gridColsClass: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    serverfullOnly: true,
    fields: [
      {
        key: "serverfull_snapshot_retention_days",
        envName: "SERVERFULL_SNAPSHOT_RETENTION_DAYS",
        labelKey: "system.settings.fields.snapshotRetentionDays",
        labelFallback: "Snapshot Retention",
        helperKey: "system.settings.fields.zeroNeverExpire",
        helperFallback: "0 means never expire.",
        unit: "d",
        kind: "number",
        min: 0,
        max: 3650,
      },
      {
        key: "serverfull_snapshot_max_count",
        envName: "SERVERFULL_SNAPSHOT_MAX_COUNT",
        labelKey: "system.settings.fields.snapshotMaxCount",
        labelFallback: "Max Retained Snapshots",
        kind: "number",
        min: 1,
        max: 100,
      },
    ],
  },
  {
    id: "presets",
    titleKey: "system.settings.sections.presets",
    titleFallback: "Presets (Editable Examples)",
    descriptionKey: "system.settings.sections.presetsDesc",
    descriptionFallback: "Reorder, edit, add, or remove preset items shown in Settings, Filtering, and ECH selectors.",
    accentClass: "text-pink-500",
    gridColsClass: "grid-cols-1",
    fields: [
      {
        key: "preset_upstreams",
        envName: "PRESET_UPSTREAMS",
        labelKey: "system.settings.fields.presetUpstreams",
        labelFallback: "Preset Upstreams",
        kind: "json",
        presetMode: "keyValue",
      },
      {
        key: "preset_external_filters",
        envName: "PRESET_EXTERNAL_FILTERS",
        labelKey: "system.settings.fields.presetExternalFilters",
        labelFallback: "Preset External Filters",
        kind: "json",
        presetMode: "keyValue",
      },
      {
        key: "preset_ech_fronting_domains",
        envName: "PRESET_ECH_FRONTING_DOMAINS",
        labelKey: "system.settings.fields.presetEchFronting",
        labelFallback: "Preset ECH Fronting Domains",
        kind: "json",
        presetMode: "stringList",
      },
    ],
  },
];

export const ALL_MANAGED_SETTING_KEYS: readonly string[] = SYSTEM_SETTING_SECTIONS.flatMap(
  (section) => section.fields.map((field) => field.key)
);

/**
 * Formats a JSON default string nicely for editing.
 */
export function formatJsonDefault(raw: string | undefined): string {
  if (!raw) return "[]";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
