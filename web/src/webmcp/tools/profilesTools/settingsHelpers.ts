/**
 * @file settingsHelpers.ts
 * @description Safe parsing and untrusted-output projection helpers for Profile settings.
 */

import type { GlobalProfileSettings } from "../../../services";
import { sanitizeUntrustedString } from "../../sanitize";

export function parseProfileSettingsSafe(rawSettings?: string): GlobalProfileSettings {
  if (!rawSettings) {
    return {
      upstream: [],
      ecs: { enabled: false, use_client_ip: false },
      log_retention_days: 7,
      default_policy: "ALLOW",
    };
  }
  try {
    return JSON.parse(rawSettings) as GlobalProfileSettings;
  } catch {
    return {
      upstream: [],
      ecs: { enabled: false, use_client_ip: false },
      log_retention_days: 7,
      default_policy: "ALLOW",
    };
  }
}

export function projectSafeSettings(settings: GlobalProfileSettings): Record<string, unknown> {
  return {
    upstream: Array.isArray(settings.upstream)
      ? settings.upstream.map((u) => sanitizeUntrustedString(String(u), 256))
      : [],
    default_policy: settings.default_policy ?? "ALLOW",
    block_mode: settings.block_mode ?? "NULL_IP",
    custom_block_ipv4: settings.custom_block_ipv4
      ? sanitizeUntrustedString(settings.custom_block_ipv4, 64)
      : undefined,
    custom_block_ipv6: settings.custom_block_ipv6
      ? sanitizeUntrustedString(settings.custom_block_ipv6, 128)
      : undefined,
    log_retention_days: settings.log_retention_days ?? 0,
    skip_log_on_pass: Boolean(settings.skip_log_on_pass),
    ecs: settings.ecs ?? { enabled: false, use_client_ip: false },
    best_effort_ech: settings.best_effort_ech ?? { enabled: false },
    ttl_override: settings.ttl_override,
    pause_filtering: settings.pause_filtering,
  };
}
