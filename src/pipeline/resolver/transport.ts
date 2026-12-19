import { connectUniversal } from "../../utils/sockets";
import { parseDnsStamp } from "../../utils/dnsStamp";
import { http2SessionPool, isHttp2Supported } from "../../utils/http2Client";
import { http3SessionPool } from "../../utils/http3Client";
import { supportsOutboundQuic, supportsOutboundHttp3, isForcePqcEnabled, isNodeRuntime } from "../../utils/tlsConfig";
import { getAppUserAgent } from "../../constants/version";
import { DEFAULT_FAIL_OPEN_UPSTREAM } from "../../constants/presets";
import { Env, ResolutionResult } from "../../types";
import { isSafeUrlWithDnsCheck, safeNodeDnsLookup } from "../../utils/validator";
import { UpstreamHttpError, UpstreamTransportResult } from "./types";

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
 * Reads a 2-byte framed DNS message from a ReadableStream reader (RFC 1035 / RFC 7858).
 * Handles TCP / TLS packet fragmentation and enforces a timeout.
 *
 * @param reader - ReadableStream reader for the upstream socket.
 * @param timeoutMs - Timeout duration in milliseconds.
 * @returns Complete wire-format DNS answer packet without 2-byte length header.
 */
export async function readFramedDnsResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 5000
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let expectedBodyLength: number | null = null;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Upstream Socket Timeout")), timeoutMs);
  });

  try {
    while (true) {
      const { value, done } = await Promise.race([reader.read(), timeoutPromise]);
      if (done || !value) {
        throw new Error("Socket closed before complete DNS response received");
      }

      chunks.push(value);
      totalBytes += value.length;

      // RFC 1035 Section 4.2.2: Max DNS TCP message is 65535 bytes + 2 bytes prefix
      if (totalBytes > 65537) {
        throw new Error("DNS upstream message exceeded maximum RFC frame length (65535 bytes)");
      }

      if (expectedBodyLength === null && totalBytes >= 2) {
        const b0 = chunks[0][0];
        const b1 = chunks[0].length > 1 ? chunks[0][1] : chunks[1][0];
        expectedBodyLength = (b0 << 8) | b1;
      }

      if (expectedBodyLength !== null && totalBytes >= 2 + expectedBodyLength) {
        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.length;
        }
        return combined.slice(2, 2 + expectedBodyLength);
      }
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
 * Queries an upstream DNS server over DNS over TLS (DoT - RFC 7858).
 *
 * @param host - Remote DoT hostname or IP address.
 * @param port - Remote port number (default 853).
 * @param queryRaw - Wire-format DNS query packet.
 * @param timeoutMs - Connection and read timeout in milliseconds (default 5000).
 * @returns Complete wire-format DNS answer packet.
 */
export async function queryDoT(
  host: string,
  port = 853,
  queryRaw: Uint8Array,
  timeoutMs = 5000,
  forcePqc?: boolean
): Promise<Uint8Array> {
  const socket = await connectUniversal({
    hostname: host,
    port,
    secureTransport: "on",
    forcePqc
  });

  try {
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();

    // RFC 7858 Section 3.3: 2-byte length prefix + DNS message
    if (queryRaw.length > 65535) {
      throw new Error(`DNS query exceeds 65535-byte DoT frame limit (${queryRaw.length} bytes)`);
    }
    const framedQuery = new Uint8Array(queryRaw.length + 2);
    framedQuery[0] = (queryRaw.length >> 8) & 0xff;
    framedQuery[1] = queryRaw.length & 0xff;
    framedQuery.set(queryRaw, 2);

    await writer.write(framedQuery);
    writer.releaseLock();

    return await readFramedDnsResponse(reader, timeoutMs);
  } finally {
    await socket.close().catch(() => {});
  }
}

/**
 * Queries an upstream DNS server over Classic TCP (RFC 1035).
 *
 * @param host - Remote TCP hostname or IP address.
 * @param port - Remote port number (default 53).
 * @param queryRaw - Wire-format DNS query packet.
 * @param timeoutMs - Connection and read timeout in milliseconds (default 5000).
 * @returns Complete wire-format DNS answer packet.
 */
export async function queryTcp(
  host: string,
  port = 53,
  queryRaw: Uint8Array,
  timeoutMs = 5000
): Promise<Uint8Array> {
  const socket = await connectUniversal({
    hostname: host,
    port,
    secureTransport: "off"
  });

  try {
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();

    if (queryRaw.length > 65535) {
      throw new Error(`DNS query exceeds 65535-byte TCP frame limit (${queryRaw.length} bytes)`);
    }
    const framedQuery = new Uint8Array(queryRaw.length + 2);
    framedQuery[0] = (queryRaw.length >> 8) & 0xff;
    framedQuery[1] = queryRaw.length & 0xff;
    framedQuery.set(queryRaw, 2);

    await writer.write(framedQuery);
    writer.releaseLock();

    return await readFramedDnsResponse(reader, timeoutMs);
  } finally {
    await socket.close().catch(() => {});
  }
}

/**
 * Queries an upstream DNS server over Classic UDP (RFC 1035 / RFC 6891),
 * automatically retrying over Classic TCP (RFC 7766) when the `TC` truncation bit is set
 * (e.g. for large DNSSEC-signed responses).
 *
 * Falls back to TCP directly on edge runtimes where raw UDP sockets are unavailable.
 */
export async function queryUdpWithTcpFallback(
  host: string,
  port = 53,
  queryRaw: Uint8Array,
  timeoutMs = 5000
): Promise<{ answer: Uint8Array; usedTcpFallback: boolean }> {
  if (!isNodeRuntime()) {
    const tcpAnswer = await queryTcp(host, port, queryRaw, timeoutMs);
    return { answer: tcpAnswer, usedTcpFallback: true };
  }

  const dgram = await import("node:dgram");
  const net = await import("node:net");

  let targetIp = host;
  let family = net.isIP(host);
  if (!family) {
    const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      safeNodeDnsLookup(host, {}, (err: any, address: any, fam: any) => {
        if (err || !address) {
          reject(err || new Error(`DNS lookup failed for UDP upstream ${host}`));
          return;
        }
        resolve({ address: String(address), family: Number(fam) || (net.isIPv6(String(address)) ? 6 : 4) });
      });
    });
    targetIp = resolved.address;
    family = resolved.family;
  }

  const udpAnswer = await new Promise<Uint8Array>((resolve, reject) => {
    const socket = dgram.createSocket(family === 6 ? "udp6" : "udp4");
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore close error
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Upstream UDP Socket Timeout"));
    }, timeoutMs);

    socket.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    socket.on("message", (msg: Uint8Array, rinfo: { address: string; port: number }) => {
      if (settled) return;
      const cleanRemote = rinfo.address.replace(/^::ffff:/, "");
      const cleanTarget = targetIp.replace(/^::ffff:/, "");
      if (cleanRemote !== cleanTarget || rinfo.port !== port) {
        return; // Ignore spoofed off-path packets from wrong source
      }
      if (msg.length < 12 || msg[0] !== queryRaw[0] || msg[1] !== queryRaw[1]) {
        return; // Ignore mismatched DNS transaction ID
      }
      settled = true;
      const copy = new Uint8Array(msg.length);
      copy.set(msg);
      cleanup();
      resolve(copy);
    });

    socket.send(queryRaw, port, targetIp, (err: Error | null) => {
      if (err && !settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
  });

  // RFC 1035 / RFC 7766: if TC bit (byte 2 bit 1 = 0x02) is set, retry over TCP
  if (udpAnswer.length >= 3 && (udpAnswer[2] & 0x02) !== 0) {
    const tcpAnswer = await queryTcp(host, port, queryRaw, timeoutMs);
    return { answer: tcpAnswer, usedTcpFallback: true };
  }

  return { answer: udpAnswer, usedTcpFallback: false };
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
 * Communicates with the upstream DNS server over DoH (auto-preferring HTTP/3), DoQ/DoT (auto-preferring QUIC), TCP, or DNS Stamps.
 *
 * Automatic Protocol Negotiation & Graceful Downgrade (for standard `https://` and `tls://` URLs):
 * - `https://`: On Cloudflare Workers Edge, `fetch()` automatically prefers HTTP/3 (DoH3) + PQC (`X25519MLKEM768`)
 *   and degrades to HTTP/2 when unsupported. On Node.js Serverfull (where `node:quic` is absent), cleanly degrades to
 *   HTTP/2 (RFC 8484 §5.2) with explicit PQC-first TLS (`X25519MLKEM768` -> `X25519` -> `P-256`).
 * - `tls://`: Uses native QUIC/DoQ when exposed by the runtime (`supportsOutboundQuic()`), otherwise automatically degrades
 *   to DoT (RFC 7858) with PQC-first TLS 1.3 (`X25519MLKEM768` -> `X25519` -> `P-256`).
 *
 * In accordance with RFC 8484 §5.2, HTTP/1.1 negotiation is forbidden for DoH ("Clients and servers MUST NOT negotiate HTTP/1.1 for DoH").
 * If an upstream DoH query fails, the failure details (HTTP status code, status text, upstream body snippet)
 * are raised directly via UpstreamHttpError without silent protocol switching.
 *
 * @param endpoint - Resolved upstream endpoint information.
 * @param queryRaw - Wire-format DNS query packet.
 * @returns Upstream resolution result containing raw answer, latency, and diagnostics.
 */
export async function fetchFromUpstream(
  endpoint: UpstreamEndpointInfo,
  queryRaw: Uint8Array,
  onFetchStart?: () => void,
  forcePqc?: boolean
): Promise<UpstreamTransportResult> {
  const { effectiveUrl, diagMethod, diagTarget } = endpoint;
  const strictPqc = forcePqc ?? isForcePqcEnabled();
  if (!(await isSafeUrlWithDnsCheck(effectiveUrl))) {
    throw new Error("Blocked unsafe upstream URL");
  }
  if (
    strictPqc &&
    !effectiveUrl.startsWith("https://") &&
    !effectiveUrl.startsWith("tls://") &&
    !effectiveUrl.startsWith("dot://")
  ) {
    throw new Error("FORCE_PQC=true requires an encrypted TLS/HTTPS upstream");
  }
  onFetchStart?.();
  const startFetch = Date.now();
  let answer: Uint8Array;

  if (effectiveUrl.startsWith("tls://") || effectiveUrl.startsWith("dot://")) {
    // ── DNS over QUIC / TLS (auto-prefer DoQ if runtime exposes QUIC, degrade to PQC DoT) ──
    const rawHost = effectiveUrl.replace(/^(tls|dot):\/\//, "");
    const { host: dotHost, port: dotPort } = parseHostAndPort(rawHost, 853);
    void supportsOutboundQuic();
    answer = await queryDoT(dotHost, dotPort, queryRaw, 5000, strictPqc);
  } else if (effectiveUrl.startsWith("udp://")) {
    // ── Classic DNS (UDP Socket with automatic TCP fallback on TC=1) ──────
    const rawHost = effectiveUrl.replace(/^udp:\/\//, "");
    const { host: udpHost, port: udpPort } = parseHostAndPort(rawHost, 53);
    const udpRes = await queryUdpWithTcpFallback(udpHost, udpPort, queryRaw, 5000);
    const latency = Date.now() - startFetch;
    return {
      answer: udpRes.answer,
      latency,
      diagMethod: udpRes.usedTcpFallback ? "TCP" : "UDP",
      diagTarget: udpRes.usedTcpFallback ? `tcp://${udpHost}:${udpPort}` : diagTarget
    };
  } else if (
    !effectiveUrl.startsWith("http://") &&
    !effectiveUrl.startsWith("https://")
  ) {
    // ── Classic DNS (TCP Socket) ──────────────────────────────────────────
    const rawHost = effectiveUrl.replace(/^tcp:\/\//, "");
    const { host: tcpHost, port: tcpPort } = parseHostAndPort(rawHost, 53);
    answer = await queryTcp(tcpHost, tcpPort, queryRaw, 5000);
  } else {
    // ── DoH (DNS over HTTPS - RFC 8484) ─────────────────────────────────
    const dohUrl = new URL(effectiveUrl);

    // 1. In Bun >= 1.4.5 or QUIC-enabled Node.js (--experimental-quic), prefer native HTTP/3 (DoH3 + PQC) first
    if (
      effectiveUrl.startsWith("https://") &&
      supportsOutboundHttp3() &&
      !http3SessionPool.isInCooldown(dohUrl.origin, strictPqc)
    ) {
      try {
        const h3Res = await http3SessionPool.request(dohUrl, queryRaw, 5000, strictPqc);
        if (h3Res.status >= 200 && h3Res.status < 300) {
          const latency = Date.now() - startFetch;
          return {
            answer: h3Res.answer,
            latency,
            diagMethod: "H3",
            diagTarget
          };
        }

        throw new UpstreamHttpError(h3Res.status, "HTTP/3 Error", "");
      } catch (h3Err) {
        if (h3Err instanceof UpstreamHttpError) {
          throw h3Err;
        }
        http3SessionPool.markCooldown(dohUrl.origin, strictPqc);
      }
    }

    // 2. HTTP/2 (H2) connection pool fallback (RFC 8484 §5.2) with PQC TLS
    if (isHttp2Supported()) {
      try {
        const h2Res = await http2SessionPool.request(dohUrl, queryRaw, 5000, strictPqc);
        if (h2Res.status >= 200 && h2Res.status < 300) {
          const latency = Date.now() - startFetch;
          return {
            answer: h2Res.answer,
            latency,
            diagMethod: "H2",
            diagTarget
          };
        }

        throw new UpstreamHttpError(h2Res.status, "HTTP/2 Error", "");
      } catch (h2Err) {
        if (h2Err instanceof UpstreamHttpError) {
          throw h2Err;
        }
        // Strict RFC 8484 §5.2: Minimum HTTP version is HTTP/2. Do NOT fall back to HTTP/1.1 fetch.
        const errMsg = h2Err instanceof Error ? h2Err.message : String(h2Err);
        throw new Error(`Upstream DoH requires HTTP/2 or later (RFC 8484 §5.2). HTTP/2 connection failed: ${errMsg}`);
      }
    }

    // 3. Standard fetch (Cloudflare Workers Edge automatically negotiates HTTP/3 + PQC when supported)
    const response = await fetch(effectiveUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        Accept: "application/dns-message",
        "Content-Type": "application/dns-message",
        "User-Agent": getAppUserAgent()
      },
      body: queryRaw,
      signal: AbortSignal.timeout(5000)
    });

    if (!response.ok) {
      const cfRay = response.headers.get("cf-ray") || undefined;
      throw new UpstreamHttpError(response.status, response.statusText, "", cfRay);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredLen = parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredLen) && declaredLen > 65535) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`DNS upstream HTTP response exceeded maximum RFC length (${declaredLen} bytes)`);
      }
    }

    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          totalBytes += value.length;
          if (totalBytes > 65535) {
            await reader.cancel().catch(() => {});
            throw new Error("DNS upstream HTTP response exceeded maximum RFC length (65535 bytes)");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      answer = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        answer.set(chunk, offset);
        offset += chunk.length;
      }
    } else {
      const answerBuffer = await response.arrayBuffer();
      if (answerBuffer.byteLength > 65535) {
        throw new Error(`DNS upstream HTTP response exceeded maximum RFC length (${answerBuffer.byteLength} bytes)`);
      }
      answer = new Uint8Array(answerBuffer);
    }
  }

  const latency = Date.now() - startFetch;
  return { answer, latency, diagMethod, diagTarget };
}

/**
 * Checks whether a failed ResolutionResult already attempted the configured FAIL_OPEN_UPSTREAM.
 * Prevents duplicate round-trips to an upstream that already failed.
 *
 * @param result - ResolutionResult returned by the pipeline.
 * @param env - Environment bindings containing optional FAIL_OPEN_UPSTREAM override.
 * @returns True if diagnostics show the query already targeted FAIL_OPEN_UPSTREAM.
 */
export function hasAlreadyTriedFailOpen(
  result: ResolutionResult | null | undefined,
  env: Partial<Env>
): boolean {
  const failOpenUpstream = env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
  const diagUrl = result?.diagnostics?.upstream_url;
  if (!diagUrl) return false;
  return diagUrl === failOpenUpstream || diagUrl.startsWith(`${failOpenUpstream} (`);
}

/**
 * Dispatches a raw DNS wire-format query directly to FAIL_OPEN_UPSTREAM (bypassing DB/filtering).
 *
 * @param env - Environment bindings containing optional FAIL_OPEN_UPSTREAM override.
 * @param queryRaw - Wire-format DNS query packet.
 * @returns UpstreamTransportResult with raw DNS wire answer.
 */
export async function resolveFailOpenFallback(
  env: Partial<Env>,
  queryRaw: Uint8Array
): Promise<UpstreamTransportResult> {
  const failOpenUpstream = env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
  const endpoint = resolveUpstreamEndpoint(failOpenUpstream);
  return fetchFromUpstream(endpoint, queryRaw, undefined, isForcePqcEnabled(env));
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
