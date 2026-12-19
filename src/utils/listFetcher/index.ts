import { isForcePqcEnabled } from "../tlsConfig";
import { parseContentRangeHeader, parseHttpDateToUnix, performSafeFetch } from "./http";
import { consumeFullStreamResponse, dispatchSingleLine, readBoundedSegmentBytes } from "./parser";
import {
  DEFAULT_SEGMENT_BYTES,
  KNOWN_TLS_MIRROR_FALLBACKS,
  type DomainConsumer,
  type FetchListOptions,
  type FetchListResult,
  type ParseLoopState,
} from "./types";

export { KNOWN_TLS_MIRROR_FALLBACKS, parseHttpDateToUnix };
export type { DomainConsumer, FetchListOptions, FetchListResult };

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
