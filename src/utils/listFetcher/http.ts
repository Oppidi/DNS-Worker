import { isSafeUrlWithDnsCheck, safeNodeDnsLookup } from "../validator";
import { getListFetcherUserAgent } from "../../constants/version";
import { isNodeRuntime, getPqcTlsOptionsSync } from "../tlsConfig";
import {
  BASE_RETRY_DELAY_MS,
  KNOWN_TLS_MIRROR_FALLBACKS,
  MAX_REDIRECTS,
  MAX_RETRIES,
  TRANSIENT_HTTP_STATUSES,
  type FetchAttemptOutcome,
} from "./types";

const ORIGINAL_GLOBAL_FETCH = typeof globalThis.fetch === "function" ? globalThis.fetch : null;

/**
 * 将 RFC 7231 / RFC 2616 HTTP-date 时间文本（如 "Wed, 21 Oct 2015 07:28:00 GMT"）
 * 解析为系统统一规范的 Unix 秒级时间戳整数。解析失败或为空时返回 null。
 */
export function parseHttpDateToUnix(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const parsed = Date.parse(headerVal);
  return isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

/**
 * 解析 HTTP `Content-Range: bytes start-end/total` 响应头，提取区间终点与资源总长度。
 */
export function parseContentRangeHeader(
  headerVal: string | null
): { start: number; end: number; total: number | null } | null {
  if (!headerVal) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerVal.trim());
  if (!match) return null;
  const start = parseInt(match[1], 10);
  const end = parseInt(match[2], 10);
  const total = match[3] === "*" ? null : parseInt(match[3], 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end, total: total !== null && Number.isFinite(total) ? total : null };
}

/**
 * Performs an HTTP(S) GET request on Node.js / Bun Serverfull runtimes with connect-time
 * `safeNodeDnsLookup` (preventing TOCTOU DNS rebinding SSRF) and explicit PQC TLS options.
 */
export async function performPinnedNodeFetch(
  targetUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  forcePqc: boolean
): Promise<Response> {
  const parsed = new URL(targetUrl);
  const isHttps = parsed.protocol === "https:";
  if (forcePqc && !isHttps) {
    throw new Error("FORCE_PQC=true forbids plaintext http:// list sync");
  }

  const mod = isHttps ? await import("node:https") : await import("node:http");
  const tlsMod = isHttps ? await import("node:tls") : null;
  const zlibMod = await import("node:zlib");
  const streamMod = await import("node:stream");
  const netMod = await import("node:net");

  const pqcOpts = tlsMod ? getPqcTlsOptionsSync(tlsMod, forcePqc) : {};

  return new Promise<Response>((resolve, reject) => {
    const reqOpts: Record<string, unknown> = {
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
      port: parsed.port ? parseInt(parsed.port, 10) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers,
      timeout: Math.max(1000, timeoutMs),
      lookup: safeNodeDnsLookup,
      ...(isHttps
        ? {
            servername: netMod.isIP(parsed.hostname.replace(/^\[|\]$/g, ""))
              ? undefined
              : parsed.hostname,
            ...pqcOpts,
          }
        : {}),
    };

    const req = mod.request(reqOpts, (res) => {
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else {
          respHeaders.set(k, v);
        }
      }

      const status = res.statusCode ?? 200;
      const statusText = res.statusMessage ?? "";

      // Skip body decoding for 204/304/3xx redirect responses
      if (status === 204 || status === 304 || (status >= 300 && status < 400)) {
        res.resume();
        resolve(new Response(null, { status, statusText, headers: respHeaders }));
        return;
      }

      const encoding = (res.headers["content-encoding"] || "").toLowerCase().trim();
      let bodyStream: NodeJS.ReadableStream = res;
      if (encoding === "gzip") {
        bodyStream = res.pipe(zlibMod.createGunzip());
      } else if (encoding === "deflate") {
        bodyStream = res.pipe(zlibMod.createInflate());
      } else if (encoding === "br" && typeof zlibMod.createBrotliDecompress === "function") {
        bodyStream = res.pipe(zlibMod.createBrotliDecompress());
      }

      const webStream = streamMod.Readable.toWeb(bodyStream as any) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(webStream, { status, statusText, headers: respHeaders }));
    });

    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", (err) => {
      reject(err);
    });
    req.end();
  });
}

/**
 * 带 SSRF 防护、3xx 安全重定向、525 TLS 镜像回退及瞬态重试的单次 HTTP 请求辅助函数。
 */
export async function performSafeFetch(
  initialUrl: string,
  extraHeaders: Record<string, string>,
  deadline: number,
  allowstatuses?: Set<number>,
  forcePqc: boolean = false
): Promise<FetchAttemptOutcome> {
  let activeUrl = initialUrl;
  let lastError: string | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const backoffMs = BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1);
      if (deadline - Date.now() <= backoffMs + 1000) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    let currentUrl = activeUrl;
    let redirectCount = 0;

    try {
      let response: Response;
      while (true) {
        if (forcePqc && !currentUrl.toLowerCase().startsWith("https://")) {
          return {
            finalUrl: currentUrl,
            error: "FORCE_PQC=true forbids plaintext http:// list sync; HTTPS with PQC TLS is required.",
          };
        }
        if (!(await isSafeUrlWithDnsCheck(currentUrl))) {
          return {
            finalUrl: currentUrl,
            error: "Invalid list URL. Private networks, localhosts, and internal domains are not allowed.",
          };
        }

        const remainingTimeout = deadline - Date.now();
        if (remainingTimeout <= 0) {
          return { finalUrl: currentUrl, error: "Request timed out" };
        }

        const requestHeaders: Record<string, string> = {
          "User-Agent": getListFetcherUserAgent(),
          Accept: "text/plain, text/*, */*",
          "Accept-Encoding": "gzip, deflate, br",
          ...extraHeaders,
        };

        const usePinnedNode =
          isNodeRuntime() &&
          ORIGINAL_GLOBAL_FETCH !== null &&
          globalThis.fetch === ORIGINAL_GLOBAL_FETCH;

        response = usePinnedNode
          ? await performPinnedNodeFetch(currentUrl, requestHeaders, remainingTimeout, forcePqc)
          : await fetch(currentUrl, {
              redirect: "manual",
              signal: AbortSignal.timeout(remainingTimeout),
              headers: requestHeaders,
            });

        if (response.status === 304) {
          return {
            finalUrl: currentUrl,
            notModified: true,
            etag: response.headers.get("etag") || null,
            lastModified: parseHttpDateToUnix(response.headers.get("last-modified")),
          };
        }

        if (response.status === 416) {
          return {
            finalUrl: currentUrl,
            rangeNotSatisfiable: true,
            etag: response.headers.get("etag") || null,
            lastModified: parseHttpDateToUnix(response.headers.get("last-modified")),
          };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location) {
            return {
              finalUrl: currentUrl,
              error: `Redirect status ${response.status} without Location header`,
            };
          }
          redirectCount++;
          if (redirectCount > MAX_REDIRECTS) {
            return {
              finalUrl: currentUrl,
              error: `Too many redirects (max ${MAX_REDIRECTS})`,
            };
          }
          try {
            const nextUrl = new URL(location, currentUrl).toString();
            const nextProto = new URL(nextUrl).protocol;
            if (forcePqc && nextProto !== "https:") {
              return {
                finalUrl: currentUrl,
                error: `FORCE_PQC=true forbids plaintext HTTP redirect during list sync: ${nextProto}`,
              };
            }
            if (nextProto !== "http:" && nextProto !== "https:") {
              return {
                finalUrl: currentUrl,
                error: `Invalid redirect protocol: ${nextProto}`,
              };
            }
            currentUrl = nextUrl;
            continue;
          } catch {
            return {
              finalUrl: currentUrl,
              error: `Invalid redirect location: ${location}`,
            };
          }
        }

        break;
      }

      if (!response.ok && !allowstatuses?.has(response.status)) {
        if (response.status === 525) {
          const normalized = currentUrl.replace(/\/+$/, "").toLowerCase();
          const fallback = KNOWN_TLS_MIRROR_FALLBACKS[normalized];
          if (fallback && currentUrl !== fallback) {
            console.warn(
              `[Fetcher] Origin ${currentUrl} failed with HTTP 525 (TLS renegotiation). Falling back to official mirror: ${fallback}`
            );
            activeUrl = fallback;
            continue;
          }
        }

        const statusText = response.statusText || (response.status === 525 ? "SSL Handshake Failed" : "<none>");
        lastError = `HTTP error! Status: ${response.status} ${statusText}`;

        if (TRANSIENT_HTTP_STATUSES.has(response.status) && attempt < MAX_RETRIES && deadline - Date.now() > 2000) {
          console.warn(
            `[Fetcher] Transient HTTP ${response.status} for ${initialUrl}. Retrying attempt ${attempt + 1}/${MAX_RETRIES}...`
          );
          continue;
        }
        return { finalUrl: currentUrl, error: lastError };
      }

      return { finalUrl: currentUrl, response };
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
      const normalized = currentUrl.replace(/\/+$/, "").toLowerCase();
      const fallback = KNOWN_TLS_MIRROR_FALLBACKS[normalized];
      if (fallback && currentUrl !== fallback) {
        console.warn(
          `[Fetcher] Connection error for ${currentUrl} (${lastError}). Falling back to official mirror: ${fallback}`
        );
        activeUrl = fallback;
        continue;
      }
      if (attempt < MAX_RETRIES && deadline - Date.now() > 2000) {
        console.warn(
          `[Fetcher] Transient network error for ${initialUrl}: ${lastError}. Retrying attempt ${attempt + 1}/${MAX_RETRIES}...`
        );
        continue;
      }
      return { finalUrl: currentUrl, error: lastError };
    }
  }

  return { finalUrl: activeUrl, error: lastError || "Failed to fetch list after retries" };
}
