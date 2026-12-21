import type { ParsedAdGuardRule } from "../../lib/adguard";

export const DEFAULT_SEGMENT_BYTES = 4 * 1024 * 1024; // 4 MB HTTP Range slice size
export const MAX_SINGLE_LINE_CHARS = 16 * 1024; // 16 KB cap to prevent unbounded single-line buffering

/** 瞬态 HTTP 错误状态码，适合自动退避重试 (包含 Cloudflare 525 等边缘错误) */
export const TRANSIENT_HTTP_STATUSES = new Set([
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

export const MAX_RETRIES = 2; // 最多重试 2 次（共 3 次请求）
export const BASE_RETRY_DELAY_MS = 1000; // 基础退避延迟（1s -> 2s）
export const MAX_REDIRECTS = 5;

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

/** 回调函数：支持同步返回 void（绝大多数场景），返回 "stop" 可立即中止读取流 */
export type DomainConsumer = (rule: ParsedAdGuardRule) => void | "stop" | Promise<void | "stop">;

export interface FetchAttemptOutcome {
  response?: Response;
  finalUrl: string;
  notModified?: boolean;
  rangeNotSatisfiable?: boolean;
  error?: string;
  etag?: string | null;
  lastModified?: number | null;
}

export interface ParseLoopState {
  emittedCount: number;
  totalRulesSeen: number;
  commentLines: number;
  unsupportedLines: number;
  skipRemaining: number;
  maxRulesPerRun: number;
  stoppedByConsumer: boolean;
  pausedByRunLimit: boolean;
}
