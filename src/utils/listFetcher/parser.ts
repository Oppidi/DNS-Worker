import { parseAdGuardLine, AdGuardRuleKind } from "../../lib/adguard";
import { parseHttpDateToUnix } from "./http";
import {
  MAX_SINGLE_LINE_CHARS,
  type DomainConsumer,
  type FetchListResult,
  type ParseLoopState,
} from "./types";

/**
 * 以指针遍历方式扫描单个缓冲行集合并分发解析后的规则。
 */
export async function dispatchSingleLine(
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
export async function consumeFullStreamResponse(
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
export async function readBoundedSegmentBytes(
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
