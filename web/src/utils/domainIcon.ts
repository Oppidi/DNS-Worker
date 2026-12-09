/**
 * @file domainIcon.ts
 * @description Pure domain normalization and direct DuckDuckGo favicon URL construction.
 * Filters out encrypted placeholders, IPs, single-label hosts, `.arpa` reverse zones,
 * and private/local suffixes so internal hostnames never leak to external icon providers.
 */

export const DUCKDUCKGO_ICON_PREFIX = "https://icons.duckduckgo.com/ip3/";

const RESERVED_LOCAL_TLDS = new Set<string>([
  "local",
  "localhost",
  "lan",
  "home",
  "internal",
  "corp",
  "intranet",
  "localdomain",
  "arpa",
  "onion",
  "invalid",
  "test",
  "example",
  "alt",
]);

const HOSTNAME_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Validates and normalizes a DNS domain name suitable for fetching a public favicon.
 *
 * @param rawDomain - Raw domain string (possibly wildcard `*.example.com`, trailing dot, or placeholder).
 * @returns Normalized FQDN string or `null` if private/invalid/encrypted.
 */
export function normalizeIconDomain(rawDomain?: string | null): string | null {
  if (!rawDomain) return null;
  const trimmed = rawDomain.trim();
  if (!trimmed || trimmed.startsWith("[")) {
    return null;
  }

  const normalized = trimmed.replace(/^\*\./, "").replace(/\.+$/, "").toLowerCase();
  if (!normalized || normalized.length > 253 || !HOSTNAME_PATTERN.test(normalized)) {
    return null;
  }

  if (IPV4_PATTERN.test(normalized) || normalized.includes(":")) {
    return null;
  }

  const labels = normalized.split(".");
  const tld = labels[labels.length - 1];
  if (!tld || RESERVED_LOCAL_TLDS.has(tld) || /^\d+$/.test(tld)) {
    return null;
  }

  return normalized;
}

/**
 * Builds the direct client-side DuckDuckGo favicon URL for a valid public domain.
 *
 * @param rawDomain - Raw domain string from a query log entry.
 * @returns Direct HTTPS URL (`https://icons.duckduckgo.com/ip3/<domain>.ico`) or `null` if excluded.
 */
export function getDomainIconUrl(rawDomain?: string | null): string | null {
  const domain = normalizeIconDomain(rawDomain);
  if (!domain) return null;
  return `${DUCKDUCKGO_ICON_PREFIX}${domain}.ico`;
}
