import { Env, ExecutionContext } from "../../types";
import { BloomFilter } from "../bloom";
import { pipelineCache } from "../../pipeline/cache";
import { ProfileModel } from "../../models/profile";
import { ListModel } from "../../models/list";
import { ProfileBloomModel } from "../../models/profileBloom";
import { ListBloomModel } from "../../models/listBloom";
import { AdguardRulesModel } from "../../models/adguardRules";
import { AdGuardPayload } from "../../lib/adguard/types";

/**
 * 汇总并合并所有已启用列表的 Bloom Filter 与 AdGuard 扩展规则，并原子更新为 Profile 的 active 状态。
 * 
 * 性能优化：依次单独加载每个列表的 Bloom Filter 在内存中进行按位或合并，
 * 并将所有 AdGuard 扩展规则（例外、重写、正则池）汇总存入 profile_adguard_rules。
 */
export async function combineAndPromote(
  profileId: string,
  listModel: ListModel,
  listBloomModel: ListBloomModel,
  profileBloomModel: ProfileBloomModel,
  profileModel: ProfileModel,
  ctx: ExecutionContext,
  now: number,
  maxDomains: number,
  falsePositiveRate: number,
  env?: Env
): Promise<void> {
  const lists = await listModel.getLists(profileId);
  const activeLists = lists.filter((l) => !!l.enabled);

  // 后台合并时不合并重复项：按 URL 对启用的列表进行去重，避免重复加载相同全局 Bloom 与规则
  const seenUrls = new Set<string>();
  const uniqueActiveLists: typeof activeLists = [];
  for (const l of activeLists) {
    const canonical = ListModel.normalizeUrl(l.url);
    if (!seenUrls.has(canonical)) {
      seenUrls.add(canonical);
      uniqueActiveLists.push(l);
    }
  }

  const adguardRulesModel = env?.DB ? new AdguardRulesModel(env.DB) : null;

  if (uniqueActiveLists.length === 0) {
    // 若没有已同步的列表，清空 profile_blooms、profile_exact_blooms 与 profile_adguard_rules
    const clearOps: Promise<unknown>[] = [
      profileBloomModel.clearProfileBlooms(profileId),
    ];
    if (adguardRulesModel) {
      clearOps.push(adguardRulesModel.clearProfileRules(profileId));
    }
    if (typeof profileBloomModel.clearProfileExactBlooms === "function") {
      clearOps.push(profileBloomModel.clearProfileExactBlooms(profileId));
    }
    await Promise.all(clearOps);
  } else if (uniqueActiveLists.length === 1) {
    // 性能优化：单列表短路晋升 (Single-List Direct Promotion)
    // 根据列表是否包含 `||` 子域规则，分别晋升至 subdomain Bloom 或 exact-only Bloom
    const single = uniqueActiveLists[0];
    const [buf, listRules] = await Promise.all([
      listBloomModel.getListBloom(single.url),
      adguardRulesModel ? adguardRulesModel.getListRules(single.url) : Promise.resolve(null)
    ]);

    const expected = BloomFilter.create(maxDomains, falsePositiveRate);
    let promotionBuf = buf;
    if (promotionBuf) {
      try {
        const parsed = BloomFilter.fromUint8Array(new Uint8Array(promotionBuf));
        if (parsed.getHashes() !== expected.getHashes()) {
          console.warn(
            `[Sync] Hash count mismatch for single list ${single.url} (got k=${parsed.getHashes()}; expected k=${expected.getHashes()}). Invalidating cache for re-sync.`
          );
          if (typeof listModel.invalidateGlobalListCache === "function") {
            await listModel.invalidateGlobalListCache(single.url);
          }
          promotionBuf = null;
        }
      } catch {
        promotionBuf = null;
      }
    }

    const isExactOnly = listRules?.hasSubdomainRules === false;
    const saveOps: Promise<any>[] = [];
    if (isExactOnly && typeof profileBloomModel.upsertProfileExactBloom === "function") {
      saveOps.push(profileBloomModel.clearProfileBlooms(profileId));
      saveOps.push(
        promotionBuf
          ? profileBloomModel.upsertProfileExactBloom(profileId, promotionBuf, now)
          : profileBloomModel.clearProfileExactBlooms(profileId)
      );
    } else {
      if (typeof profileBloomModel.clearProfileExactBlooms === "function") {
        saveOps.push(profileBloomModel.clearProfileExactBlooms(profileId));
      }
      saveOps.push(
        promotionBuf
          ? profileBloomModel.upsertProfileBloom(profileId, promotionBuf, now)
          : profileBloomModel.clearProfileBlooms(profileId)
      );
    }
    if (adguardRulesModel) {
      const payload: AdGuardPayload = listRules
        ? {
            ...listRules,
            hasSubdomainRules: listRules.hasSubdomainRules ?? true,
          }
        : { exceptions: [], rewrites: {}, patterns: [], hasSubdomainRules: true };
      saveOps.push(adguardRulesModel.upsertProfileRules(profileId, payload, now));
    }
    await Promise.all(saveOps);
  } else {
    // 分别合并「含 || 子域规则的列表」与「纯精确域名列表」，
    // 避免纯精确超大列表（如 NRD 7d.txt）挤爆共享容量并触发多余的 ||parent 探测放大假阳性
    const mergedSubdomain = BloomFilter.create(maxDomains, falsePositiveRate);
    const mergedExact = BloomFilter.create(maxDomains, falsePositiveRate);
    let hasMergedSubdomain = false;
    let hasMergedExact = false;

    const mergedAdguard: AdGuardPayload = {
      hasSubdomainRules: false,
      exceptions: [],
      rewrites: {},
      patterns: []
    };
    const maxRegexRules = Number(env?.MAX_REGEX_RULES) || 1000;
    const maxExceptions = Number(env?.MAX_ADGUARD_EXCEPTIONS) || 50000;
    const maxRewrites = Number(env?.MAX_ADGUARD_REWRITES) || 50000;
    const seenExceptions = new Set<string>();
    let mergedRewriteCount = 0;

    for (const list of uniqueActiveLists) {
      try {
        // 先读取该列表的扩展规则以判定其是否包含 || 子域规则
        const listRules = adguardRulesModel ? await adguardRulesModel.getListRules(list.url) : null;
        const isExactOnly = listRules?.hasSubdomainRules === false;

        // 1. Bloom Filter 按类别分别合并
        const buf = await listBloomModel.getListBloom(list.url);
        if (buf) {
          const filter = BloomFilter.fromUint8Array(new Uint8Array(buf));
          const target = isExactOnly ? mergedExact : mergedSubdomain;
          if (filter.getHashes() !== target.getHashes()) {
            console.warn(
              `[Sync] Hash count mismatch for list ${list.url} (got k=${filter.getHashes()}; expected k=${target.getHashes()}). Invalidating cache for re-sync.`
            );
            if (typeof listModel.invalidateGlobalListCache === "function") {
              await listModel.invalidateGlobalListCache(list.url);
            }
          } else if (filter.getSize() !== target.getSize()) {
            // Healthy dynamically sized per-list Bloom (matching hash count k, smaller m_i).
            // Never invalidate its metadata cache; Filter Ensemble probes heterogeneous (m_i, k) directly.
          } else {
            target.merge(filter);
            if (isExactOnly) {
              hasMergedExact = true;
            } else {
              hasMergedSubdomain = true;
            }
          }
        }

        // 2. AdGuard 扩展规则合并
        if (listRules) {
          if (listRules.hasSubdomainRules !== false) {
            mergedAdguard.hasSubdomainRules = true;
          }
          if (Array.isArray(listRules.exceptions)) {
            for (const exc of listRules.exceptions) {
              if (mergedAdguard.exceptions.length >= maxExceptions) break;
              const key = `${exc.domain}:${exc.includeSubdomains ? 1 : 0}`;
              if (!seenExceptions.has(key)) {
                seenExceptions.add(key);
                mergedAdguard.exceptions.push(exc);
              }
            }
          }
          if (listRules.rewrites && typeof listRules.rewrites === "object") {
            for (const [domain, action] of Object.entries(listRules.rewrites)) {
              if (mergedRewriteCount >= maxRewrites) break;
              if (!Object.prototype.hasOwnProperty.call(mergedAdguard.rewrites, domain)) {
                mergedRewriteCount++;
              }
              mergedAdguard.rewrites[domain] = action;
            }
          }
          if (Array.isArray(listRules.patterns)) {
            for (const pat of listRules.patterns) {
              if (mergedAdguard.patterns.length < maxRegexRules) {
                mergedAdguard.patterns.push(pat);
              }
            }
          }
        }
      } catch (err) {
        console.error(`[Sync] Failed to load/merge rules for list #${list.id}:`, err);
      }
    }

    const persistOps: Promise<any>[] = [];
    if (hasMergedSubdomain) {
      persistOps.push(
        profileBloomModel.upsertProfileBloom(profileId, mergedSubdomain.toUint8Array().buffer as ArrayBuffer, now)
      );
    } else {
      persistOps.push(profileBloomModel.clearProfileBlooms(profileId));
    }

    if (typeof profileBloomModel.upsertProfileExactBloom === "function") {
      if (hasMergedExact) {
        persistOps.push(
          profileBloomModel.upsertProfileExactBloom(profileId, mergedExact.toUint8Array().buffer as ArrayBuffer, now)
        );
      } else {
        persistOps.push(profileBloomModel.clearProfileExactBlooms(profileId));
      }
    }

    if (adguardRulesModel) {
      persistOps.push(adguardRulesModel.upsertProfileRules(profileId, mergedAdguard, now));
    }
    await Promise.all(persistOps);
  }

  // 二次确认更新 Profile 主表的时间戳（即使前置步骤已防范性地写入过）
  await profileModel.updateListUpdatedAt(profileId, now);

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(pipelineCache.clear(profileId, true, env));
  }
}
