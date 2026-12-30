/**
 * @file listLabel.ts
 * @description Helpers for deriving concise, privacy-safe display filenames from external blocklist URLs
 * so query logs identify the blocking list (e.g., `anti-ad-domains.txt`) without storing full URLs.
 */

const MAX_LIST_LABEL_LENGTH = 100;
const FALLBACK_LIST_LABEL = "unknown-list";

/**
 * Strips ASCII control characters and trims whitespace from a candidate list label.
 */
function sanitizeLabel(raw: string): string {
  // Remove C0/C1 control characters and normalize excessive length
  // eslint-disable-next-line no-control-regex -- stripping control characters is the purpose of this pattern
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!cleaned) return "";
  return cleaned.length > MAX_LIST_LABEL_LENGTH
    ? cleaned.slice(0, MAX_LIST_LABEL_LENGTH)
    : cleaned;
}

/**
 * Extracts a concise filename (or hostname when the URL has no path segment)
 * from an external filter list URL for log attribution.
 *
 * Examples:
 * - `https://raw.githubusercontent.com/.../anti-ad-domains.txt` -> `"anti-ad-domains.txt"`
 * - `https://smet.cz/nrd/data/7d.txt?token=abc` -> `"7d.txt"`
 * - `https://big.oisd.nl/` -> `"big.oisd.nl"`
 *
 * @param url - External filter list URL.
 * @returns Sanitized filename or hostname label without protocol, query, or full path.
 */
export function extractListFilename(url: string): string {
  if (typeof url !== "string") return FALLBACK_LIST_LABEL;
  const trimmed = url.trim();
  if (!trimmed) return FALLBACK_LIST_LABEL;

  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split("/").filter((seg) => seg.length > 0);
    if (segments.length > 0) {
      let last = segments[segments.length - 1];
      try {
        last = decodeURIComponent(last);
      } catch {
        // Keep raw segment if percent-encoding is malformed
      }
      const label = sanitizeLabel(last);
      if (label) return label;
    }
    const hostLabel = sanitizeLabel(parsed.hostname);
    return hostLabel || FALLBACK_LIST_LABEL;
  } catch {
    // Fallback for non-standard or relative strings: strip query/hash and take trailing segment
    const withoutQuery = trimmed.split(/[?#]/, 1)[0];
    const segments = withoutQuery.split("/").filter((seg) => seg.length > 0);
    const candidate = segments.length > 0 ? segments[segments.length - 1] : withoutQuery;
    return sanitizeLabel(candidate) || FALLBACK_LIST_LABEL;
  }
}
