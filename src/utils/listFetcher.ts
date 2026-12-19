import { isSafeUrlWithDnsCheck, safeNodeDnsLookup } from "./validator";
import { getListFetcherUserAgent } from "../constants/version";
import { parseAdGuardLine, AdGuardRuleKind, ParsedAdGuardRule } from "../lib/adguard";
import { isForcePqcEnabled, isNodeRuntime, getPqcTlsOptionsSync } from "./tlsConfig";

const DEFAULT_SEGMENT_BYTES = 4 * 1024 * 1024; // 4 MB HTTP Range slice size
const MAX_SINGLE_LINE_CHARS = 16 * 1024; // 16 KB cap to prevent unbounded single-line buffering
const ORIGINAL_GLOBAL_FETCH = typeof globalThis.fetch === "function" ? globalThis.fetch : null;

/**
 * Performs an HTTP(S) GET request on Node.js / Bun Serverfull runtimes with connect-time
 * `safeNodeDnsLookup` (preventing TOCTOU DNS rebinding SSRF) and explicit PQC TLS options.
 */
async function performPinnedNodeFetch(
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

/** 单个列表的拉取结果 */
export interface FetchListResult {
  /** 成功解析并由回调接收的有效规则总数（本次调用新写入数量） */
  count: number;
  /** 错误信息；成功或分段暂停时为 null */
  error: string | null;
  /** 是否因超出单列表最大字节数或总规则数被截断 */
  truncated: boolean;
  /** 触发截断的具体原因（字节数超限 vs 规则条目上限） */
  truncationReason?: "bytes" | "rules";
  /** 是否因命中单次运行预算而在 EOF 前安全暂停（支持断点续传） */
  partial?: boolean;
  /** 上游是否支持 HTTP Range (206 Partial Content / Accept-Ranges: bytes) */
  supportsRange?: boolean;
  /** Range 断点续传的下一字节偏移量 */
  nextByteOffset?: number;
  /** 到目前为止已扫描到的有效规则总数（含跨分段跳过的规则） */
  totalRulesSeen?: number;
  /** 实际处理字节数 */
  totalBytes?: number;
  /** 注释与元信息行数 (! / #) */
  commentLines?: number;
  /** 忽略的非 DNS / 不支持规则行数 (如元素隐藏 ## 等) */
  unsupportedLines?: number;
  /** 是否命中了 HTTP 304 Not Modified 协商缓存 */
  notModified?: boolean;
  /** 上游返回的最新 ETag */
  etag?: string | null;
  /** 上游返回的最新 Last-Modified（Unix 秒级时间戳整数） */
  lastModified?: number | null;
}

/** 列表拉取的协商缓存与分段续传选项 */
export interface FetchListOptions {
  etag?: string | null;
  lastModified?: number | null;
  /** 从指定的未压缩字节偏移继续拉取（HTTP Range 断点续传） */
  startByteOffset?: number;
  /** 已在前面分段编译过的有效规则数（非 Range 源续传时跳过重复回调） */
  skipRules?: number;
  /** HTTP Range 分段每片目标字节数（默认 4 MB） */
  segmentBytes?: number;
  /** 单次调用最多消费的字节数预算；超出且未到 EOF 时以 partial=true 暂停 */
  maxBytesPerRun?: number;
  /** 单次调用最多新派发给回调的规则数预算；超出且未到 EOF 时以 partial=true 暂停 */
  maxRulesPerRun?: number;
  /** 本次调用前已知的累计已消费字节数 */
  initialTotalBytes?: number;
  /** 若源站资源在续传期间发生变化并从头返回 200 OK，先调用以重置累加器 */
  onReset?: () => void | Promise<void>;
  /** 强制仅允许 HTTPS（结合严格 PQC 策略禁用 http:// 明文拉取与重定向） */
  forcePqc?: boolean;
}

/**
 * 将 RFC 7231 / RFC 2616 HTTP-date 时间文本（如 "Wed, 21 Oct 2015 07:28:00 GMT"）
 * 解析为系统统一规范的 Unix 秒级时间戳整数。解析失败或为空时返回 null。
 */
export function parseHttpDateToUnix(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const parsed = Date.parse(headerVal);
  return isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

/** 回调函数：支持同步返回 void（绝大多数场景），返回 "stop" 可立即中止读取流 */
export type DomainConsumer = (rule: ParsedAdGuardRule) => void | "stop" | Promise<void | "stop">;

/** 瞬态 HTTP 错误状态码，适合自动退避重试 (包含 Cloudflare 525 等边缘错误) */
const TRANSIENT_HTTP_STATUSES = new Set([
  429, // Too Many Requests
  502, // Bad Gateway
  503, // Service Unavailable
  504, // Gateway Timeout
  520, // Cloudflare: Web Server Returned an Unknown Error
  521, // Cloudflare: Web Server Is Down
  522, // Cloudflare: Connection Timed Out
  523, // Cloudflare: Origin Is Unreachable
  524, // Cloudflare: A Timeout Occurred
  525, // Cloudflare: SSL Handshake Failed
  526, // Cloudflare: Invalid SSL Certificate
]);

const MAX_RETRIES = 2; // 最多重试 2 次（共 3 次请求）
const BASE_RETRY_DELAY_MS = 1000; // 基础退避延迟（1s -> 2s）
const MAX_REDIRECTS = 5;

/**
 * 已知因源站 TLS 配置（如启用 TLS 重新协商、握手超时或证书链缺陷）导致 Cloudflare Workers
 * 边缘网络抛出 HTTP 525 (SSL Handshake Failed) 的订阅列表与官方 GitHub 镜像映射表。
 * 当请求源站持续 525 时，透明回退至该源的官方 GitHub 镜像，确保零维护开箱即用。
 */
export const KNOWN_TLS_MIRROR_FALLBACKS: Record<string, string> = {
  "https://big.oisd.nl": "https://raw.githubusercontent.com/sjhgvr/oisd/main/abp_big.txt",
  "https://big.oisd.nl/domainswild2": "https://raw.githubusercontent.com/sjhgvr/oisd/main/domainswild2_big.txt",
  "https://small.oisd.nl": "https://raw.githubusercontent.com/sjhgvr/oisd/main/abp_small.txt",
  "https://small.oisd.nl/domainswild2": "https://raw.githubusercontent.com/sjhgvr/oisd/main/domainswild2_small.txt",
};

interface FetchAttemptOutcome {
  response?: Response;
  finalUrl: string;
  notModified?: boolean;
  rangeNotSatisfiable?: boolean;
  error?: string;
  etag?: string | null;
  lastModified?: number | null;
}

interface ParseLoopState {
  emittedCount: number;
  totalRulesSeen: number;
  commentLines: number;
  unsupportedLines: number;
  skipRemaining: number;
  maxRulesPerRun: number;
  stoppedByConsumer: boolean;
  pausedByRunLimit: boolean;
}

/**
 * 解析 HTTP `Content-Range: bytes start-end/total` 响应头，提取区间终点与资源总长度。
 */
function parseContentRangeHeader(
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
 * 带 SSRF 防护、3xx 安全重定向、525 TLS 镜像回退及瞬态重试的单次 HTTP 请求辅助函数。
 */
async function performSafeFetch(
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

/**
 * 以指针遍历方式扫描单个缓冲行集合并分发解析后的规则。
 */
async function dispatchSingleLine(
  rawLine: string,
  onDomain: DomainConsumer,
  state: ParseLoopState
): Promise<boolean> {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const rule = parseAdGuardLine(line);
  if (!rule) return true;

  if (rule.kind === AdGuardRuleKind.COMMENT) {
    state.commentLines++;
    return true;
  }
  if (rule.kind === AdGuardRuleKind.UNSUPPORTED) {
    state.unsupportedLines++;
    return true;
  }

  if (state.skipRemaining > 0) {
    state.skipRemaining--;
    return true;
  }

  if (state.maxRulesPerRun > 0 && state.emittedCount >= state.maxRulesPerRun) {
    state.pausedByRunLimit = true;
    return false;
  }

  const res = onDomain(rule);
  const verdict = res instanceof Promise ? await res : res;
  state.emittedCount++;
  state.totalRulesSeen++;

  if (verdict === "stop") {
    state.stoppedByConsumer = true;
    return false;
  }
  return true;
}

/**
 * 流式扫描 ReadableStream 文本响应体（适用于普通 HTTP 200 流及回退场景）。
 */
async function consumeFullStreamResponse(
  response: Response,
  url: string,
  maxBytes: number,
  maxBytesPerRun: number,
  onDomain: DomainConsumer,
  state: ParseLoopState
): Promise<FetchListResult> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { count: state.emittedCount, error: "Failed to get stream reader from response", truncated: false };
  }

  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  let buffer = "";
  let totalBytes = 0;
  let truncated = false;
  let truncationReason: "bytes" | "rules" | undefined;
  let paused = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.length === 0) continue;

    totalBytes += value.length;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      truncated = true;
      truncationReason = "bytes";
      break;
    }

    buffer += decoder.decode(value, { stream: true });

    let lineStart = 0;
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf("\n", lineStart)) !== -1) {
      const line = buffer.slice(lineStart, newlineIdx);
      lineStart = newlineIdx + 1;

      const keepGoing = await dispatchSingleLine(line, onDomain, state);
      if (!keepGoing) {
        if (state.pausedByRunLimit) {
          paused = true;
        } else if (state.stoppedByConsumer) {
          truncated = true;
          truncationReason = "rules";
        }
        await reader.cancel().catch(() => {});
        break;
      }
    }

    buffer = lineStart > 0 ? buffer.slice(lineStart) : buffer;
    // Cap buffered partial line length to prevent unbounded memory growth from hostile newline-free streams
    if (buffer.length > MAX_SINGLE_LINE_CHARS) {
      buffer = "";
    }

    if (paused || truncated) {
      break;
    }

    if (maxBytesPerRun > 0 && totalBytes >= maxBytesPerRun) {
      paused = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }

  if (!truncated && !paused && buffer) {
    await dispatchSingleLine(buffer, onDomain, state);
  }

  if (truncated && totalBytes > maxBytes) {
    console.warn(`[Fetcher] List truncated at ${(maxBytes / 1024 / 1024).toFixed(0)} MB: ${url}`);
  }

  return {
    count: state.emittedCount,
    error: null,
    truncated,
    truncationReason,
    partial: paused,
    supportsRange: false,
    nextByteOffset: 0,
    totalRulesSeen: state.totalRulesSeen,
    totalBytes,
    commentLines: state.commentLines,
    unsupportedLines: state.unsupportedLines,
    notModified: false,
    etag: response.headers.get("etag") || null,
    lastModified: parseHttpDateToUnix(response.headers.get("last-modified")),
  };
}

/**
 * 读取 HTTP Range 切片二进制体并在最后一个完整换行符 (`0x0A`) 处安全截断，
 * 确保分片边界不截断行文本或 UTF-8 多字节字符。
 */
async function readBoundedSegmentBytes(
  response: Response,
  remainingGlobalBytes: number
): Promise<{ bytes: Uint8Array; hitByteLimit: boolean; streamError: string | null }> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { bytes: new Uint8Array(0), hitByteLimit: false, streamError: "Empty response stream" };
  }

  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  let hitByteLimit = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      if (totalLen + value.length > remainingGlobalBytes) {
        const take = Math.max(0, remainingGlobalBytes - totalLen);
        if (take > 0) {
          chunks.push(value.subarray(0, take));
          totalLen += take;
        }
        await reader.cancel().catch(() => {});
        hitByteLimit = true;
        break;
      }

      chunks.push(value);
      totalLen += value.length;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const partial = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      partial.set(c, pos);
      pos += c.length;
    }
    return { bytes: partial, hitByteLimit, streamError: msg };
  }

  const combined = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.length;
  }
  return { bytes: combined, hitByteLimit, streamError: null };
}

/**
 * 流式或分段（HTTP Range）拉取单个订阅列表并逐行解析域名。
 *
 * 性能优化与大文件容错机制：
 * 1. 默认流式解码与指针行扫描，保持极低内存占用；
 * 2. 当源站支持 `Accept-Ranges: bytes` 且文件大于分片阈值时，采用 `Range: bytes=start-end`
 *    + `If-Range: etag` 按片拉取，每片独立重试且严格按 `\n` 字节边界对齐；
 * 3. 支持单次运行预算 (`maxBytesPerRun` / `maxRulesPerRun`) 与断点恢复 (`startByteOffset`)，
 *    使超大规则列表可在 Cloudflare Worker 多轮触发中安全完成全量编译。
 *
 * @param url - 订阅列表的 HTTP(S) URL
 * @param maxBytes - 单个列表的字节数上限（软截断，超出后停止读取）
 * @param timeoutMs - 请求超时时间（毫秒）
 * @param onDomain - 当提取出有效域名时的回调函数（支持同步与协作式出让 Promise）
 * @param options - 协商缓存与分段续传配置
 * @returns 解析结果、统计及断点续传信息
 */
export async function fetchListContent(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  onDomain: DomainConsumer,
  options?: FetchListOptions
): Promise<FetchListResult> {
  const deadline = Date.now() + timeoutMs;
  const startByteOffset = Math.max(0, Math.floor(options?.startByteOffset ?? 0));
  const segmentBytes = Math.max(64 * 1024, Math.floor(options?.segmentBytes ?? DEFAULT_SEGMENT_BYTES));
  const maxBytesPerRun = Math.max(0, Math.floor(options?.maxBytesPerRun ?? 0));
  const maxRulesPerRun = Math.max(0, Math.floor(options?.maxRulesPerRun ?? 0));
  const initialTotalBytes = Math.max(0, Math.floor(options?.initialTotalBytes ?? 0));

  const state: ParseLoopState = {
    emittedCount: 0,
    totalRulesSeen: options?.skipRules ? Math.max(0, Math.floor(options.skipRules)) : 0,
    commentLines: 0,
    unsupportedLines: 0,
    skipRemaining: startByteOffset > 0 ? 0 : Math.max(0, Math.floor(options?.skipRules ?? 0)),
    maxRulesPerRun,
    stoppedByConsumer: false,
    pausedByRunLimit: false,
  };

  let activeUrl = url;
  const strictPqc = options?.forcePqc ?? isForcePqcEnabled();
  let currentEtag: string | null = options?.etag ?? null;
  let currentLastModified: number | null = options?.lastModified ?? null;

  // 辅助：执行 HTTP Range 分段循环
  const runRangeSegmentLoop = async (
    initialOffset: number,
    cumulativeBytesStart: number
  ): Promise<FetchListResult> => {
    let offset = initialOffset;
    let cumulativeBytes = cumulativeBytesStart;
    let runBytes = 0;
    let truncated = false;
    let truncationReason: "bytes" | "rules" | undefined;
    let partial = false;
    let segmentsCompleted = 0;
    const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

    while (true) {
      const remainingTotalBytes = maxBytes - cumulativeBytes;
      if (remainingTotalBytes <= 0) {
        truncated = true;
        truncationReason = "bytes";
        break;
      }

      if (maxBytesPerRun > 0 && runBytes >= maxBytesPerRun) {
        partial = true;
        break;
      }

      // 若已完成至少 1 个分段且剩余时间不足以启动下一片，优先保存断点而非丢失前序进度
      if (segmentsCompleted > 0 && deadline - Date.now() < 4000) {
        partial = true;
        break;
      }

      const sliceCap = maxBytesPerRun > 0 ? Math.min(segmentBytes, maxBytesPerRun - runBytes) : segmentBytes;
      const requestSize = Math.max(1, Math.min(sliceCap, remainingTotalBytes));
      const rangeEnd = offset + requestSize - 1;

      const segHeaders: Record<string, string> = {
        "Accept-Encoding": "identity",
        Range: `bytes=${offset}-${rangeEnd}`,
      };
      if (currentEtag) {
        segHeaders["If-Range"] = currentEtag;
      }

      const segOutcome = await performSafeFetch(activeUrl, segHeaders, deadline, undefined, strictPqc);
      activeUrl = segOutcome.finalUrl;

      if (segOutcome.rangeNotSatisfiable) {
        partial = false;
        break;
      }

      if (segOutcome.error || !segOutcome.response) {
        if (segmentsCompleted > 0) {
          console.warn(
            `[Fetcher] Range segment at offset ${offset} failed (${segOutcome.error}); saving partial progress for resume.`
          );
          partial = true;
          break;
        }
        return {
          count: state.emittedCount,
          error: segOutcome.error || "Failed to fetch segment",
          truncated: false,
        };
      }

      const segResp = segOutcome.response;
      currentEtag = segResp.headers.get("etag") || currentEtag;
      currentLastModified = parseHttpDateToUnix(segResp.headers.get("last-modified")) ?? currentLastModified;

      // 源站返回 200 OK：可能资源在续传期间被更新导致 If-Range 不匹配，或不支持 Range
      if (segResp.status === 200) {
        if (offset > 0) {
          console.warn(
            `[Fetcher] Upstream returned HTTP 200 while resuming ${url} at byte ${offset}; restarting cleanly from byte 0.`
          );
          if (options?.onReset) {
            await options.onReset();
          }
          state.emittedCount = 0;
          state.totalRulesSeen = 0;
          state.commentLines = 0;
          state.unsupportedLines = 0;
          state.skipRemaining = 0;
          state.stoppedByConsumer = false;
          state.pausedByRunLimit = false;
        }
        return await consumeFullStreamResponse(
          segResp,
          url,
          maxBytes,
          maxBytesPerRun,
          onDomain,
          state
        );
      }

      const contentRange = parseContentRangeHeader(segResp.headers.get("content-range"));
      const { bytes: rawSegBytes, hitByteLimit, streamError } = await readBoundedSegmentBytes(
        segResp,
        remainingTotalBytes
      );

      if (rawSegBytes.length === 0) {
        if (streamError && segmentsCompleted > 0) {
          partial = true;
        }
        break;
      }

      const remoteEof =
        !hitByteLimit &&
        !streamError &&
        (contentRange?.total !== null && contentRange?.total !== undefined
          ? contentRange.end + 1 >= contentRange.total
          : rawSegBytes.length < requestSize);

      // 非 EOF 时，在最后一个完整 `\n` (`0x0A`) 处切分，下片将从紧邻其后的字节继续
      let consumeEnd = rawSegBytes.length;
      if (!remoteEof) {
        const lastNewlineIdx = rawSegBytes.lastIndexOf(10);
        if (lastNewlineIdx >= 0) {
          consumeEnd = lastNewlineIdx + 1;
        }
      }

      const alignedBytes = rawSegBytes.subarray(0, consumeEnd);
      const text = decoder.decode(alignedBytes, { stream: false });

      let lineStart = 0;
      let newlineIdx: number;
      let stoppedInLines = false;
      let stoppedCharPos = 0;

      while ((newlineIdx = text.indexOf("\n", lineStart)) !== -1) {
        const line = text.slice(lineStart, newlineIdx);
        lineStart = newlineIdx + 1;
        const keepGoing = await dispatchSingleLine(line, onDomain, state);
        if (!keepGoing) {
          if (state.pausedByRunLimit) {
            partial = true;
          } else if (state.stoppedByConsumer) {
            truncated = true;
            truncationReason = "rules";
          }
          stoppedInLines = true;
          stoppedCharPos = state.pausedByRunLimit ? Math.max(0, newlineIdx - line.length) : lineStart;
          break;
        }
      }

      // 仅在真正到达远程 EOF 且未提前停止时，处理末尾无换行符的最后一行
      if (!stoppedInLines && remoteEof && lineStart < text.length) {
        const keepGoing = await dispatchSingleLine(text.slice(lineStart), onDomain, state);
        if (!keepGoing) {
          if (state.pausedByRunLimit) {
            partial = true;
            stoppedCharPos = lineStart;
          } else if (state.stoppedByConsumer) {
            truncated = true;
            truncationReason = "rules";
          }
          stoppedInLines = true;
        }
      }

      const bytesAdvanced = stoppedInLines
        ? new TextEncoder().encode(text.slice(0, stoppedCharPos)).length
        : alignedBytes.length;

      offset += bytesAdvanced;
      cumulativeBytes += bytesAdvanced;
      runBytes += bytesAdvanced;
      segmentsCompleted++;

      if (stoppedInLines) {
        break;
      }
      if (hitByteLimit) {
        truncated = true;
        truncationReason = "bytes";
        break;
      }
      if (streamError) {
        partial = true;
        break;
      }
      if (remoteEof) {
        partial = false;
        break;
      }
    }

    return {
      count: state.emittedCount,
      error: null,
      truncated,
      truncationReason,
      partial,
      supportsRange: true,
      nextByteOffset: partial ? offset : 0,
      totalRulesSeen: state.totalRulesSeen,
      totalBytes: cumulativeBytes,
      commentLines: state.commentLines,
      unsupportedLines: state.unsupportedLines,
      notModified: false,
      etag: currentEtag,
      lastModified: currentLastModified,
    };
  };

  // 若显式指定了 Range 续传偏移，直接进入 Range 分段循环
  if (startByteOffset > 0) {
    return await runRangeSegmentLoop(startByteOffset, initialTotalBytes);
  }

  // 初始请求：附带压缩协商与 304 条件校验头，确保小/中等列表与无 Range 源一次完成
  const initialHeaders: Record<string, string> = {};
  if (options?.etag) {
    initialHeaders["If-None-Match"] = options.etag;
  }
  if (options?.lastModified !== undefined && options?.lastModified !== null) {
    const httpDate =
      typeof options.lastModified === "number"
        ? new Date(options.lastModified * 1000).toUTCString()
        : String(options.lastModified);
    initialHeaders["If-Modified-Since"] = httpDate;
  }

  const initialOutcome = await performSafeFetch(activeUrl, initialHeaders, deadline, undefined, strictPqc);
  activeUrl = initialOutcome.finalUrl;

  if (initialOutcome.notModified) {
    return {
      count: 0,
      error: null,
      truncated: false,
      notModified: true,
      etag: initialOutcome.etag ?? options?.etag ?? null,
      lastModified: initialOutcome.lastModified ?? options?.lastModified ?? null,
    };
  }

  if (initialOutcome.error || !initialOutcome.response) {
    return {
      count: 0,
      error: initialOutcome.error || "Failed to fetch list",
      truncated: false,
    };
  }

  const response = initialOutcome.response;
  currentEtag = response.headers.get("etag") || null;
  currentLastModified = parseHttpDateToUnix(response.headers.get("last-modified"));

  const acceptRanges = response.headers.get("accept-ranges")?.toLowerCase() === "bytes";
  const contentLengthRaw = response.headers.get("content-length");
  const contentLength = contentLengthRaw ? parseInt(contentLengthRaw, 10) : NaN;
  const hasKnownLength = Number.isFinite(contentLength) && contentLength > 0;

  // 若源站明确声明超过上限：若支持 Range 则走分段抓取直至安全边界，否则快速拒绝
  if (hasKnownLength && contentLength > maxBytes) {
    if (acceptRanges) {
      await response.body?.cancel().catch(() => {});
      return await runRangeSegmentLoop(0, 0);
    }
    await response.body?.cancel().catch(() => {});
    return {
      count: 0,
      error: `List too large (${(contentLength / 1024 / 1024).toFixed(2)} MB), limit is ${(maxBytes / 1024 / 1024).toFixed(0)} MB`,
      truncated: true,
      truncationReason: "bytes",
    };
  }

  // 若源站支持 Range，且体积大于单片尺寸或处于分段预算模式，切换至 HTTP Range 分段抓取提升断点容错性
  const contentEncoding = response.headers.get("content-encoding");
  const hasPerRunBudget = maxBytesPerRun > 0 || maxRulesPerRun > 0;
  const shouldSegmentViaRange =
    acceptRanges &&
    (hasPerRunBudget || (!contentEncoding && hasKnownLength && contentLength > segmentBytes));

  if (shouldSegmentViaRange) {
    await response.body?.cancel().catch(() => {});
    return await runRangeSegmentLoop(0, 0);
  }

  return await consumeFullStreamResponse(
    response,
    url,
    maxBytes,
    maxBytesPerRun,
    onDomain,
    state
  );
}
