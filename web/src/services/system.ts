import type { ClientInfo } from "./types";
import { syncDeploymentModeFromClientInfo } from "../hooks/useDeploymentMode";

export interface SubstituteInfo {
  ip: string | null;
  ipv6: string | null;
  ipv4List?: string[];
  ipv6List?: string[];
}

export interface TraceInfo {
  colo: string;
  raw: string;
}

export async function getClientInfo(): Promise<ClientInfo> {
  const res = await fetch("/api/clientinfo");
  if (!res.ok) throw new Error("Failed to fetch client info");
  const data = (await res.json()) as ClientInfo;
  syncDeploymentModeFromClientInfo(data.isServerfull, data.mode, data.isDemoMode, data.demoDomain);
  return data;
}

export async function getSubstituteInfo(): Promise<SubstituteInfo> {
  const res = await fetch("/api/substitute");
  if (!res.ok) throw new Error("Failed to fetch substitute info");
  return res.json();
}

export async function getTraceInfo(): Promise<TraceInfo | null> {
  try {
    const res = await fetch("/cdn-cgi/trace");
    if (!res.ok) return null;
    const contentType = res.headers.get("Content-Type") || "";
    if (contentType.includes("text/html")) return null;
    const text = await res.text();
    // Ignore SPA index.html fallback when not proxied through Cloudflare edge.
    if (text.trimStart().startsWith("<")) return null;
    const traceLines = text.split("\n");
    const data: Record<string, string> = {};
    for (const line of traceLines) {
      const eqIdx = line.indexOf("=");
      if (eqIdx !== -1) {
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        data[key] = val;
      }
    }
    return { colo: data["colo"] || "UNKNOWN", raw: text };
  } catch (e) {
    console.warn("Failed to fetch /cdn-cgi/trace:", e);
    return null;
  }
}

const MAP_TOPOLOGY_URL = "/world-110m.json?v=3";

function isValidMapTopologyPayload(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const topo = data as {
    type?: unknown;
    objects?: { countries?: { geometries?: unknown[] } };
  };
  return (
    topo.type === "Topology" &&
    Array.isArray(topo.objects?.countries?.geometries) &&
    topo.objects.countries.geometries.length > 0
  );
}

/**
 * Fetches world TopoJSON topology with cache-busting fallback if a cached entry was corrupted.
 */
export async function getMapTopology(): Promise<any> {
  const res = await fetch(MAP_TOPOLOGY_URL);
  if (!res.ok) throw new Error(`Failed to load map topology (${res.status})`);
  try {
    const data = await res.json();
    if (isValidMapTopologyPayload(data)) {
      return data;
    }
  } catch {
    // Fall through to cache-bypass reload
  }

  const freshRes = await fetch(`${MAP_TOPOLOGY_URL}&_ts=${Date.now()}`, {
    cache: "reload",
  });
  if (!freshRes.ok) {
    throw new Error(`Failed to reload map topology (${freshRes.status})`);
  }
  const freshData = await freshRes.json();
  if (!isValidMapTopologyPayload(freshData)) {
    throw new Error("Invalid map topology payload");
  }
  return freshData;
}

export async function queryDnsJson(server: string, name: string, type: string): Promise<any> {
  const res = await fetch(`https://${server}/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { Accept: "application/dns-json" },
  });
  if (!res.ok) throw new Error(`DoH query failed: ${res.statusText}`);
  return res.json();
}

export async function getPresetUpstreams(): Promise<any[]> {
  const res = await fetch("/api/presets/upstreams");
  if (!res.ok) throw new Error("Failed to fetch preset upstreams");
  return res.json();
}

export async function getPresetFilters(): Promise<any[]> {
  const res = await fetch("/api/presets/filters");
  if (!res.ok) throw new Error("Failed to fetch preset filters");
  return res.json();
}

export async function getPresetEchFrontingDomains(): Promise<string[]> {
  const res = await fetch("/api/presets/ech-fronting-domains");
  if (!res.ok) throw new Error("Failed to fetch preset ECH fronting domains");
  return res.json();
}

/**
 * Resolves IPv4 and IPv6 addresses for a given domain or IP string.
 * Supports direct IP recognition, Cloudflare DoH, and backend fallback.
 */
export async function resolveDomainDnsIps(domain: string): Promise<{ ipv4: string[]; ipv6: string[] }> {
  const cleanDomain = domain.trim().toLowerCase();
  if (!cleanDomain) {
    return { ipv4: [], ipv6: [] };
  }

  // 1. Direct IPv4 check
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(cleanDomain)) {
    return { ipv4: [cleanDomain], ipv6: [] };
  }

  // 2. Direct IPv6 check
  if (/^([0-9a-fA-F]{0,4}:){1,7}[0-9a-fA-F]{0,4}$/.test(cleanDomain)) {
    return { ipv4: [], ipv6: [cleanDomain] };
  }

  // 3. DoH resolution via public servers
  const resolveDoH = async (type: "A" | "AAAA"): Promise<string[]> => {
    const servers = ["cloudflare-dns.com", "1.1.1.1"];
    for (const server of servers) {
      try {
        const data = await queryDnsJson(server, cleanDomain, type);
        if (Array.isArray(data?.Answer) && data.Answer.length > 0) {
          const typeNum = type === "A" ? 1 : 28;
          const records = data.Answer
            .filter((a: any) => a.type === typeNum && typeof a.data === "string")
            .map((a: any) => a.data as string);
          if (records.length > 0) return records;
        }
      } catch {
        // Fallback to next server
      }
    }
    return [];
  };

  try {
    const [ipv4, ipv6] = await Promise.all([
      resolveDoH("A"),
      resolveDoH("AAAA"),
    ]);

    if (ipv4.length > 0 || ipv6.length > 0) {
      return { ipv4, ipv6 };
    }
  } catch {
    // Fallback to backend API
  }

  // 4. Fallback to backend /api/resolve
  try {
    const res = await fetch(`/api/resolve?name=${encodeURIComponent(cleanDomain)}`);
    if (res.ok) {
      const data = await res.json();
      return {
        ipv4: Array.isArray(data.ipv4) ? data.ipv4 : [],
        ipv6: Array.isArray(data.ipv6) ? data.ipv6 : [],
      };
    }
  } catch {
    // Ignore error
  }

  return { ipv4: [], ipv6: [] };
}

/**
 * Resolves a domain's public A/AAAA records via `/api/resolve` and checks whether
 * any resolved IP belongs to Cloudflare's proxy IP ranges.
 *
 * @param domain - Hostname to resolve and inspect.
 * @returns Resolved IPv4/IPv6 lists and `isCloudflare` flag.
 */
export async function resolveDomainWithCloudflareCheck(
  domain: string
): Promise<{ ipv4: string[]; ipv6: string[]; isCloudflare: boolean }> {
  const cleanDomain = domain.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!cleanDomain || cleanDomain === "localhost" || cleanDomain.endsWith(".local")) {
    return { ipv4: [], ipv6: [], isCloudflare: false };
  }

  try {
    const res = await fetch(`/api/resolve?name=${encodeURIComponent(cleanDomain)}`);
    if (res.ok) {
      const data = await res.json();
      return {
        ipv4: Array.isArray(data.ipv4) ? data.ipv4 : [],
        ipv6: Array.isArray(data.ipv6) ? data.ipv6 : [],
        isCloudflare: Boolean(data.isCloudflare),
      };
    }
  } catch {
    // Ignore resolution errors and treat as non-Cloudflare
  }

  return { ipv4: [], ipv6: [], isCloudflare: false };
}

/**
 * Detects RFC 2606 and documentation placeholder domains that cannot be resolved in reality.
 */
export function isDummyOrPlaceholderDomain(domain?: string | null): boolean {
  if (!domain) return true;
  const d = domain.trim().toLowerCase();
  if (!d) return true;
  return (
    d === "dns.example.com" ||
    d === "example.com" ||
    d.endsWith(".example.com") ||
    d.endsWith(".example") ||
    d.endsWith(".example.net") ||
    d.endsWith(".example.org") ||
    d.endsWith(".invalid") ||
    d.endsWith(".test")
  );
}

/**
 * Fetches geographic location for a domain or IP from the frontend.
 * Queries https://ipwho.is/ directly with fallback to backend /api/geoip.
 */
export async function getDomainGeoLocation(domain: string): Promise<string> {
  const cleanDomain = domain.trim().toLowerCase();

  // Handle dummy or unconfigured placeholder domains
  if (isDummyOrPlaceholderDomain(cleanDomain)) {
    try {
      const res = await fetch("/api/geoip");
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.country && data.country !== "Private Network") {
          const parts: string[] = [];
          if (data.city && data.city !== "Local") parts.push(data.city);
          if (data.region && data.region !== data.city) parts.push(data.region);
          if (data.country) parts.push(data.country);
          const flag = data.flag?.emoji ? ` ${data.flag.emoji}` : "";
          const loc = parts.join(", ");
          if (loc) return `${loc}${flag}`;
        }
      }
    } catch {}
    return "";
  }

  if (!cleanDomain || cleanDomain === "localhost" || cleanDomain === "127.0.0.1" || cleanDomain === "::1") {
    return "Localhost / 127.0.0.1 🛜";
  }

  if (
    cleanDomain.startsWith("192.168.") ||
    cleanDomain.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(cleanDomain)
  ) {
    return "Private Network (LAN) 🛜";
  }

  // If it's a domain name, resolve an IP first
  let targetIp = cleanDomain;
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanDomain) || /^([0-9a-fA-F]{0,4}:){1,7}[0-9a-fA-F]{0,4}$/.test(cleanDomain);
  if (!isIp) {
    const resolved = await resolveDomainDnsIps(cleanDomain);
    if (resolved.ipv4.length > 0) {
      targetIp = resolved.ipv4[0];
    } else if (resolved.ipv6.length > 0) {
      targetIp = resolved.ipv6[0];
    } else {
      // Resolution failed - fallback to server-side geoip detection
      try {
        const res = await fetch("/api/geoip");
        if (res.ok) {
          const data = await res.json();
          if (data.success && data.country && data.country !== "Private Network") {
            const parts: string[] = [];
            if (data.city && data.city !== "Local") parts.push(data.city);
            if (data.region && data.region !== data.city) parts.push(data.region);
            if (data.country) parts.push(data.country);
            const flag = data.flag?.emoji ? ` ${data.flag.emoji}` : "";
            const loc = parts.join(", ");
            if (loc) return `${loc}${flag}`;
          }
        }
      } catch {}
      return "";
    }
  }

  // Query ipwho.is directly from frontend
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(targetIp)}`, {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        const parts: string[] = [];
        if (data.city && data.city !== "Local") parts.push(data.city);
        if (data.region && data.region !== data.city) parts.push(data.region);
        if (data.country) parts.push(data.country);
        const flag = data.flag?.emoji ? ` ${data.flag.emoji}` : "";
        const loc = parts.join(", ");
        if (loc) return `${loc}${flag}`;
      }
    }
  } catch {
    // Fallback to backend /api/geoip
  }

  try {
    const res = await fetch(`/api/geoip?ip=${encodeURIComponent(targetIp)}`);
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        const parts: string[] = [];
        if (data.city && data.city !== "Local") parts.push(data.city);
        if (data.region && data.region !== data.city) parts.push(data.region);
        if (data.country) parts.push(data.country);
        const flag = data.flag?.emoji ? ` ${data.flag.emoji}` : "";
        const loc = parts.join(", ");
        if (loc) return `${loc}${flag}`;
      }
    }
  } catch {
    // Ignore error
  }

  return "";
}


