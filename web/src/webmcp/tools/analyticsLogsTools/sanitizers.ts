/**
 * @file sanitizers.ts
 * @description Output sanitization and safe summary formatters for analytics/logs WebMCP tools.
 */

import type { AnalyticsData, LogEntry } from "../../../services";
import { boundResultList, sanitizeUntrustedString } from "../../sanitize";

/**
 * Sanitizes a single query log entry for safe untrusted tool output.
 *
 * @param row Raw log entry returned from local OPFS or remote API.
 * @returns Sanitized plain record suitable for wrapping as untrusted data.
 */
export function sanitizeLogRow(row: LogEntry): Record<string, unknown> {
  return {
    id: row.id,
    timestamp: row.timestamp,
    domain: sanitizeUntrustedString(row.domain, 253),
    recordType: sanitizeUntrustedString(row.record_type, 16),
    action: row.action,
    reason: row.reason ? sanitizeUntrustedString(row.reason, 180) : null,
    clientIp: sanitizeUntrustedString(row.client_ip, 64),
    geoCountry: row.geo_country ? sanitizeUntrustedString(row.geo_country, 32) : null,
    answer: row.answer ? sanitizeUntrustedString(row.answer, 180) : null,
    accessPointName: row.access_point_name
      ? sanitizeUntrustedString(row.access_point_name, 80)
      : null,
    upstream: row.upstream ? sanitizeUntrustedString(row.upstream, 128) : null,
    latencyMs: row.latency ?? null,
    destCountry: row.dest_country ? sanitizeUntrustedString(row.dest_country, 64) : null,
    destIsp: row.dest_isp ? sanitizeUntrustedString(row.dest_isp, 128) : null,
    isEncrypted: Boolean(row.encrypted_payload),
  };
}

/**
 * Sanitizes and bounds aggregated analytics metrics for safe tool output.
 *
 * @param data Raw analytics payload from local OPFS or remote rollups.
 * @returns Bounded, sanitized analytics summary object.
 */
export function sanitizeAnalyticsData(data: AnalyticsData): Record<string, unknown> {
  return {
    summary: data.summary ?? [],
    topBlocked: boundResultList(
      (data.top_blocked ?? []).map((item) => ({
        domain: sanitizeUntrustedString(item.domain, 253),
        count: item.count,
      })),
      15
    ),
    topAllowed: boundResultList(
      (data.top_allowed ?? []).map((item) => ({
        domain: sanitizeUntrustedString(item.domain, 253),
        count: item.count,
      })),
      15
    ),
    topClients: boundResultList(
      (data.clients ?? []).map((item) => ({
        clientIp: sanitizeUntrustedString(item.client_ip, 64),
        geoCountry: sanitizeUntrustedString(item.geo_country, 32),
        count: item.count,
      })),
      10
    ),
    destinations: boundResultList(
      (data.destinations ?? []).map((item) => ({
        countryCode: sanitizeUntrustedString(item.country_code, 16),
        country: sanitizeUntrustedString(item.country, 64),
        count: item.count,
      })),
      15
    ),
    trendBucketsCount: Array.isArray(data.trend) ? data.trend.length : 0,
  };
}

/**
 * Parses a profile settings JSON string into a safe policy summary, excluding secrets.
 *
 * @param settingsJson Raw JSON settings string from a profile record.
 * @returns Safe subset of policy fields, or an empty object on parse failure.
 */
export function parseSafeProfileSettingsSummary(settingsJson?: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(settingsJson || "{}") as Record<string, unknown>;
    return {
      defaultPolicy: parsed.default_policy ?? "ALLOW",
      blockMode: parsed.block_mode ?? "NULL_IP",
      logRetentionDays: parsed.log_retention_days ?? null,
      upstreamCount: Array.isArray(parsed.upstream) ? parsed.upstream.length : 0,
    };
  } catch {
    return {};
  }
}
