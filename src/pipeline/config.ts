import { Context, ProfileSettings, Rule } from "../types";
import { ProfileModel } from "../models/profile";
import { RuleModel } from "../models/rule";
import { ListModel } from "../models/list";
import { ListBloomModel } from "../models/listBloom";
import { ProfileBloomModel } from "../models/profileBloom";
import { AdguardRulesModel } from "../models/adguardRules";
import { BloomFilter } from "../utils/bloom";
import { extractListFilename } from "../utils/listLabel";
import { cacheUtils } from "../utils/cache";
import {
  configCache,
  bloomMemoryMap,
  exactBloomMemoryMap,
  listBloomMemoryMap,
  adguardMemoryMap,
  PROFILE_CACHE_KEY_PREFIX,
  LIST_BLOOM_CACHE_KEY_PREFIX,
  type ListEnsembleMeta
} from "./cache";
import { DEFAULT_FAIL_OPEN_UPSTREAM } from "../constants/presets";
import { AdGuardProfileEngine } from "../lib/adguard";
import type { FilterEnsembleEntry } from "./filter";

export interface LoadedPipelineConfig {
  settings: ProfileSettings;
  rules: Rule[];
  bloom?: BloomFilter;
  exactBloom?: BloomFilter;
  ensemble?: FilterEnsembleEntry[];
  adguard?: AdGuardProfileEngine;
  exactListUrls?: string[];
  subdomainListUrls?: string[];
}

/**
 * Loads per-list Bloom filters for a profile's Filter Ensemble using the global URL-keyed
 * L1 cache (`listBloomMemoryMap`), falling back to L2 Cache API and D1 `global_list_blooms`.
 * Entries are sorted smallest-first to probe compact lists before large ones.
 */
async function loadFilterEnsemble(
  listMeta: readonly ListEnsembleMeta[],
  context: Context,
  cache: Cache | null,
  bloomMemTtl: number
): Promise<{ entries: FilterEnsembleEntry[]; loadedFromDb: boolean; failed: boolean }> {
  const { env, ctx } = context;
  const nowMs = Date.now();
  const entries: FilterEnsembleEntry[] = [];
  let loadedFromDb = false;
  let failed = false;
  let listBloomModel: ListBloomModel | null = null;

  await Promise.all(
    listMeta.map(async (meta) => {
      const memHit = listBloomMemoryMap.get(meta.url);
      if (memHit && nowMs - memHit.ts < bloomMemTtl) {
        entries.push({
          url: meta.url,
          label: meta.label,
          bloom: memHit.bloom,
          hasSubdomainRules: meta.hasSubdomainRules,
        });
        return;
      }

      const l2Url = cacheUtils.generateCacheUrl(`${LIST_BLOOM_CACHE_KEY_PREFIX}:${meta.url}`);
      let filter: BloomFilter | null = null;

      if (cache) {
        try {
          const cachedRes = await cache.match(l2Url);
          if (cachedRes) {
            const buf = await cachedRes.arrayBuffer();
            filter = BloomFilter.fromUint8Array(new Uint8Array(buf));
          }
        } catch {
          // Non-critical L2 read failure; continue to D1 fallback
        }
      }

      if (!filter && env.DB) {
        try {
          if (!listBloomModel) {
            listBloomModel = new ListBloomModel(env.DB);
          }
          const dbBuf = await listBloomModel.getListBloom(meta.url);
          if (dbBuf) {
            loadedFromDb = true;
            filter = BloomFilter.fromUint8Array(new Uint8Array(dbBuf));
            if (cache) {
              ctx.waitUntil(
                cache.put(
                  l2Url,
                  new Response(dbBuf, {
                    headers: {
                      "Content-Type": "application/octet-stream",
                      "Cache-Control": "public, max-age=86400",
                    },
                  })
                )
              );
            }
          }
        } catch (err) {
          failed = true;
          console.warn(`[Config] Failed to load global bloom for ${meta.label}:`, err);
        }
      }

      if (filter) {
        listBloomMemoryMap.set(meta.url, { bloom: filter, ts: Date.now() });
        entries.push({
          url: meta.url,
          label: meta.label,
          bloom: filter,
          hasSubdomainRules: meta.hasSubdomainRules,
        });
      }
    })
  );

  entries.sort((a, b) => a.bloom.getSize() - b.bloom.getSize());
  return { entries, loadedFromDb, failed };
}

/**
 * Checks whether every list Bloom filter referenced by `listMeta` is currently warm in L1 memory.
 */
function getWarmEnsembleFromMemory(
  listMeta: readonly ListEnsembleMeta[],
  nowMs: number,
  bloomMemTtl: number
): FilterEnsembleEntry[] | null {
  const entries: FilterEnsembleEntry[] = [];
  for (let i = 0; i < listMeta.length; i++) {
    const meta = listMeta[i];
    const memHit = listBloomMemoryMap.get(meta.url);
    if (!memHit || nowMs - memHit.ts >= bloomMemTtl) {
      return null;
    }
    entries.push({
      url: meta.url,
      label: meta.label,
      bloom: memHit.bloom,
      hasSubdomainRules: meta.hasSubdomainRules,
    });
  }
  entries.sort((a, b) => a.bloom.getSize() - b.bloom.getSize());
  return entries;
}

export const pipelineConfig = {
  async load(context: Context, track: (name: string) => void): Promise<LoadedPipelineConfig | null> {
    const { profileId, env, ctx } = context;

    // Fast-path: Default profile or emergency fail-open recovery after DB lookup failure
    if (profileId === 'default' || context.isEmergencyFallback) {
      const failOpenUpstream = env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
      const defaultSettings: ProfileSettings = {
        upstream: [failOpenUpstream],
        default_policy: "ALLOW",
        log_retention_days: 0,
        ecs: { enabled: true, use_client_ip: true }
      };
      return { settings: defaultSettings, rules: [], bloom: undefined, exactBloom: undefined, adguard: undefined };
    }

    // 1. 检查 L1 Memory (Isolate Global)
    const inMem = bloomMemoryMap.get(profileId);
    const inMemExact = exactBloomMemoryMap.get(profileId);
    const inMemAdguard = adguardMemoryMap.get(profileId);
    const cachedConfig = configCache.get(profileId);
    
    const nowMs = Date.now();
    const bloomMemTtl = Number(env.BLOOM_MEM_TTL) || 600000;
    const configuredMemTtl = Number(env.CONFIG_MEM_TTL) || 300000;
    const configMemTtl = Number.isFinite(configuredMemTtl) && configuredMemTtl > 0
      ? configuredMemTtl
      : 300000;
    if (cachedConfig && (nowMs - (cachedConfig.timestamp || 0) < configMemTtl)) {
      const hasEnsembleMeta = Array.isArray(cachedConfig.listEnsemble) && cachedConfig.listEnsemble.length > 0;
      if (hasEnsembleMeta) {
        const warmEnsemble = getWarmEnsembleFromMemory(cachedConfig.listEnsemble!, nowMs, bloomMemTtl);
        if (warmEnsemble) {
          let validAdguard = inMemAdguard?.engine;
          if (!validAdguard && cachedConfig.adguard) {
            validAdguard = new AdGuardProfileEngine(cachedConfig.adguard);
            adguardMemoryMap.set(profileId, { engine: validAdguard, ts: nowMs });
          }
          track('load_config_l1_mem');
          return { ...cachedConfig, ensemble: warmEnsemble, adguard: validAdguard };
        }
      } else {
        const validBloom = (inMem && nowMs - inMem.ts < bloomMemTtl) ? inMem.bloom : undefined;
        const validExactBloom = (inMemExact && nowMs - inMemExact.ts < bloomMemTtl) ? inMemExact.bloom : undefined;
        // 若该配置标记包含任一 Bloom，但内存中对应 Bloom 已过期缺失，继续向下恢复
        if ((!cachedConfig.hasBloom || validBloom) && (!cachedConfig.hasExactBloom || validExactBloom)) {
          let validAdguard = inMemAdguard?.engine;
          if (!validAdguard && cachedConfig.adguard) {
            validAdguard = new AdGuardProfileEngine(cachedConfig.adguard);
            adguardMemoryMap.set(profileId, { engine: validAdguard, ts: nowMs });
          }
          track('load_config_l1_mem');
          return { ...cachedConfig, bloom: validBloom, exactBloom: validExactBloom, adguard: validAdguard };
        }
      }
    }

    // 2. 检查 L2 Cache API
    const cache = typeof caches !== "undefined" ? (caches as any).default : null;
    const profileCacheKey = `${PROFILE_CACHE_KEY_PREFIX}:${profileId}`;
    const bloomInternalUrl = cacheUtils.generateCacheUrl(`bloom-bin:${profileId}`);
    const exactBloomInternalUrl = cacheUtils.generateCacheUrl(`bloom-exact-bin:${profileId}`);
    
    let apiCached = cache ? await cacheUtils.get<any>(cache, profileCacheKey) : null;
    let bloom: BloomFilter | undefined;
    let exactBloom: BloomFilter | undefined;
    let adguardEngine: AdGuardProfileEngine | undefined;

    if (apiCached) {
      track('load_config_l2_cache');
      const hasCachedEnsemble = Array.isArray(apiCached.listEnsemble) && apiCached.listEnsemble.length > 0;
      if (hasCachedEnsemble) {
        const ensembleResult = await loadFilterEnsemble(apiCached.listEnsemble, context, cache, bloomMemTtl);
        if (ensembleResult.loadedFromDb) {
          track('load_bloom_d1_fallback');
        }
        if (inMemAdguard) {
          adguardEngine = inMemAdguard.engine;
        } else if (apiCached.adguard) {
          adguardEngine = new AdGuardProfileEngine(apiCached.adguard);
          adguardMemoryMap.set(profileId, { engine: adguardEngine, ts: Date.now() });
        }
        configCache.set(profileId, { ...apiCached, timestamp: Date.now() });
        return { ...apiCached, ensemble: ensembleResult.entries, adguard: adguardEngine };
      }

      if (inMem && Date.now() - inMem.ts < bloomMemTtl) {
        bloom = inMem.bloom;
      } else if (cache) {
        try {
          const bloomRes = await cache.match(bloomInternalUrl);
          if (bloomRes) {
            track('load_bloom_l2_cache');
            const buffer = await bloomRes.arrayBuffer();
            bloom = BloomFilter.fromUint8Array(new Uint8Array(buffer));
            bloomMemoryMap.set(profileId, { bloom, ts: Date.now() });
          }
        } catch {
          // Non-critical bloom cache read error
        }
      }

      if (inMemExact && Date.now() - inMemExact.ts < bloomMemTtl) {
        exactBloom = inMemExact.bloom;
      } else if (cache && apiCached.hasExactBloom) {
        try {
          const exactRes = await cache.match(exactBloomInternalUrl);
          if (exactRes) {
            const buffer = await exactRes.arrayBuffer();
            exactBloom = BloomFilter.fromUint8Array(new Uint8Array(buffer));
            exactBloomMemoryMap.set(profileId, { bloom: exactBloom, ts: Date.now() });
          }
        } catch {
          // Non-critical exact bloom cache read error
        }
      }

      // 防御回退：若 L2 缓存指示存在 Bloom 规则，但在内存及 Cache API 中均未命中，从 D1 回退拉取
      if (apiCached.hasBloom && !bloom && env.DB) {
        try {
          const bloomModel = new ProfileBloomModel(env.DB);
          const buffer = await bloomModel.getProfileBloom(profileId);
          if (buffer) {
            track('load_bloom_d1_fallback');
            bloom = BloomFilter.fromUint8Array(new Uint8Array(buffer));
            bloomMemoryMap.set(profileId, { bloom, ts: Date.now() });
            if (cache) {
              const bloomRes = new Response(buffer, {
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Cache-Control": "public, max-age=86400",
                  "Cache-Tag": `bloom-${profileId}`
                }
              });
              ctx.waitUntil(cache.put(bloomInternalUrl, bloomRes));
            }
          }
        } catch (e) {
          console.error(`[Config] D1 Bloom fallback fetch failed for profile ${profileId}:`, e);
        }
      }

      if (apiCached.hasExactBloom && !exactBloom && env.DB) {
        try {
          const bloomModel = new ProfileBloomModel(env.DB);
          const buffer = await bloomModel.getProfileExactBloom(profileId);
          if (buffer) {
            exactBloom = BloomFilter.fromUint8Array(new Uint8Array(buffer));
            exactBloomMemoryMap.set(profileId, { bloom: exactBloom, ts: Date.now() });
            if (cache) {
              const exactRes = new Response(buffer, {
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Cache-Control": "public, max-age=86400",
                  "Cache-Tag": `bloom-${profileId}`
                }
              });
              ctx.waitUntil(cache.put(exactBloomInternalUrl, exactRes));
            }
          }
        } catch (e) {
          console.error(`[Config] D1 Exact Bloom fallback fetch failed for profile ${profileId}:`, e);
        }
      }

      if (inMemAdguard) {
        adguardEngine = inMemAdguard.engine;
      } else if (apiCached.adguard) {
        adguardEngine = new AdGuardProfileEngine(apiCached.adguard);
        adguardMemoryMap.set(profileId, { engine: adguardEngine, ts: Date.now() });
      }
      
      configCache.set(profileId, { ...apiCached, timestamp: Date.now() });
      return { ...apiCached, bloom, exactBloom, adguard: adguardEngine };
    }

    // 3. 回退到 D1 (带 Fail-Open 降级保护)
    try {
      const profileModel = new ProfileModel(env.DB);
      const ruleModel = new RuleModel(env.DB);
      const bloomModel = new ProfileBloomModel(env.DB);
      const adguardModel = new AdguardRulesModel(env.DB);
      const hasExactStore = typeof (env.DB as unknown as { verifyExactRuleHit?: unknown })?.verifyExactRuleHit === 'function';

      // 并发从 D1 读取配置、规则、订阅列表元数据及 AdGuard 扩展规则
      let bloomLoadFailed = false;
      let exactBloomLoadFailed = false;
      let adguardLoadFailed = false;
      const [profile, rules, adguardPayload, listsMeta] = await Promise.all([
        profileModel.getById(profileId),
        ruleModel.getRules(profileId),
        adguardModel.getProfileRules(profileId).catch((e) => {
          adguardLoadFailed = true;
          console.error("[Config] D1 AdGuard rules loading failed:", e);
          return null;
        }),
        new ListModel(env.DB).getLists(profileId).catch(() => [])
      ]);

      if (!profile) {
        if (cachedConfig) {
          console.warn(`[Config] Profile ${profileId} not in D1, using stale memory config.`);
          return { ...cachedConfig, bloom: inMem?.bloom, exactBloom: inMemExact?.bloom, adguard: inMemAdguard?.engine };
        }
        console.warn(`[Config] Profile ${profileId} not found in DB. Serving emergency fail-open fallback.`);
        const failOpenUpstream = env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
        const fallbackSettings: ProfileSettings = {
          upstream: [failOpenUpstream],
          default_policy: "ALLOW",
          log_retention_days: 0,
          ecs: { enabled: true, use_client_ip: true }
        };
        return { settings: fallbackSettings, rules: [], bloom: undefined, exactBloom: undefined, adguard: undefined };
      }

      const settings = JSON.parse(profile.settings);

      // Build deduplicated Filter Ensemble metadata (filename-only attribution, arbitrary per-list dims)
      const ensembleMeta: ListEnsembleMeta[] = [];
      const seenCanonicalUrls = new Set<string>();
      const exactUrlSet = new Set<string>();
      const subdomainUrlSet = new Set<string>();
      if (Array.isArray(listsMeta)) {
        for (const item of listsMeta) {
          if (!item?.enabled || typeof item.url !== "string") continue;
          const canonical = ListModel.normalizeUrl(item.url);
          if (seenCanonicalUrls.has(canonical)) continue;
          seenCanonicalUrls.add(canonical);
          const hasSubdomainRules =
            typeof item.metadata?.subdomain_rules === "number"
              ? item.metadata.subdomain_rules > 0
              : true;
          ensembleMeta.push({
            url: canonical,
            label: extractListFilename(canonical),
            hasSubdomainRules,
          });
          if (hasSubdomainRules) {
            subdomainUrlSet.add(canonical);
          } else {
            exactUrlSet.add(canonical);
          }
        }
      }

      let ensemble: FilterEnsembleEntry[] | undefined;
      let ensembleLoadFailed = false;
      let buffer: ArrayBuffer | null = null;
      let exactBuffer: ArrayBuffer | null = null;

      if (ensembleMeta.length > 0) {
        const ensembleResult = await loadFilterEnsemble(ensembleMeta, context, cache, bloomMemTtl);
        ensembleLoadFailed = ensembleResult.failed;
        if (ensembleResult.entries.length > 0) {
          ensemble = ensembleResult.entries;
          if (ensembleResult.loadedFromDb) {
            track('load_bloom_l3_d1');
          }
        }
      }

      // Legacy fallback: only read merged profile_blooms / profile_exact_blooms when no per-list Bloom loaded
      if (!ensemble || ensemble.length === 0) {
        const [legacyBuf, legacyExactBuf] = await Promise.all([
          bloomModel.getProfileBloom(profileId).catch((e) => {
            bloomLoadFailed = true;
            console.error("[Config] D1 Bloom loading failed:", e);
            return null;
          }),
          bloomModel.getProfileExactBloom(profileId).catch((e) => {
            // Table may not exist yet before migration 0086 runs on external DBs
            exactBloomLoadFailed = true;
            console.warn("[Config] D1 Exact Bloom loading warning:", e);
            return null;
          }),
        ]);
        buffer = legacyBuf;
        exactBuffer = legacyExactBuf;
      }

      // 处理子域布隆过滤器并写入 L2 Cache API (legacy fallback only)
      if (buffer) {
        track('load_bloom_l3_d1');
        const uint8 = new Uint8Array(buffer);
        bloom = BloomFilter.fromUint8Array(uint8);

        if (cache) {
          ctx.waitUntil(cache.put(bloomInternalUrl, new Response(uint8, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Cache-Control': 'public, max-age=604800',
              'Cache-Tag': `bloom-${profileId}`
            }
          })));
        }
      }

      if (exactBuffer) {
        const exactUint8 = new Uint8Array(exactBuffer);
        exactBloom = BloomFilter.fromUint8Array(exactUint8);

        if (cache) {
          ctx.waitUntil(cache.put(exactBloomInternalUrl, new Response(exactUint8, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Cache-Control': 'public, max-age=604800',
              'Cache-Tag': `bloom-${profileId}`
            }
          })));
        }
      }

      if (adguardPayload) {
        adguardEngine = new AdGuardProfileEngine(adguardPayload);
        adguardMemoryMap.set(profileId, { engine: adguardEngine, ts: Date.now() });
      }

      const activeEnsembleMeta =
        ensemble && ensemble.length > 0
          ? ensemble.map(({ url, label, hasSubdomainRules }) => ({ url, label, hasSubdomainRules }))
          : undefined;

      const config = {
        settings,
        rules,
        adguard: adguardPayload,
        hasBloom: Boolean(buffer),
        hasExactBloom: Boolean(exactBuffer),
        listEnsemble: activeEnsembleMeta,
        exactListUrls: hasExactStore ? Array.from(exactUrlSet) : undefined,
        subdomainListUrls: hasExactStore ? Array.from(subdomainUrlSet) : undefined,
      };
      if (bloom) bloomMemoryMap.set(profileId, { bloom, ts: Date.now() });
      if (exactBloom) exactBloomMemoryMap.set(profileId, { bloom: exactBloom, ts: Date.now() });

      // Never poison L1/L2 caches with partial config if Bloom or AdGuard D1 reads failed
      if (!bloomLoadFailed && !exactBloomLoadFailed && !ensembleLoadFailed && !adguardLoadFailed) {
        configCache.set(profileId, { ...config, timestamp: Date.now() });
        if (cache) {
          ctx.waitUntil(cacheUtils.set(cache, profileCacheKey, config, 86400, [`profile-${profileId}`]));
          if (buffer) {
            const bloomRes = new Response(buffer, {
              headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": "public, max-age=86400",
                "Cache-Tag": `bloom-${profileId}`
              }
            });
            ctx.waitUntil(cache.put(bloomInternalUrl, bloomRes));
          }
          if (exactBuffer) {
            const exactRes = new Response(exactBuffer, {
              headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": "public, max-age=86400",
                "Cache-Tag": `bloom-${profileId}`
              }
            });
            ctx.waitUntil(cache.put(exactBloomInternalUrl, exactRes));
          }
        }
      }
      
      track('load_config_full_sync');
      return { ...config, bloom, exactBloom, ensemble, adguard: adguardEngine };
    } catch (e: any) {
      console.warn(`[Config] D1 profile fetch failed for ${profileId}:`, e?.message || e);
      
      // 容灾模式 1: Stale-While-Error (使用过期的 L1 缓存)
      if (cachedConfig) {
        console.warn(`[Config] Serving stale config from memory for profile ${profileId}`);
        return { ...cachedConfig, bloom: inMem?.bloom, exactBloom: inMemExact?.bloom, adguard: inMemAdguard?.engine };
      }

      // 容灾模式 2: Emergency Safe Default Fallback
      console.warn(`[Config] Serving emergency fail-open safe fallback for profile ${profileId}`);
      const failOpenUpstream = env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
      const fallbackSettings: ProfileSettings = {
        upstream: [failOpenUpstream],
        default_policy: "ALLOW",
        log_retention_days: 0,
        ecs: { enabled: true, use_client_ip: true }
      };
      return { settings: fallbackSettings, rules: [], bloom: undefined, exactBloom: undefined, adguard: undefined };
    }
  }
};
