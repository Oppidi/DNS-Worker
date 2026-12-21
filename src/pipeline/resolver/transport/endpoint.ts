import { parseDnsStamp } from "../../../utils/dnsStamp";

/**
 * Parsed upstream endpoint and diagnostic information.
 */
export interface UpstreamEndpointInfo {
  /** The effective target URL after resolving stamps or protocols. */
  effectiveUrl: string;
  /** Diagnostic string of the transport protocol (e.g., 'POST', 'DoT', 'TCP'). */
  diagMethod: string;
  /** Diagnostic target string (URL or socket address). */
  diagTarget: string;
}

/**
 * Parses a host and port from a target URL with support for IPv6 brackets.
 *
 * @param address - Host string potentially prefixed with protocol and containing port.
 * @param defaultPort - Default port to use if omitted.
 * @returns Object containing parsed host and port.
 */
export function parseHostAndPort(
  address: string,
  defaultPort: number
): { host: string; port: number } {
  let host = address;
  let port = defaultPort;

  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    if (closeIdx !== -1) {
      const ip = host.slice(1, closeIdx);
      const rest = host.slice(closeIdx + 1);
      host = ip;
      if (rest.startsWith(":")) {
        port = parseInt(rest.slice(1), 10) || defaultPort;
      }
    }
  } else if (host.includes(":")) {
    const parts = host.split(":");
    host = parts[0];
    port = parseInt(parts[1], 10) || defaultPort;
  }

  return { host, port };
}

/**
 * Resolves raw upstream URL or DNS stamp into effective endpoint info and diagnostic targets.
 *
 * @param rawUpstreamUrl - Configured upstream URL or connection string.
 * @returns Endpoint details for network dispatch and diagnostics.
 */
export function resolveUpstreamEndpoint(rawUpstreamUrl: string): UpstreamEndpointInfo {
  let effectiveUrl = rawUpstreamUrl;

  if (rawUpstreamUrl.startsWith("sdns://")) {
    const stamp = parseDnsStamp(rawUpstreamUrl);
    if (stamp.protocol === "dnscrypt") {
      throw new Error(
        "DNSCrypt (0x01) protocol in DNS Stamp is not supported; please use DoH (0x02) or DoT (0x03) DNS Stamps"
      );
    }
    if (stamp.protocol === "doq") {
      effectiveUrl = stamp.resolvedUrl || `quic://${stamp.hostname || stamp.serverAddress}:853`;
    }
    if (!stamp.resolvedUrl && stamp.protocol !== "doq") {
      throw new Error(`Unsupported DNS Stamp protocol: 0x${stamp.protocolId.toString(16)}`);
    }
    if (stamp.protocol !== "doq") {
      effectiveUrl = stamp.resolvedUrl!;
    }
  }

  if (effectiveUrl.startsWith("dot://")) {
    effectiveUrl = effectiveUrl.replace(/^dot:\/\//, "tls://");
  }

  if (effectiveUrl.startsWith("quic://") || effectiveUrl.startsWith("doq://")) {
    const rawHost = effectiveUrl.replace(/^(quic|doq):\/\//, "");
    const { host, port } = parseHostAndPort(rawHost, 853);
    return {
      effectiveUrl: `tls://${host}:${port}`,
      diagMethod: "DoQ",
      diagTarget: `quic://${host}:${port}`
    };
  }

  if (effectiveUrl.startsWith("h3://")) {
    const httpsUrl = effectiveUrl.replace(/^h3:\/\//, "https://");
    return {
      effectiveUrl: httpsUrl,
      diagMethod: "DoH3",
      diagTarget: effectiveUrl
    };
  }

  if (effectiveUrl.startsWith("tls://")) {
    const rawHost = effectiveUrl.replace(/^tls:\/\//, "");
    const { host, port } = parseHostAndPort(rawHost, 853);
    return {
      effectiveUrl,
      diagMethod: "DoT",
      diagTarget: `tls://${host}:${port}`
    };
  }

  if (effectiveUrl.startsWith("udp://")) {
    const rawHost = effectiveUrl.replace(/^udp:\/\//, "");
    const { host, port } = parseHostAndPort(rawHost, 53);
    return {
      effectiveUrl: `udp://${host}:${port}`,
      diagMethod: "UDP",
      diagTarget: `udp://${host}:${port}`
    };
  }

  if (!effectiveUrl.startsWith("http://") && !effectiveUrl.startsWith("https://")) {
    const rawHost = effectiveUrl.replace(/^tcp:\/\//, "");
    const { host, port } = parseHostAndPort(rawHost, 53);
    return {
      effectiveUrl,
      diagMethod: "TCP",
      diagTarget: `tcp://${host}:${port}`
    };
  }

  return {
    effectiveUrl,
    diagMethod: "POST",
    diagTarget: effectiveUrl
  };
}

/**
 * Maps negotiated or planned upstream transport diagnostics (`H3`, `H2`, `DoH3`, `DoQ`, `DoT`, `POST`, `TCP`)
 * and configured scheme to a normalized `DnsRequestProtocol` label (`DoH3`, `DoH`, `DoQ`, `DoT`, `Classic`).
 *
 * @param diagMethod - Negotiated or planned method reported by `fetchFromUpstream` / `resolveUpstreamEndpoint`.
 * @param rawUpstreamUrl - Configured upstream URL or stamp fallback.
 * @returns Normalized `DnsRequestProtocol` label.
 */
export function resolveNormalizedUpstreamProtocol(
  diagMethod?: string | null,
  rawUpstreamUrl?: string | null
): "DoH" | "DoH3" | "DoT" | "DoQ" | "Classic" {
  const methodUpper = (diagMethod || "").trim().toUpperCase();
  if (methodUpper === "H3" || methodUpper === "DOH3") return "DoH3";
  if (methodUpper === "H2" || methodUpper === "POST" || methodUpper === "DOH") return "DoH";
  if (methodUpper === "DOQ") return "DoQ";
  if (methodUpper === "DOT") return "DoT";
  if (methodUpper === "TCP" || methodUpper === "UDP" || methodUpper === "CLASSIC") return "Classic";

  const lower = (rawUpstreamUrl || "").trim().toLowerCase();
  if (lower.startsWith("h3://")) return "DoH3";
  if (lower.startsWith("https://") || lower.startsWith("http://")) return "DoH";
  if (lower.startsWith("quic://") || lower.startsWith("doq://")) return "DoQ";
  if (lower.startsWith("tls://") || lower.startsWith("dot://")) return "DoT";
  return "Classic";
}
