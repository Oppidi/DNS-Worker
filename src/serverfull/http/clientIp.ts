/**
 * @file clientIp.ts
 * @description Client IP address sanitization, extraction, and proxy header validation.
 */

import { createCidrMatcher, ipInCidr, isIPv4, isIPv6 } from '../../utils/cidr';
import { isCloudflareIp } from '../../utils/ech/cloudflareIp';

/**
 * Loopback, RFC 1918 private network (Docker bridge / LAN / VPC), link-local, and IPv6 ULA ranges
 * trusted as local reverse proxy hops.
 */
const LOCAL_PROXY_CIDRS: readonly string[] = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

const isLocalProxyNetwork: (ip: string) => boolean = createCidrMatcher(LOCAL_PROXY_CIDRS);

/**
 * Normalizes and validates an IP candidate string into a clean IPv4 or IPv6 address.
 * Handles bracketed IPv6, IPv4 port suffixes, IPv4-mapped IPv6 prefixes, and whitespace.
 */
export function sanitizeClientIp(candidate?: string | null): string | null {
  if (!candidate || typeof candidate !== 'string') return null;
  let ip = candidate.trim();
  if (!ip) return null;

  // Handle bracketed IPv6 with optional port: [2001:db8::1]:8080 or [2001:db8::1]
  if (ip.startsWith('[')) {
    const closeBracket = ip.indexOf(']');
    if (closeBracket > 1) {
      ip = ip.substring(1, closeBracket);
    }
  } else if (ip.includes(':') && ip.indexOf(':') === ip.lastIndexOf(':')) {
    // Single colon in string: likely IPv4 with port, e.g. "192.168.1.1:8080"
    const [hostPart, portPart] = ip.split(':');
    if (portPart && /^\d+$/.test(portPart) && isIPv4(hostPart)) {
      ip = hostPart;
    }
  }

  // Strip IPv4-mapped IPv6 prefix
  if (ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }

  if (isIPv4(ip) || isIPv6(ip)) {
    return ip;
  }
  return null;
}

/**
 * Checks whether an IP matches the optional trusted proxies configuration (exact IP or CIDR range).
 *
 * @param ip - Sanitized proxy IP address.
 * @param trustedProxies - Optional list or comma-separated string of trusted proxy IPs/CIDRs.
 * @returns True if the IP matches any configured trusted proxy entry.
 */
export function isTrustedProxyIp(ip: string, trustedProxies?: string | string[]): boolean {
  if (!trustedProxies) return false;
  const list = Array.isArray(trustedProxies)
    ? trustedProxies
    : trustedProxies.split(',').map((p) => p.trim()).filter(Boolean);
  return list.some((entry) => (entry.includes('/') ? ipInCidr(ip, entry) : entry === ip));
}

/**
 * Checks whether an IP belongs to an intermediate forwarder hop rather than an end-client
 * (loopback, Cloudflare CDN/Proxy edge, or explicitly configured `TRUSTED_PROXIES`).
 *
 * @param ip - Sanitized IP candidate from forwarded headers.
 * @param trustedProxies - Optional list or comma-separated string of trusted proxy IPs/CIDRs.
 * @returns True if the IP is a recognized intermediate proxy hop.
 */
function isTrustedForwarderHop(ip: string, trustedProxies?: string | string[]): boolean {
  return ip === '127.0.0.1' || ip === '::1' || isCloudflareIp(ip) || isTrustedProxyIp(ip, trustedProxies);
}

/**
 * Checks whether an inbound TCP socket remote address belongs to a trusted reverse proxy hop
 * (loopback, private/local network, Cloudflare CDN/Proxy CIDRs, or explicitly configured `TRUSTED_PROXIES`).
 *
 * @param socketRemoteAddress - Raw Node.js socket remote address.
 * @param trustedProxies - Optional list or comma-separated string of trusted proxy IPs/CIDRs.
 * @returns True when proxy-forwarded headers from this socket may be trusted.
 */
export function isTrustedProxySocket(
  socketRemoteAddress?: string,
  trustedProxies?: string | string[]
): boolean {
  const socketIp = sanitizeClientIp(socketRemoteAddress);
  if (!socketIp) return false;
  if (isLocalProxyNetwork(socketIp)) return true;
  if (isCloudflareIp(socketIp)) return true;
  return isTrustedProxyIp(socketIp, trustedProxies);
}

/**
 * Resolves the real client IP address from proxy headers (`CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, `X-Forwarded-For`)
 * only when connecting through a trusted reverse proxy (loopback, private network, Cloudflare proxy edge, or `TRUSTED_PROXIES`).
 * If an outer header (e.g. `CF-Connecting-IP`) was overwritten by a downstream proxy with a Cloudflare/proxy hop IP while
 * `True-Client-IP`, `X-Real-IP`, or `X-Forwarded-For` still holds a non-proxy client IP, the real client IP is preferred.
 * If the connection arrives directly from an untrusted public Internet address, proxy headers are ignored to prevent spoofing (SEC-01).
 *
 * @param headers - HTTP request headers.
 * @param socketRemoteAddress - Underlying TCP socket remote address.
 * @param trustedProxies - Optional list or comma-separated string of trusted proxy IPs.
 * @returns Sanitized client IP address.
 */
export function extractClientIp(
  headers: Headers,
  socketRemoteAddress?: string,
  trustedProxies?: string | string[]
): string {
  const socketIp = sanitizeClientIp(socketRemoteAddress);

  // If socket IP is an untrusted public Internet IP (not private/local, Cloudflare, or TRUSTED_PROXIES),
  // ignore incoming proxy headers to prevent IP spoofing (CWE-290 / SEC-01).
  if (socketIp && !isTrustedProxySocket(socketIp, trustedProxies)) {
    return socketIp;
  }

  const candidates: string[] = [];
  const pushCandidate = (ip: string | null): void => {
    if (ip && !candidates.includes(ip)) {
      candidates.push(ip);
    }
  };

  // 1. Check CF-Connecting-IP (Cloudflare Edge standard)
  pushCandidate(sanitizeClientIp(headers.get('CF-Connecting-IP')));

  // 2. Check True-Client-IP (Cloudflare Enterprise / CDN passthrough)
  pushCandidate(sanitizeClientIp(headers.get('True-Client-IP')));

  // 3. Check X-Real-IP (Caddy / Nginx direct real IP)
  pushCandidate(sanitizeClientIp(headers.get('X-Real-IP')));

  // 4. Check X-Forwarded-For from right to left so client-spoofed leftmost entries cannot bypass trusted hops
  const xff = headers.get('X-Forwarded-For');
  if (xff) {
    const xffParts = xff.split(',');
    for (let i = xffParts.length - 1; i >= 0; i--) {
      pushCandidate(sanitizeClientIp(xffParts[i]));
    }
  }

  // Prefer the highest-priority candidate that is neither a trusted forwarder hop nor a local proxy network IP
  const externalClientIp = candidates.find(
    (ip) => !isTrustedForwarderHop(ip, trustedProxies) && !isLocalProxyNetwork(ip)
  );
  if (externalClientIp) return externalClientIp;

  // Next, allow LAN/private client IPs while still skipping loopback, Cloudflare edges, and TRUSTED_PROXIES
  const nonProxyClientIp = candidates.find((ip) => !isTrustedForwarderHop(ip, trustedProxies));
  if (nonProxyClientIp) return nonProxyClientIp;

  // Fallback to first sanitized header candidate, then socket remote address
  if (candidates.length > 0) return candidates[0];
  return socketIp || '127.0.0.1';
}
