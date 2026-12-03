import type { TFunction } from "i18next";
import { formatCountryName } from "../../../utils/formatCountryName";
import type { LogEntry } from "../types";

const UNKNOWN_COUNTRY_CODES = new Set(["UN", "UNKNOWN", "XX", "-", "N/A"]);
const PRIVATE_NETWORK_CODES = new Set(["LAN", "LOCAL", "PRIVATE", "PRIVATE NETWORK"]);

/** Parsed GeoIP fields used across query log tables and detail drawers. */
export interface ParsedDestGeoInfo {
  countryCode: string | null;
  locationTitle?: string;
  isp?: string;
  as?: string;
}

/**
 * Returns true when an E2EE-protected log entry has not yet been decrypted locally.
 *
 * @param log - Query log entry to inspect.
 * @returns True if the log payload is still encrypted/locked.
 */
export function isEncryptedLogLocked(
  log: Pick<LogEntry, "encrypt_version" | "kem_key_id" | "encrypted_payload" | "domain">
): boolean {
  const isEncrypted =
    (log.encrypt_version ?? 0) > 0 || Boolean(log.kem_key_id || log.encrypted_payload);
  return isEncrypted && (!log.domain || log.domain === "[Encrypted]");
}

/**
 * Resolves a normalized destination country/network code (`US`, `LAN`, etc.) from explicit
 * columns or embedded `dest_geoip` JSON, returning `null` for missing or placeholder codes.
 *
 * @param log - Log fields carrying destination country metadata.
 * @returns Uppercase country/network code or `null` if unavailable.
 */
export function resolveDestCountryCode(
  log: Pick<LogEntry, "dest_country_code" | "dest_geoip"> | null | undefined
): string | null {
  if (!log) return null;

  const normalize = (raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    const upper = raw.trim().toUpperCase();
    if (!upper || UNKNOWN_COUNTRY_CODES.has(upper)) {
      return null;
    }
    return upper;
  };

  const direct = normalize(log.dest_country_code);
  if (direct) return direct;

  if (log.dest_geoip) {
    try {
      const parsed = JSON.parse(log.dest_geoip) as { country_code?: unknown };
      return normalize(parsed?.country_code);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Formats a destination country code into a localized display label for tooltips/titles.
 *
 * @param countryCode - Resolved uppercase country/network code.
 * @param fallbackName - Optional unlocalized country name fallback.
 * @param language - Active i18n language tag.
 * @param t - Translation function for private-network labels.
 * @returns Human-readable destination label.
 */
export function formatCountryTitle(
  countryCode: string | null | undefined,
  fallbackName: string | null | undefined,
  language: string,
  t?: TFunction
): string {
  if (!countryCode) {
    return fallbackName || (t ? t("common.unknown", "Unknown") : "Unknown");
  }
  const upper = countryCode.trim().toUpperCase();
  if (PRIVATE_NETWORK_CODES.has(upper)) {
    return t ? t("setup.privateNetwork", "Private Network") : "Private Network";
  }
  if (UNKNOWN_COUNTRY_CODES.has(upper)) {
    return t ? t("common.unknown", "Unknown") : "Unknown";
  }
  return formatCountryName(upper, language) || fallbackName || upper;
}

/**
 * Extracts normalized destination GeoIP details for Query Logs detail drawers.
 *
 * @param primary - Full detailed log record (when loaded).
 * @param fallback - List-level selected log record.
 * @returns Normalized destination GeoIP fields and country code.
 */
export function extractDestGeoDetails(
  primary: LogEntry | null | undefined,
  fallback: LogEntry
): ParsedDestGeoInfo {
  let destCountryCode =
    resolveDestCountryCode(primary) || resolveDestCountryCode(fallback);
  const destCountry = primary?.dest_country || fallback.dest_country;
  const destIsp = primary?.dest_isp || fallback.dest_isp;
  const rawGeoJson = primary?.dest_geoip || fallback.dest_geoip;

  if (rawGeoJson) {
    try {
      const geo = JSON.parse(rawGeoJson) as {
        country_code?: string;
        city?: string;
        region?: string;
        country?: string;
        isp?: string;
        as?: string;
      };
      if (!destCountryCode && geo.country_code) {
        destCountryCode = resolveDestCountryCode({ dest_country_code: geo.country_code });
      }
      const locationParts = [geo.city, geo.region, geo.country].filter(Boolean);
      const fallbackTitle = destCountry || destCountryCode || undefined;
      return {
        countryCode: destCountryCode,
        locationTitle: locationParts.length > 0 ? locationParts.join(", ") : fallbackTitle,
        isp: geo.isp || destIsp || undefined,
        as: geo.as || undefined,
      };
    } catch {
      // Fall through to flat metadata fields when dest_geoip JSON is invalid
    }
  }

  if (destCountry || destCountryCode || destIsp) {
    return {
      countryCode: destCountryCode,
      locationTitle: destCountry || destCountryCode || undefined,
      isp: destIsp || undefined,
    };
  }

  return { countryCode: destCountryCode };
}
