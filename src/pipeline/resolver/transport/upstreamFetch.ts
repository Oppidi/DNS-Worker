import { http2SessionPool, isHttp2Supported } from "../../../utils/http2Client";
import { http3SessionPool } from "../../../utils/http3Client";
import { supportsOutboundQuic, supportsOutboundHttp3, isForcePqcEnabled } from "../../../utils/tlsConfig";
import { getAppUserAgent } from "../../../constants/version";
import { DEFAULT_FAIL_OPEN_UPSTREAM } from "../../../constants/presets";
import { Env, ResolutionResult } from "../../../types";
import { isSafeUrlWithDnsCheck } from "../../../utils/validator";
import { UpstreamHttpError, UpstreamTransportResult } from "../types";
import { UpstreamEndpointInfo, parseHostAndPort, resolveUpstreamEndpoint } from "./endpoint";
import { queryDoT, queryTcp, queryUdpWithTcpFallback } from "./classicSockets";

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

        if (h2Res.status === 0) {
          throw new Error("HTTP/2 stream ended without valid response status");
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
