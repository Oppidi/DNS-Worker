import { Env, ProfileSettings, Rule } from "../types";
import { BloomFilter } from "../utils/bloom";
import { cacheUtils } from "../utils/cache";
import { zeroizeBuffer } from "../utils/memory";
import { AdGuardProfileEngine, AdGuardPayload } from "../lib/adguard";
import { detectServerfullMode } from "../router/runtimeConfig";
import { parseEdns0 } from "../utils/dns/edns";

export interface DnsCacheEntry {
  profileId: string;
  answer: Uint8Array;
  ttl: number;
  action: "PASS";
  reason?: string;
  expiresAt: number;
}

export interface ListEnsembleMeta {
  url: string;
  label: string;
  hasSubdomainRules: boolean;
}

export interface ConfigCacheEntry {
  settings: ProfileSettings;
  rules: Rule[];
  timestamp: number;
  adguard?: AdGuardPayload | null;
  hasBloom?: boolean;
  hasExactBloom?: boolean;
  listEnsemble?: ListEnsembleMeta[];
  exactListUrls?: string[];
  subdomainListUrls?: string[];
}

/**
 * 高性能、零依赖的容量受限 Map (LRU 淘汰策略)。
 * 利用 JavaScript Map 保证的“按插入顺序迭代”特性，在 O(1) 复杂度内自动淘汰最旧的数据。
 */
export class SizeCappedMap<K, V> extends Map<K, V> {
  constructor(
    private maxEntries: number,
    private readonly onEvict?: (value: V) => void
  ) {
    super();
  }

  /**
   * 动态调整容量上限。若缩容，主动淘汰超出配额的最旧记录。
   */
  setMaxEntries(max: number): void {
    this.maxEntries = Math.max(1, max);
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) {
        this.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  /**
   * 获取当前最大容量。
   */
  getMaxEntries(): number {
    return this.maxEntries;
  }

  override delete(key: K): boolean {
    const existing = super.get(key);
    const removed = super.delete(key);
    if (removed && existing !== undefined) {
      this.onEvict?.(existing);
    }
    return removed;
  }

  override clear(): void {
    if (this.onEvict) {
      for (const value of super.values()) {
        this.onEvict(value);
      }
    }
    super.clear();
  }

  override set(key: K, value: V): this {
    const previous = super.get(key);
    // 若键不存在且即将超出容量，淘汰最旧的记录 (第一项)
    if (previous === undefined && this.size >= this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) {
        this.delete(oldestKey);
      }
    } else if (previous !== undefined && previous !== value) {
      this.onEvict?.(previous);
    }
    // 重新更新插入顺序，使其作为最近活跃项移到链表末尾
    super.delete(key);
    super.set(key, value);
    return this;
  }
}

// --- L1 Memory Cache (Isolate 全局，容量硬性限制) ---
// 布隆过滤器占用较大（5M @ p=0.0001 约 ~12MB），限制最多缓存 2 个 Profile，内存硬顶约 ~24MB
export const bloomMemoryMap = new SizeCappedMap<string, { bloom: BloomFilter; ts: number }>(2);

// 纯精确域名列表合并后的独立布隆过滤器缓存（避免与 || 子域列表互相污染）
export const exactBloomMemoryMap = new SizeCappedMap<string, { bloom: BloomFilter; ts: number }>(2);

/**
 * Global URL-keyed L1 Bloom filter cache shared across all profiles subscribing to the same list.
 * Enables heterogeneous dynamic per-list Bloom dimensions without per-profile duplication.
 */
export const listBloomMemoryMap = new SizeCappedMap<string, { bloom: BloomFilter; ts: number }>(16);

/**
 * Negative-cache cooldown map for lists / legacy blobs that failed deserialization due to an
 * unsupported BLMZ format version (e.g., v2 blobs awaiting v3 rebuild), preventing every DNS
 * query from synchronously re-reading multi-MB BLOBs from SQLite and stalling the event loop.
 */
export const unsupportedBloomCooldownMap = new SizeCappedMap<string, number>(256);

export const UNSUPPORTED_BLOOM_COOLDOWN_MS = 300_000;

export const LIST_BLOOM_CACHE_KEY_PREFIX = "list-bloom-bin";

type ListBloomInvalidatePublisher = (canonicalUrl: string) => void;
let listBloomInvalidatePublisher: ListBloomInvalidatePublisher | null = null;

/**
 * Registers an IPC publisher to broadcast global per-list Bloom evictions across cluster workers.
 */
export function registerListBloomInvalidatePublisher(
  publisher: ListBloomInvalidatePublisher | null
): void {
  listBloomInvalidatePublisher = publisher;
}

/**
 * Evicts a compiled per-list Bloom filter from L1 memory and optionally L2 Cache API
 * and peer cluster workers.
 *
 * @param url - Canonical or raw external blocklist URL.
 * @param propagate - Whether to broadcast invalidation to cluster peers (default: true).
 * @param clearL2 - Whether to delete the local Cache API binary entry (default: true).
 */
export async function invalidateListBloomCache(
  url: string,
  propagate: boolean = true,
  clearL2: boolean = true
): Promise<void> {
  const canonicalUrl = url.trim().replace(/\/+$/, "");
  if (!canonicalUrl) return;
  listBloomMemoryMap.delete(canonicalUrl);
  unsupportedBloomCooldownMap.delete(canonicalUrl);
  if (propagate) {
    listBloomInvalidatePublisher?.(canonicalUrl);
  }
  if (clearL2) {
    try {
      if (typeof caches !== "undefined" && caches && (caches as { default?: Cache }).default) {
        await cacheUtils.delete(
          (caches as { default: Cache }).default,
          `${LIST_BLOOM_CACHE_KEY_PREFIX}:${canonicalUrl}`
        );
      }
    } catch {}
  }
}

// 基础配置体积较小，允许缓存 200 个 Profile
export const configCache = new SizeCappedMap<string, ConfigCacheEntry>(200);

// AdGuard 扩展规则引擎内存缓存 (L1 内存缓存，限制最多 20 个 Profile)
export const adguardMemoryMap = new SizeCappedMap<string, { engine: AdGuardProfileEngine; ts: number }>(20);

/** 默认 DNS 缓存容量为 20,000 (20k) 条，统一适用于 Serverless 与 Serverfull 模式 */
export const DEFAULT_DNS_CACHE_SIZE = 20000;

/** Maximum Worker RAM dwell time (5 minutes) for cached DNS answers to minimize plaintext query residency. */
export const MAX_DNS_CACHE_TTL_SEC = 300;

// DNS 缓存默认容量 20k；淘汰或失效时立即清零响应报文缓冲区，键名采用摘要避免明文域名驻留 Map Key
export const dnsCache = new SizeCappedMap<string, DnsCacheEntry>(
  DEFAULT_DNS_CACHE_SIZE,
  (entry) => zeroizeBuffer(entry.answer)
);

let lastDnsSweepAt = 0;

const CACHE_KEY_TEXT_ENCODER = new TextEncoder();

let cacheKeyIsolateSalt: string | null = null;

/**
 * Lazily generates an isolate-ephemeral 128-bit random salt inside request/handler scope
 * so cached DNS domain digests cannot be precomputed offline while complying with Cloudflare
 * Workers' restriction against `crypto.getRandomValues()` in top-level module scope.
 */
function getCacheKeyIsolateSalt(): string {
  if (cacheKeyIsolateSalt !== null) return cacheKeyIsolateSalt;
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  cacheKeyIsolateSalt = Array.from(saltBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return cacheKeyIsolateSalt;
}

interface NodeCryptoBuiltin {
  createHash: (algorithm: string) => {
    update: (data: Uint8Array) => {
      digest: (encoding: "hex") => string;
    };
  };
}

let cachedNodeCrypto: NodeCryptoBuiltin | null | undefined;

function getNodeCryptoSync(): NodeCryptoBuiltin | null {
  if (cachedNodeCrypto !== undefined) return cachedNodeCrypto;
  try {
    const proc = typeof process !== "undefined"
      ? (process as unknown as { getBuiltinModule?: (name: string) => unknown })
      : null;
    const mod = proc?.getBuiltinModule?.("node:crypto") as NodeCryptoBuiltin | undefined;
    cachedNodeCrypto = mod && typeof mod.createHash === "function" ? mod : null;
  } catch {
    cachedNodeCrypto = null;
  }
  return cachedNodeCrypto;
}

/**
 * Extracts a cache isolation suffix covering DNS Checking-Disabled (CD),
 * Authentic-Data (AD), EDNS0 presence, DNSSEC-OK (DO) flag, and normalized client IP (/24 or /48) ECS bucket.
 */
export function buildDnsQueryVariantKey(request: Request, queryRaw: Uint8Array): string {
  const edns = parseEdns0(queryRaw);
  const cdFlag = edns.checkingDisabled ? "cd1" : "cd0";
  const adFlag = edns.authenticData ? "ad1" : "ad0";
  const doFlag = edns.dnssecOk ? "do1" : "do0";
  const ednsFlag = edns.hasOpt ? "edns1" : "edns0";
  const clientIp = (request.headers.get("CF-Connecting-IP") || "").trim();
  let ecsBucket = "";
  if (clientIp.includes(".")) {
    const parts = clientIp.split(".");
    if (parts.length === 4) ecsBucket = `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  } else if (clientIp.includes(":")) {
    const parts = clientIp.split(":").slice(0, 3);
    if (parts.length > 0) ecsBucket = `${parts.join(":")}::/48`;
  }
  return `${cdFlag}:${adFlag}:${doFlag}:${ednsFlag}:${ecsBucket}`;
}

/**
 * Synchronously computes an opaque SHA-256 hex digest key when `node:crypto` is available
 * (Node.js / Bun Serverfull), eliminating async WebCrypto IPC overhead on the hot path.
 * Returns `null` on edge runtimes where only WebCrypto (`crypto.subtle`) is available.
 *
 * @param profileId - Active profile identifier.
 * @param domain - Queried domain name.
 * @param recordType - DNS record type.
 * @param variantKey - Optional CD/EDNS0/ECS isolation key suffix.
 * @returns SHA-256 hex key or `null` when synchronous crypto is unavailable.
 */
export function computeDnsCacheKeySync(
  profileId: string,
  domain: string,
  recordType: string,
  variantKey: string = ""
): string | null {
  const nodeCrypto = getNodeCryptoSync();
  if (!nodeCrypto) return null;

  const raw = CACHE_KEY_TEXT_ENCODER.encode(
    `${getCacheKeyIsolateSalt()}\0${profileId}\0${domain.toLowerCase()}\0${recordType}\0${variantKey}`
  );
  try {
    return nodeCrypto.createHash("sha256").update(raw).digest("hex");
  } finally {
    zeroizeBuffer(raw);
  }
}

/**
 * Computes an opaque salted SHA-256 digest key for the Worker in-memory DNS cache so
 * plaintext queried domain names are not retained as enumerable Map keys.
 */
export async function computeDnsCacheKey(
  profileId: string,
  domain: string,
  recordType: string,
  variantKey: string = ""
): Promise<string> {
  const syncDigest = computeDnsCacheKeySync(profileId, domain, recordType, variantKey);
  if (syncDigest !== null) return syncDigest;

  const raw = CACHE_KEY_TEXT_ENCODER.encode(
    `${getCacheKeyIsolateSalt()}\0${profileId}\0${domain.toLowerCase()}\0${recordType}\0${variantKey}`
  );
  try {
    const digest = await crypto.subtle.digest("SHA-256", raw);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  } finally {
    zeroizeBuffer(raw);
  }
}

/**
 * Sweeps expired DNS cache entries from Worker memory and zeroes their answer buffers.
 */
export function sweepExpiredDnsCache(now: number = Date.now()): void {
  for (const [key, entry] of dnsCache.entries()) {
    if (!entry || now >= entry.expiresAt) {
      dnsCache.delete(key);
    }
  }
  lastDnsSweepAt = now;
}

/**
 * Retrieves an unexpired cached DNS entry, immediately deleting and scrubbing if expired.
 */
export function getCachedDnsEntry(cacheKey: string, now: number = Date.now()): DnsCacheEntry | null {
  const entry = dnsCache.get(cacheKey);
  if (!entry) return null;
  if (now >= entry.expiresAt || !(entry.answer instanceof Uint8Array)) {
    dnsCache.delete(cacheKey);
    return null;
  }
  return entry;
}

/**
 * Stores a DNS answer in Worker memory with bounded TTL and periodic expired-entry sweeping.
 */
export function setCachedDnsEntry(cacheKey: string, entry: DnsCacheEntry, now: number = Date.now()): void {
  if (now - lastDnsSweepAt >= 30_000) {
    sweepExpiredDnsCache(now);
  }
  dnsCache.set(cacheKey, {
    ...entry,
    answer: new Uint8Array(entry.answer),
  });
}

/**
 * 动态同步 DNS 缓存容量与运行时缓存上限。支持在 Serverless (Cloudflare Workers) 与 Serverfull (Node.js/Bun) 模式下统一生效。
 *
 * @param env 包含可选 DNS_CACHE_SIZE / BLOOM_CACHE_SIZE 配置项的环境变量集合
 */
export function syncDnsCacheSize(env?: Env): void {
  const configured = env?.DNS_CACHE_SIZE ?? (typeof process !== "undefined" ? process.env?.DNS_CACHE_SIZE : undefined);
  if (configured !== undefined && configured !== null && configured !== "") {
    const parsed = typeof configured === "number" ? configured : parseInt(String(configured), 10);
    if (!isNaN(parsed) && parsed > 0 && parsed !== dnsCache.getMaxEntries()) {
      dnsCache.setMaxEntries(parsed);
    }
  }

  const isServerfull = env ? detectServerfullMode(env) : false;
  const configuredBloom = env?.BLOOM_CACHE_SIZE ?? env?.SERVERFULL_BLOOM_CACHE_SIZE;
  let targetBloomMax = isServerfull ? 32 : 3;
  if (configuredBloom !== undefined && configuredBloom !== null && configuredBloom !== "") {
    const parsedBloom = typeof configuredBloom === "number" ? configuredBloom : parseInt(String(configuredBloom), 10);
    if (!isNaN(parsedBloom) && parsedBloom > 0) {
      targetBloomMax = parsedBloom;
    }
  }
  if (bloomMemoryMap.getMaxEntries() !== targetBloomMax) {
    bloomMemoryMap.setMaxEntries(targetBloomMax);
  }

  const targetListBloomMax = isServerfull
    ? Math.max(64, targetBloomMax * 2)
    : Math.max(16, targetBloomMax);
  if (listBloomMemoryMap.getMaxEntries() !== targetListBloomMax) {
    listBloomMemoryMap.setMaxEntries(targetListBloomMax);
  }

  const targetConfigMax = isServerfull ? 500 : 200;
  if (configCache.getMaxEntries() !== targetConfigMax) {
    configCache.setMaxEntries(targetConfigMax);
  }
}

// Profile Key 到 Profile 元数据映射缓存 (L1 内存缓存，限制最多 500 个 Key)
export const profileKeyMemoryMap = new SizeCappedMap<string, { data: any; ts: number }>(500);

type ProfileKeyInvalidatePublisher = (profileKey: string) => void;
let profileKeyInvalidatePublisher: ProfileKeyInvalidatePublisher | null = null;

/**
 * Registers an IPC publisher to broadcast profile key cache invalidations across cluster workers.
 */
export function registerProfileKeyInvalidatePublisher(
  publisher: ProfileKeyInvalidatePublisher | null
): void {
  profileKeyInvalidatePublisher = publisher;
}

/**
 * Evicts a profile key / access point token from local L1 memory and notifies peer cluster workers.
 */
export function invalidateProfileKeyCache(profileKey: string, propagate = true): void {
  if (!profileKey) return;
  profileKeyMemoryMap.delete(profileKey);
  if (propagate) {
    profileKeyInvalidatePublisher?.(profileKey);
  }
}

// 默认 Profile 元数据内存缓存 (L1 内存缓存，5 分钟 TTL，防范 UDP DNS 高频穿透)
export let defaultProfileMemoryCache: { data: any; ts: number } | null = null;
export function setDefaultProfileMemoryCache(entry: { data: any; ts: number } | null): void {
  defaultProfileMemoryCache = entry;
}

/**
 * 通过 Cloudflare Zone Cache Purge API 全球按 Tag 主动失效缓存。
 * 需配置 CF_ZONE_ID 与 CF_PURGE_TOKEN (具备 Zone -> Cache Purge 权限)。
 * 若未配置或调用失败，仅记录日志，不阻断主业务流程。
 */
async function purgeTags(env: Env, tags: string[]): Promise<void> {
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_PURGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tags }),
    });
    if (!res.ok) {
      const errorText = await res.text();
      console.error(`[Cache] Global cache purge failed (HTTP ${res.status}):`, errorText);
    }
  } catch (e: any) {
    console.error("[Cache] Global cache purge error:", e?.message || e);
  }
}

export const PROFILE_CACHE_KEY_PREFIX = "profile_v9";

export const pipelineCache = {
  /**
   * 清理指定 Profile 的各级缓存。
   * 包含 L1 内存缓存、L2 本地数据中心 Cache API，以及 (若配置了 env) L2 全球边缘节点 Cache-Tag 失效。
   *
   * 签名支持多种重载形式，确保向后完全兼容：
   * - clear(profileId)
   * - clear(profileId, clearBloom)
   * - clear(profileId, env)
   * - clear(profileId, clearBloom, env)
   * - clear(profileId, env, clearBloom)
   */
  async clear(
    profileId: string,
    clearBloomOrEnv: boolean | Env = true,
    envOrClearBloom?: Env | boolean
  ): Promise<void> {
    let clearBloom = true;
    let targetEnv: Env | undefined;

    if (typeof clearBloomOrEnv === "boolean") {
      clearBloom = clearBloomOrEnv;
      if (envOrClearBloom && typeof envOrClearBloom === "object") {
        targetEnv = envOrClearBloom as Env;
      }
    } else if (clearBloomOrEnv && typeof clearBloomOrEnv === "object") {
      targetEnv = clearBloomOrEnv as Env;
      if (typeof envOrClearBloom === "boolean") {
        clearBloom = envOrClearBloom;
      }
    }

    // 清理 L1 (内存)
    await clearLocalProfileCache(profileId, clearBloom, false);

    if (profileCacheInvalidatePublisher) {
      profileCacheInvalidatePublisher(profileId, clearBloom);
    }
    
    // 清理 L2 (本地数据中心 Cache API)
    try {
      if (typeof caches !== "undefined" && caches && (caches as any).default) {
        const cache = (caches as any).default;
        const tasks: Promise<any>[] = [
          cacheUtils.delete(cache, `${PROFILE_CACHE_KEY_PREFIX}:${profileId}`),
          cacheUtils.delete(cache, `profile_v8:${profileId}`),
          cacheUtils.delete(cache, `profile_v7:${profileId}`),
          cacheUtils.delete(cache, `profile_v6:${profileId}`)
        ];
        if (clearBloom) {
          tasks.push(cacheUtils.delete(cache, `bloom-bin:${profileId}`));
          tasks.push(cacheUtils.delete(cache, `bloom-exact-bin:${profileId}`));
          // 防御性清理旧版硬编码 URL
          tasks.push(cache.delete(`https://dns-worker.local/bloom-bin/${profileId}`));
        }
        await Promise.all(tasks);
      }
    } catch (e) {
      console.error("Failed to clear cache API:", e);
    }

    // 清理 L2 全球边缘节点 (Cloudflare Zone Cache Purge by Tag)
    if (targetEnv && targetEnv.CF_ZONE_ID && targetEnv.CF_PURGE_TOKEN) {
      const tags = [`profile-${profileId}`];
      if (clearBloom) {
        tags.push(`bloom-${profileId}`);
      }
      await purgeTags(targetEnv, tags);
    }
  }
};

type ProfileCacheInvalidatePublisher = (profileId: string, clearBloom: boolean) => void;
let profileCacheInvalidatePublisher: ProfileCacheInvalidatePublisher | null = null;

/**
 * Registers a cluster IPC publisher to propagate profile/settings/rule cache evictions across workers.
 */
export function registerProfileCacheInvalidatePublisher(publisher: ProfileCacheInvalidatePublisher): void {
  profileCacheInvalidatePublisher = publisher;
}

/**
 * Clears L1 and local L2 MemoryCache entries for a profile without broadcasting back over IPC.
 */
export async function clearLocalProfileCache(
  profileId: string,
  clearBloom: boolean = true,
  clearL2: boolean = true
): Promise<void> {
  configCache.delete(profileId);
  adguardMemoryMap.delete(profileId);
  if (clearBloom) {
    bloomMemoryMap.delete(profileId);
    exactBloomMemoryMap.delete(profileId);
    unsupportedBloomCooldownMap.delete(`profile:${profileId}:sub`);
    unsupportedBloomCooldownMap.delete(`profile:${profileId}:exact`);
  }
  profileKeyMemoryMap.clear();
  defaultProfileMemoryCache = null;
  for (const [key, entry] of dnsCache.entries()) {
    if (entry.profileId === profileId || key.startsWith(`${profileId}:`)) {
      dnsCache.delete(key);
    }
  }
  if (clearL2) {
    try {
      if (typeof caches !== "undefined" && caches && (caches as any).default) {
        const cache = (caches as any).default;
        const tasks: Promise<any>[] = [
          cacheUtils.delete(cache, `${PROFILE_CACHE_KEY_PREFIX}:${profileId}`),
          cacheUtils.delete(cache, `profile_v8:${profileId}`),
          cacheUtils.delete(cache, `profile_v7:${profileId}`),
          cacheUtils.delete(cache, `profile_v6:${profileId}`)
        ];
        if (clearBloom) {
          tasks.push(cacheUtils.delete(cache, `bloom-bin:${profileId}`));
          tasks.push(cacheUtils.delete(cache, `bloom-exact-bin:${profileId}`));
        }
        await Promise.all(tasks);
      }
    } catch {}
  }
}
