/**
 * @file validator.ts
 * @description Utility functions for validating inputs and ensuring security.
 * This includes regex patterns for usernames, passwords, access keys, and TOTP tokens,
 * as well as functions to validate URLs against SSRF attacks and check IP address types.
 * 
 * The URL validation function checks for:
 * - Allowed protocols (http, https, tcp)
 * - Forbidden hostnames (localhost, metadata services)
 * - IP addresses in private, loopback, or link-local ranges
 * - Common URL parsing bypass techniques (user info in URLs)
 */

import { isIPv4, isIPv6, ipv6ToBigInt, createCidrMatcher } from "./cidr";
import { parseDnsStamp } from "./dnsStamp";

export { isIPv4, isIPv6 } from "./cidr";

/**
 * Password validation regular expression (NIST SP 800-63B-4 § 3.1.1.2).
 * Allows 12-128 characters including spaces and Unicode characters,
 * while disallowing ASCII control characters (0x00-0x1F, 0x7F) and whitespace-only passwords.
 */
export const PASSWORD_REGEX = /^(?!\s+$)[^\p{Cc}]{12,128}$/u;

/**
 * Checks whether an upstream edge/WAF proxy flagged the submitted credential as leaked.
 */
export function hasLeakedCredentialHeader(request: Request): boolean {
  return (
    request.headers.get("X-Password-Leaked") === "true" ||
    request.headers.get("Exposed-Credential-Check") === "true"
  );
}

/**
 * Username validation regular expression.
 * Requirements: 5-32 characters, starting with a lowercase letter or underscore, followed by lowercase letters, numbers, underscores, or hyphens.
 */
export const USERNAME_REGEX = /^[a-z_][a-z0-9_-]{4,31}$/;

/**
 * Generated user ID validation regular expression (15 lowercase hexadecimal characters).
 */
export const GENERATED_USER_ID_REGEX = /^[0-9a-f]{15}$/;

/**
 * User ID validation regular expression for login identifiers (allows generated 15-char hex IDs and legacy custom IDs).
 */
export const USER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/;

/**
 * Validates whether a string is a valid login identifier (either a valid username or user ID).
 *
 * @param identifier - Trimmed or raw login identifier entered by the user.
 * @returns True if valid username or user ID format.
 */
export function validateLoginIdentifier(identifier: string): boolean {
  const trimmed = identifier.trim();
  return USERNAME_REGEX.test(trimmed) || USER_ID_REGEX.test(trimmed);
}

/**
 * Access point name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing ASCII/Unicode control characters and whitespace-only names.
 */
export const AP_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;

/**
 * Passkey name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing control characters and whitespace-only names (same as AP_NAME_REGEX).
 */
export const PASSKEY_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;

/**
 * Validates whether a passkey name conforms to the required format.
 *
 * @param name - The passkey name to validate.
 * @returns True if valid.
 */
export function validatePasskeyName(name: string): boolean {
  return PASSKEY_NAME_REGEX.test(name.trim());
}

/**
 * Profile name validation regular expression.
 * Requirements: 1-30 Unicode characters, disallowing control characters and whitespace-only names.
 */
export const PROFILE_NAME_REGEX = /^(?!\s+$)[^\p{Cc}]{1,30}$/u;

/**
 * Access key validation regular expression.
 * Requirements: 5-12 characters, containing only letters and numbers (supporting 5-char z-base-32 tokens).
 */
export const ACCESS_KEY_REGEX = /^[a-zA-Z0-9]{5,12}$/;

/**
 * TOTP token validation regular expression.
 * Requirements: exactly 6 digits.
 */
export const TOTP_TOKEN_REGEX = /^\d{6}$/;

/**
 * Invite code validation regular expression.
 * Requirements: exactly 6 uppercase ASCII letters or digits.
 */
export const INVITE_CODE_REGEX = /^[A-Z0-9]{6}$/;

/**
 * Normalizes a user-supplied invite code by trimming whitespace and uppercasing ASCII letters.
 *
 * @param raw - Raw invite code input.
 * @returns Normalized string, or empty string for non-string input.
 */
export function normalizeInviteCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}

const FORBIDDEN_HOSTNAMES: readonly string[] = [
  'localhost',
  'metadata.google.internal', // GCP
  'metadata.goog',
  '169.254.169.254',          // AWS/GCP/Azure IMDS
  'instance-data',
  'localtest.me',
];

const FORBIDDEN_HOSTNAME_SUFFIXES: readonly string[] = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.corp',
  '.home',
  '.localtest.me',
];

/**
 * Extracts embedded IPv4 addresses from wildcard/dynamic DNS services (e.g. nip.io, sslip.io).
 *
 * @param hostname - Normalized lowercase hostname.
 * @returns Extracted IPv4 string or null if not an embedded IP service.
 */
function extractEmbeddedDnsIp(hostname: string): string | null {
  // Dot-separated IPv4: e.g. 127.0.0.1.nip.io, foo.192.168.1.1.sslip.io
  const dotMatch = hostname.match(/(?:^|\.)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\.(?:nip\.io|sslip\.io)$/i);
  if (dotMatch) return dotMatch[1];

  // Dash-separated IPv4: e.g. 127-0-0-1.sslip.io, 10-0-0-1.nip.io
  const dashMatch = hostname.match(/(?:^|\.)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})\.(?:nip\.io|sslip\.io)$/i);
  if (dashMatch) return `${dashMatch[1]}.${dashMatch[2]}.${dashMatch[3]}.${dashMatch[4]}`;

  return null;
}

/**
 * Hardcoded standard private, loopback, link-local, multicast, and reserved CIDR ranges
 * for IPv4 and IPv6 according to RFC 6890, RFC 1918, RFC 6598, RFC 4291, RFC 4193, etc.
 */
export const PRIVATE_AND_RESERVED_CIDRS: readonly string[] = [
  // IPv4 Special/Private Ranges
  "0.0.0.0/8",         // "This host on this network" (RFC 1122)
  "10.0.0.0/8",        // Private-Use (RFC 1918)
  "100.64.0.0/10",     // Shared Address Space / CGNAT (RFC 6598)
  "127.0.0.0/8",       // Loopback (RFC 1122)
  "169.254.0.0/16",    // Link-Local (RFC 3927)
  "172.16.0.0/12",     // Private-Use (RFC 1918)
  "192.0.0.0/24",      // IETF Protocol Assignments (RFC 6890)
  "192.0.2.0/24",      // TEST-NET-1 (RFC 5737)
  "192.88.99.0/24",    // 6to4 Relay Anycast (RFC 3068)
  "192.168.0.0/16",    // Private-Use (RFC 1918)
  "198.18.0.0/15",     // Benchmarking (RFC 2544)
  "198.51.100.0/24",   // TEST-NET-2 (RFC 5737)
  "203.0.113.0/24",    // TEST-NET-3 (RFC 5737)
  "224.0.0.0/4",       // Multicast (RFC 5771)
  "240.0.0.0/4",       // Reserved (RFC 1112)
  "255.255.255.255/32",// Limited Broadcast (RFC 919)

  // IPv6 Special/Private & Transition Ranges
  "::/96",             // Unspecified (::/128), Loopback (::1/128), and deprecated IPv4-compatible IPv6
  "64:ff9b::/96",      // IPv4-IPv6 Translation (RFC 6052)
  "64:ff9b:1::/48",    // Local-Use IPv4/IPv6 Translation (RFC 8215)
  "100::/64",          // Discard Prefix (RFC 6666)
  "2001::/32",         // Teredo tunneling (RFC 4380)
  "2001:db8::/32",     // Documentation (RFC 3849)
  "2002::/16",         // 6to4 (RFC 3056)
  "fc00::/7",          // Unique Local (RFC 4193)
  "fe80::/10",         // Link-Local (RFC 4291)
  "fec0::/10",         // Deprecated Site-Local (RFC 3879)
  "ff00::/8"           // Multicast (RFC 4291)
];

const isPrivateOrReservedIp: (ip: string) => boolean = createCidrMatcher(PRIVATE_AND_RESERVED_CIDRS);

/**
 * Checks whether an IP address is a publicly routable Internet IP.
 * Uses CIDR matching against standard private and reserved IP blocks.
 * Handles IPv4, IPv6, and IPv4-mapped IPv6 (::ffff:x.x.x.x).
 *
 * @param ip - The IP string to validate.
 * @returns True if public Internet IP, false if private, reserved, or invalid.
 */
export function isPublicInternetIP(ip: string): boolean {
  if (!ip || typeof ip !== "string") return false;

  let cleanIp = ip.trim();
  if (cleanIp.startsWith("[") && cleanIp.endsWith("]")) {
    cleanIp = cleanIp.slice(1, -1);
  }

  // If IPv4-mapped IPv6 (e.g. ::ffff:192.168.1.1)
  if (cleanIp.includes(":") && cleanIp.includes(".")) {
    const lastColon = cleanIp.lastIndexOf(":");
    const ipv4Part = cleanIp.substring(lastColon + 1);
    if (!isIPv4(ipv4Part)) return false;
    return !isPrivateOrReservedIp(ipv4Part);
  }

  // Validate that it's a valid IPv4 or IPv6
  if (!isIPv4(cleanIp) && !isIPv6(cleanIp)) {
    return false;
  }

  // Check IPv4-mapped IPv6 in hex format (e.g. ::ffff:7f00:1 canonicalized from ::ffff:127.0.0.1)
  const ipv6Val = ipv6ToBigInt(cleanIp);
  if (ipv6Val !== null && (ipv6Val >> 32n) === 0xffffn) {
    const ipv4Num = Number(ipv6Val & 0xffffffffn);
    const ipv4Str = `${(ipv4Num >>> 24) & 0xff}.${(ipv4Num >>> 16) & 0xff}.${(ipv4Num >>> 8) & 0xff}.${ipv4Num & 0xff}`;
    return !isPrivateOrReservedIp(ipv4Str);
  }

  return !isPrivateOrReservedIp(cleanIp);
}

/**
 * Checks whether the given URL is safe to fetch (prevents SSRF).
 * - Restricts to HTTP/HTTPS/TCP/TLS/DNS Stamp protocols.
 * - Blocks local, loopback, and private IP ranges.
 * - Blocks common metadata hostnames.
 * @param urlString The URL to validate.
 * @returns boolean True if safe, false otherwise.
 */
export function isSafeUrl(urlString: string): boolean {
  try {
    if (urlString.startsWith('sdns://')) {
      const stamp = parseDnsStamp(urlString);
      return isSafeUrl(stamp.resolvedUrl);
    }

    let parseableUrl: string;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(urlString)) {
      if (urlString.startsWith('tcp://') || urlString.startsWith('udp://')) {
        parseableUrl = urlString.replace(/^(tcp|udp):\/\//, 'http://');
      } else if (urlString.startsWith('tls://') || urlString.startsWith('dot://')) {
        parseableUrl = urlString.replace(/^(tls|dot):\/\//, 'http://');
      } else if (urlString.startsWith('quic://') || urlString.startsWith('h3://')) {
        parseableUrl = urlString.replace(/^(quic|h3):\/\//, 'https://');
      } else if (urlString.startsWith('http://') || urlString.startsWith('https://')) {
        parseableUrl = urlString;
      } else {
        return false;
      }
    } else {
      parseableUrl = `http://${urlString}`;
    }

    const url = new URL(parseableUrl);
    const rawHostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

    if (FORBIDDEN_HOSTNAMES.includes(rawHostname) || FORBIDDEN_HOSTNAMES.includes(url.hostname.toLowerCase())) {
      return false;
    }

    // Check forbidden internal / mDNS / local suffixes
    for (const suffix of FORBIDDEN_HOSTNAME_SUFFIXES) {
      if (rawHostname.endsWith(suffix) || rawHostname === suffix.slice(1)) {
        return false;
      }
    }

    // Check cloud metadata endpoints
    if (rawHostname.includes('metadata.google')) {
      return false;
    }

    // Check wildcard dynamic DNS embedded IPs (nip.io, sslip.io)
    const embeddedIp = extractEmbeddedDnsIp(rawHostname);
    if (embeddedIp) {
      if (!isPublicInternetIP(embeddedIp)) {
        return false;
      }
    }

    // Check if hostname is an IP and matches forbidden ranges
    if ((isIPv4(rawHostname) || isIPv6(rawHostname)) && !isPublicInternetIP(rawHostname)) {
      return false;
    }

    // Additional safeguard: If it contains special characters often used to bypass parsers
    if (url.hostname.includes('@') || url.username || url.password) {
      return false;
    }

    return true;
  } catch (e) {
    return false; // Invalid URL
  }
}

/**
 * Connect-time DNS lookup callback for Node.js `net`/`tls`/`http2` sockets that verifies
 * every resolved IP address against `isPublicInternetIP` right before TCP connect (eliminates TOCTOU DNS rebinding).
 */
export function safeNodeDnsLookup(
  hostname: string,
  options: any,
  callback?: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
): void {
  const cb = typeof options === 'function' ? options : callback!;
  const opts = typeof options === 'function' ? {} : (options || {});
  const normalizedHost = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

  if (isIPv4(normalizedHost) || isIPv6(normalizedHost)) {
    if (!isPublicInternetIP(normalizedHost)) {
      cb(new Error(`Blocked non-public SSRF target IP: ${normalizedHost}`), '', 4);
      return;
    }
    const family = isIPv6(normalizedHost) ? 6 : 4;
    if (opts.all) {
      cb(null, [{ address: normalizedHost, family }]);
    } else {
      cb(null, normalizedHost, family);
    }
    return;
  }

  import('node:dns').then((dns) => {
    dns.lookup(
      normalizedHost,
      { ...opts, all: true },
      (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => {
      if (err) {
        cb(err, '', 4);
        return;
      }
      if (!addresses || addresses.length === 0) {
        cb(new Error(`DNS resolution returned no addresses for ${normalizedHost}`), '', 4);
        return;
      }
      for (const addr of addresses) {
        if (!isPublicInternetIP(addr.address)) {
          cb(new Error(`Blocked SSRF rebinding target ${normalizedHost} -> ${addr.address}`), '', 4);
          return;
        }
      }
      if (opts.all) {
        cb(null, addresses);
      } else {
        cb(null, addresses[0].address, addresses[0].family);
      }
    });
  }).catch((err) => {
    cb(err instanceof Error ? err : new Error(String(err)), '', 4);
  });
}

/**
 * Asynchronously checks whether a URL is safe to fetch, including live DNS pre-resolution
 * in Node.js / Bun environments to guard against DNS rebinding SSRF (CWE-918).
 * Does not cache positive DNS results across lookups so 0s-TTL DNS records are always re-verified.
 *
 * @param urlString - The URL string to validate.
 * @returns Promise resolving to true if safe, false if forbidden or resolves to private IP.
 */
export async function isSafeUrlWithDnsCheck(urlString: string): Promise<boolean> {
  if (!isSafeUrl(urlString)) {
    return false;
  }

  // In Node.js / Serverfull runtime, always resolve domain live and verify all resulting IPs
  if (typeof process !== 'undefined' && !!process.versions?.node) {
    try {
      let targetUrl = urlString;
      if (urlString.startsWith('sdns://')) {
        const stamp = parseDnsStamp(urlString);
        targetUrl = stamp.resolvedUrl;
      }

      let parseableUrl: string;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(targetUrl)) {
        if (targetUrl.startsWith('tcp://') || targetUrl.startsWith('udp://')) {
          parseableUrl = targetUrl.replace(/^(tcp|udp):\/\//, 'http://');
        } else if (targetUrl.startsWith('tls://') || targetUrl.startsWith('dot://')) {
          parseableUrl = targetUrl.replace(/^(tls|dot):\/\//, 'http://');
        } else if (targetUrl.startsWith('quic://') || targetUrl.startsWith('h3://')) {
          parseableUrl = targetUrl.replace(/^(quic|h3):\/\//, 'https://');
        } else if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
          parseableUrl = targetUrl;
        } else {
          return false;
        }
      } else {
        parseableUrl = `http://${targetUrl}`;
      }

      const url = new URL(parseableUrl);
      const rawHostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

      // If already an IP address, isSafeUrl already ensured it is a public IP
      if (isIPv4(rawHostname) || isIPv6(rawHostname)) {
        return true;
      }

      const dnsPromises = await import('node:dns/promises');
      const addresses = await dnsPromises.lookup(rawHostname, { all: true });
      if (!addresses || addresses.length === 0) {
        return false;
      }

      for (const addr of addresses) {
        if (!isPublicInternetIP(addr.address)) {
          return false;
        }
      }
    } catch {
      // Resolution error or invalid hostname
      return false;
    }
  }

  return true;
}
