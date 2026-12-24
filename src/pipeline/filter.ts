/**
 * @file filter.ts
 * @description Multi-tier DNS filtering pipeline combining local custom rules,
 * AdGuard exceptions, DNS rewrites, dual-state Bloom filter, and complex regex patterns.
 */

import { Context, DNSQuery, ResolutionResult, ProfileSettings, Rule } from "../types";
import { DNSFilter } from "../lib/filtering";
import { BloomFilter } from "../utils/bloom";
import { AdGuardProfileEngine } from "../lib/adguard";
import { pipelineResolver } from "./resolver";

export interface FilterEnsembleEntry {
  url: string;
  label: string;
  bloom: BloomFilter;
  hasSubdomainRules: boolean;
}

export interface ExactVerificationOptions {
  exactBloom?: BloomFilter;
  exactListUrls?: string[];
  subdomainListUrls?: string[];
  ensemble?: FilterEnsembleEntry[];
}

interface ExactVerifierDb {
  verifyExactRuleHit?: (listUrls: readonly string[], candidateEntry: string) => boolean | null;
}

/**
 * Confirms a Bloom-filter hit against the Serverfull exact 64-bit hash store when available.
 * Returns `true` to keep the block verdict, or `false` when the hit is proven to be a Bloom false positive.
 */
function confirmBloomHit(
  context: Context,
  listUrls: readonly string[] | undefined,
  candidateEntry: string
): boolean {
  const db = context.env?.DB as unknown as ExactVerifierDb | undefined;
  if (typeof db?.verifyExactRuleHit !== "function" || !listUrls || listUrls.length === 0) {
    return true;
  }
  const verified = db.verifyExactRuleHit(listUrls, candidateEntry);
  return verified !== false;
}

export const pipelineFilter = {
  async match(
    request: Request,
    query: DNSQuery,
    context: Context,
    settings: ProfileSettings,
    rules: Rule[],
    bloom: BloomFilter | undefined,
    track: (name: string) => void,
    adguard?: AdGuardProfileEngine,
    exactOptions?: ExactVerificationOptions
  ): Promise<ResolutionResult | null> {
    const domainLower = query.name.toLowerCase();

    // ── 阶段 1：本地自定义规则 (Local Rules) ──────────────────────────────────
    // Skip rules explicitly disabled by the user without deleting them.
    const activeRules = rules.filter(r => r.enabled !== 0 && r.enabled !== false);

    // 1.1 本地白名单
    const whitelist = activeRules.filter(r => r.type === 'ALLOW');
    if (DNSFilter.findMatch(query.name, whitelist)) {
      track('local_rules');
      return pipelineResolver.resolve(request, query, context, settings, "PASS", "Whitelist", track);
    }

    // 1.2 本地重定向
    const redirections = activeRules.filter(r => r.type === 'REDIRECT');
    const redirectRule = DNSFilter.findMatch(query.name, redirections);
    if (redirectRule) {
      let val: string | undefined;
      let respType = query.type;

      if (query.type === 'A') {
        val = redirectRule.v_a;
        if (!val && redirectRule.v_cname) {
          val = redirectRule.v_cname;
          respType = 'CNAME';
        }
      } else if (query.type === 'AAAA') {
        val = redirectRule.v_aaaa;
        if (!val && redirectRule.v_cname) {
          val = redirectRule.v_cname;
          respType = 'CNAME';
        }
      } else if (query.type === 'TXT') {
        val = redirectRule.v_txt;
      } else if (query.type === 'CNAME') {
        val = redirectRule.v_cname;
      }

      if (val) {
        track('local_rules');
        const result = await pipelineResolver.block(request, query, context, settings, "REDIRECT", `Rule: ${redirectRule.pattern}`, val, respType, track);
        return result;
      }
    }

    // 1.3 本地黑名单
    const blacklist = activeRules.filter(r => r.type === 'BLOCK');
    const blockRule = DNSFilter.findMatch(query.name, blacklist);
    if (blockRule) {
      track('local_rules');
      return pipelineResolver.block(request, query, context, settings, "BLOCK", `Blacklist: ${blockRule.pattern}`, undefined, undefined, track);
    }
    track('local_rules');

    // ── 阶段 2：外部列表白名单例外 (@@) ────────────────────────────────────
    if (adguard) {
      const isWhitelisted = adguard.testException(domainLower);
      track('adguard_whitelist');
      if (isWhitelisted) {
        return pipelineResolver.resolve(request, query, context, settings, "PASS", "External List: Exception", track);
      }

      // ── 阶段 3：外部列表 DNS 重写 ($dnsrewrite) ────────────────────────────
      const rewrite = adguard.matchRewrite(domainLower);
      track('adguard_rewrite');
      if (rewrite) {
        if (rewrite.type === 'A' || rewrite.type === 'AAAA') {
          if (query.type === rewrite.type || query.type === 'HTTPS' || query.type === 'SVCB') {
            return pipelineResolver.block(request, query, context, settings, "REDIRECT", "External List: DNS Rewrite", rewrite.value, rewrite.type, track);
          }
          // 反向类型无记录时返回 NODATA / 空阻断
          return pipelineResolver.block(request, query, context, settings, "BLOCK", "External List: DNS Rewrite (NoData)", undefined, undefined, track);
        }
        if (rewrite.type === 'CNAME') {
          return pipelineResolver.block(request, query, context, settings, "REDIRECT", "External List: DNS Rewrite", rewrite.value, "CNAME", track);
        }
        if (rewrite.type === 'NXDOMAIN') {
          return pipelineResolver.block(request, query, context, settings, "BLOCK", "External List: DNS Rewrite (NXDOMAIN)", undefined, undefined, track);
        }
        if (rewrite.type === 'REFUSED') {
          return pipelineResolver.block(request, query, context, settings, "BLOCK", "External List: DNS Rewrite (REFUSED)", undefined, undefined, track);
        }
      }
    }

    // ── 阶段 4：Bloom 过滤器防线（优先使用多列表 Filter Ensemble + 精确归因）──────
    const ensemble = exactOptions?.ensemble;
    const exactBloom = exactOptions?.exactBloom;
    const exactListUrls = exactOptions?.exactListUrls;
    const subdomainListUrls = exactOptions?.subdomainListUrls;

    if (ensemble && ensemble.length > 0) {
      const exactEntries: FilterEnsembleEntry[] = [];
      const subdomainEntries: FilterEnsembleEntry[] = [];
      for (let i = 0; i < ensemble.length; i++) {
        const entry = ensemble[i];
        if (entry.hasSubdomainRules) {
          subdomainEntries.push(entry);
        } else {
          exactEntries.push(entry);
        }
      }

      // 4.1 Exact-only lists: single EDH hash pair reused across all exact filters; no ||parent traversal
      if (exactEntries.length > 0) {
        const [eh1, eh2] = BloomFilter.hashPair(domainLower);
        for (let i = 0; i < exactEntries.length; i++) {
          const entry = exactEntries[i];
          if (entry.bloom.testHashPair(eh1, eh2) && confirmBloomHit(context, [entry.url], domainLower)) {
            track('bloom_check');
            return pipelineResolver.block(
              request,
              query,
              context,
              settings,
              "BLOCK",
              `External List: ${entry.label}`,
              undefined,
              undefined,
              track
            );
          }
        }
      }

      // 4.2 Subdomain (||) lists: hash each domain level once, probe every filter with its own (m_i, k_i)
      if (subdomainEntries.length > 0) {
        let currentDomain = domainLower;
        let isSelf = true;
        while (currentDomain) {
          if (isSelf) {
            const [h1, h2] = BloomFilter.hashPair(currentDomain);
            for (let i = 0; i < subdomainEntries.length; i++) {
              const entry = subdomainEntries[i];
              if (entry.bloom.testHashPair(h1, h2) && confirmBloomHit(context, [entry.url], currentDomain)) {
                track('bloom_check');
                return pipelineResolver.block(
                  request,
                  query,
                  context,
                  settings,
                  "BLOCK",
                  `External List: ${entry.label}`,
                  undefined,
                  undefined,
                  track
                );
              }
            }
            isSelf = false;
          }
          const [ph1, ph2] = BloomFilter.hashPairPipePipe(currentDomain);
          const pipeCandidate = `||${currentDomain}`;
          for (let i = 0; i < subdomainEntries.length; i++) {
            const entry = subdomainEntries[i];
            if (entry.bloom.testHashPair(ph1, ph2) && confirmBloomHit(context, [entry.url], pipeCandidate)) {
              track('bloom_check');
              return pipelineResolver.block(
                request,
                query,
                context,
                settings,
                "BLOCK",
                `External List: ${entry.label}`,
                undefined,
                undefined,
                track
              );
            }
          }
          const firstDot = currentDomain.indexOf('.');
          if (firstDot === -1) break;
          currentDomain = currentDomain.substring(firstDot + 1);
        }
      }
      track('bloom_check');
    } else {
      // Legacy fallback: merged exactBloom & subdomain bloom (profiles not yet populated with global_list_blooms)
      if (exactBloom) {
        if (exactBloom.test(domainLower) && confirmBloomHit(context, exactListUrls, domainLower)) {
          track('bloom_check');
          return pipelineResolver.block(request, query, context, settings, "BLOCK", `External List: ${domainLower}`, undefined, undefined, track);
        }
      }

      if (bloom) {
        const checkSubdomainRules = adguard ? adguard.hasSubdomainBloomRules() : true;
        if (!checkSubdomainRules) {
          if (bloom.test(domainLower) && confirmBloomHit(context, exactListUrls ?? subdomainListUrls, domainLower)) {
            track('bloom_check');
            return pipelineResolver.block(request, query, context, settings, "BLOCK", `External List: ${domainLower}`, undefined, undefined, track);
          }
        } else {
          let currentDomain = domainLower;
          let isSelf = true;
          while (currentDomain) {
            if (isSelf) {
              if (bloom.test(currentDomain) && confirmBloomHit(context, subdomainListUrls, currentDomain)) {
                track('bloom_check');
                return pipelineResolver.block(request, query, context, settings, "BLOCK", `External List: ${currentDomain}`, undefined, undefined, track);
              }
              if (bloom.testPipePipe(currentDomain) && confirmBloomHit(context, subdomainListUrls, `||${currentDomain}`)) {
                track('bloom_check');
                return pipelineResolver.block(request, query, context, settings, "BLOCK", `External List: ||${currentDomain}`, undefined, undefined, track);
              }
              isSelf = false;
            } else {
              if (bloom.testPipePipe(currentDomain) && confirmBloomHit(context, subdomainListUrls, `||${currentDomain}`)) {
                track('bloom_check');
                return pipelineResolver.block(request, query, context, settings, "BLOCK", `External List: ||${currentDomain}`, undefined, undefined, track);
              }
            }
            const firstDot = currentDomain.indexOf('.');
            if (firstDot === -1) break;
            currentDomain = currentDomain.substring(firstDot + 1);
          }
        }
        track('bloom_check');
      } else if (exactBloom) {
        track('bloom_check');
      }
    }

    // ── 阶段 5：外部列表正则与复杂通配符池 (Regex / Wildcard Pool) ─────────
    if (adguard) {
      const patternMatched = adguard.matchPattern(domainLower);
      track('adguard_pattern');
      if (patternMatched) {
        return pipelineResolver.block(request, query, context, settings, "BLOCK", "External List: Pattern", undefined, undefined, track);
      }
    }

    return null;
  }
};
