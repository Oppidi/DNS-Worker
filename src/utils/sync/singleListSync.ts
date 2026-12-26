import { Env } from "../../types";
import { BloomFilter } from "../bloom";
import { ExactHashCollector } from "../exactHash";
import { fetchListContent } from "../listFetcher";
import { ListModel, ListMetadataStats } from "../../models/list";
import { ListBloomModel } from "../../models/listBloom";
import { AdguardRulesModel } from "../../models/adguardRules";
import { AdGuardRuleKind, AdGuardPayload, ParsedAdGuardRule } from "../../lib/adguard";
import { invalidateListBloomCache } from "../../pipeline/cache";

const DEFAULT_MAX_LIST_BYTES = 64 * 1024 * 1024; // 64 MB default limit (supports full NRD 7d / large Range lists)
const DEFAULT_SEGMENT_BYTES = 4 * 1024 * 1024; // 4 MB HTTP Range slice size
const DEFAULT_MAX_SYNC_DOMAINS = 5000000;
const DEFAULT_MAX_LIST_DOMAINS = 5000000;
const DEFAULT_BLOOM_FALSE_POSITIVE_RATE = 0.0001;
const CHECKPOINT_MAX_AGE_SEC = 86400;

export interface SingleListSyncResult {
  syncError: string | null;
  notModified: boolean;
  partial?: boolean;
}

export interface GlobalListSyncOptions {
  /** Whether a large list may pause at per-run segment budgets and save a resumable D1 checkpoint (default: false for single-call compatibility). */
  allowPartial?: boolean;
  /** Whether to bypass ETag/Last-Modified conditional caching and partial checkpoints for a fresh re-fetch. */
  force?: boolean;
}

function createEmptyStats(): ListMetadataStats {
  return {
    total_rules: 0,
    exact_rules: 0,
    subdomain_rules: 0,
    wildcard_rules: 0,
    regex_rules: 0,
    exception_rules: 0,
    rewrite_rules: 0,
    comment_lines: 0,
    unsupported_lines: 0,
    total_bytes: 0,
    truncated: false,
  };
}

/**
 * Evaluates whether a globally cached filter list has a healthy, non-truncated,
 * error-free snapshot whose Bloom filter dimensions match the active runtime limits.
 *
 * @param url - External filter list URL (canonicalized internally).
 * @param listModel - List metadata data-access model.
 * @param listBloomModel - Global per-list Bloom chunk model.
 * @param maxDomains - Expected Bloom capacity (`MAX_SYNC_DOMAINS`).
 * @param falsePositiveRate - Expected Bloom false-positive rate (`BLOOM_FALSE_POSITIVE_RATE`).
 * @returns Cache health boolean alongside the fetched global list metadata row.
 */
export async function isGlobalListCacheHealthy(
  url: string,
  listModel: ListModel,
  listBloomModel: ListBloomModel,
  maxDomains: number,
  falsePositiveRate: number
): Promise<{
  healthy: boolean;
  meta: Awaited<ReturnType<ListModel["getGlobalListMetadata"]>>;
}> {
  const canonicalUrl = ListModel.normalizeUrl(url);
  const [meta, existingBloomBuf] = await Promise.all([
    listModel.getGlobalListMetadata(canonicalUrl),
    listBloomModel.getListBloom(canonicalUrl),
  ]);

  if (!meta?.stats || meta.stats.truncated || Boolean(meta.sync_error) || !existingBloomBuf) {
    return { healthy: false, meta };
  }

  const headerDims = BloomFilter.readHeaderDimensions(new Uint8Array(existingBloomBuf));
  if (!headerDims) {
    return { healthy: false, meta };
  }

  const expectedDims = BloomFilter.computeDimensions(maxDomains, falsePositiveRate);
  // Hash count `k` depends only on target false-positive rate `p`, allowing heterogeneous
  // per-list dynamic capacities `m_i` while still invalidating stale filters when `p` changes.
  const actualRuleCount =
    (meta.stats.exact_rules || 0) + (meta.stats.subdomain_rules || 0);
  const minExpectedItems = Math.max(100, actualRuleCount);
  const minDims = BloomFilter.computeDimensions(minExpectedItems, falsePositiveRate);
  const optimalCap = Math.min(maxDomains, Math.max(1000, Math.ceil(minExpectedItems * 1.5)));
  const optimalDims = BloomFilter.computeDimensions(optimalCap, falsePositiveRate);
  // Flag grossly oversized legacy fixed-dimension blooms (e.g. 50 rules inside a 5M / 11.4 MiB bloom)
  // so the next sync shrinks them and keeps the full Filter Ensemble well within its RAM budget.
  const isGrosslyOversized =
    optimalCap < maxDomains &&
    actualRuleCount > 0 &&
    headerDims.size > optimalDims.size * 4;
  const dimsHealthy =
    headerDims.hashes === expectedDims.hashes &&
    headerDims.size >= Math.floor(minDims.size * 0.95) &&
    !isGrosslyOversized;

  return { healthy: dimsHealthy, meta };
}

/**
 * Synchronizes an external blocklist URL globally on the system side.
 *
 * Performance and Architectural Guarantees:
 * 1. Global Dedup: Any list URL subscribed to across multiple profiles is fetched and compiled ONLY ONCE globally.
 * 2. HTTP 304 Not Modified negotiation avoids unnecessary downstream compilation.
 * 3. Segmented HTTP Range downloading & D1 checkpoint resumption handle multi-million-rule lists within Worker bounds.
 * 4. Compiles Bloom filter chunks into `global_list_blooms` and extended rules into `global_list_adguard_rules`.
 * 5. Cooperative yielding during line scanning bounds event-loop latency.
 *
 * @returns Sync result containing error message, notModified flag, and partial checkpoint indicator.
 */
export async function syncGlobalList(
  url: string,
  env: Env,
  listModel: ListModel,
  listBloomModel: ListBloomModel,
  now: number,
  options?: GlobalListSyncOptions
): Promise<SingleListSyncResult> {
  const canonicalUrl = ListModel.normalizeUrl(url);
  const timeoutMs = Number(env.SYNC_TIMEOUT_MS) || 120000;
  const maxListDomains = Number(env.MAX_LIST_DOMAINS) || DEFAULT_MAX_LIST_DOMAINS;
  const maxDomains = Number(env.MAX_SYNC_DOMAINS) || DEFAULT_MAX_SYNC_DOMAINS;
  const maxListBytes = Number(env.MAX_LIST_BYTES) || DEFAULT_MAX_LIST_BYTES;
  const segmentBytes = Number(env.SYNC_SEGMENT_BYTES) || DEFAULT_SEGMENT_BYTES;
  const falsePositiveRate = Number(env.BLOOM_FALSE_POSITIVE_RATE) || DEFAULT_BLOOM_FALSE_POSITIVE_RATE;
  const maxRegexRules = Number(env.MAX_REGEX_RULES) || 1000;
  const maxExceptions = Number(env.MAX_ADGUARD_EXCEPTIONS) || 50000;
  const maxRewrites = Number(env.MAX_ADGUARD_REWRITES) || 50000;

  const allowPartial = options?.allowPartial === true;
  const localExactDb = env?.DB as unknown as {
    replaceExactDomainHashes?: (
      listUrl: string,
      flatHashes: Uint8Array,
      ruleCount: number,
      updatedAt: number
    ) => void;
  } | undefined;
  const exactCollector =
    !allowPartial && typeof localExactDb?.replaceExactDomainHashes === "function"
      ? new ExactHashCollector()
      : null;
  const maxRulesPerRun = allowPartial ? (Number(env.SYNC_MAX_DOMAINS_PER_RUN) || 0) : 0;
  const maxBytesPerRun = allowPartial ? (Number(env.SYNC_MAX_BYTES_PER_RUN) || 0) : 0;

  // Cooperative scheduling parameters
  const yieldBatchSize = Number(env.SYNC_YIELD_BATCH_SIZE) || 5000;
  const yieldSleepMs = Number(env.SYNC_YIELD_SLEEP_MS) || 10;

  const { healthy: cacheHealthy, meta } = await isGlobalListCacheHealthy(
    canonicalUrl,
    listModel,
    listBloomModel,
    maxDomains,
    falsePositiveRate
  );
  const existingCheckpoint =
    typeof listModel.getSyncState === "function"
      ? await listModel.getSyncState(canonicalUrl)
      : null;

  let activeCheckpoint = options?.force ? null : existingCheckpoint;

  // Dynamically size per-list Blooms using prior healthy stats with 50% headroom.
  // First-time, truncated, or active segmented-checkpoint syncs fall back to `maxDomains`
  // to avoid silent saturation or dimension drift across resumed segments.
  const hasSegmentBudget = allowPartial && (maxRulesPerRun > 0 || maxBytesPerRun > 0);
  const priorRuleCount =
    meta?.stats && !meta.stats.truncated && !meta.sync_error
      ? (meta.stats.exact_rules || 0) + (meta.stats.subdomain_rules || 0)
      : 0;
  const targetListCapacity =
    priorRuleCount > 0 && !activeCheckpoint && !hasSegmentBudget
      ? Math.min(maxDomains, Math.max(1000, Math.ceil(priorRuleCount * 1.5)))
      : maxDomains;

  let activeBloomCapacity = targetListCapacity;
  let listBloom = BloomFilter.create(activeBloomCapacity, falsePositiveRate);
  let capacityOverflowed = false;
  let adguardPayload: AdGuardPayload = {
    exceptions: [],
    rewrites: {},
    patterns: []
  };
  let rewriteCount = 0;
  let count = 0;
  let stats: ListMetadataStats = createEmptyStats();

  const clearCheckpointArtifacts = async (): Promise<void> => {
    if (typeof listModel.clearSyncState === "function") {
      await listModel.clearSyncState(canonicalUrl);
    }
    if (typeof listBloomModel.deleteStagingListBloom === "function") {
      await listBloomModel.deleteStagingListBloom(canonicalUrl);
    }
  };

  // Validate and rehydrate checkpoint state if fresh and dimension-compatible
  if (activeCheckpoint) {
    const isFresh = now - activeCheckpoint.updated_at <= CHECKPOINT_MAX_AGE_SEC;
    const etagMatches = !meta?.etag || !activeCheckpoint.etag || meta.etag === activeCheckpoint.etag;
    const stagingBuf =
      isFresh && etagMatches && typeof listBloomModel.getStagingListBloom === "function"
        ? await listBloomModel.getStagingListBloom(canonicalUrl)
        : null;

    let rehydrated = false;
    if (stagingBuf) {
      try {
        const restoredBloom = BloomFilter.fromUint8Array(new Uint8Array(stagingBuf));
        if (
          restoredBloom.getSize() === listBloom.getSize() &&
          restoredBloom.getHashes() === listBloom.getHashes()
        ) {
          listBloom = restoredBloom;
          adguardPayload = activeCheckpoint.adguard_payload;
          rewriteCount = Object.keys(adguardPayload.rewrites).length;
          stats = { ...activeCheckpoint.stats };
          count = stats.total_rules || 0;
          rehydrated = true;
          console.log(
            `[Sync Global] Resuming segmented sync for ${canonicalUrl} from segment #${activeCheckpoint.segment_index} (` +
            `${activeCheckpoint.supports_range ? `byte=${activeCheckpoint.next_byte_offset}` : `skipRules=${activeCheckpoint.skip_rules}`}, ` +
            `accumulated=${count} rules).`
          );
        }
      } catch (restoreErr) {
        console.warn(`[Sync Global] Failed to rehydrate checkpoint for ${canonicalUrl}:`, restoreErr);
      }
    }

    if (!rehydrated) {
      activeCheckpoint = null;
      await clearCheckpointArtifacts();
    }
  }

  let domainsSinceYield = 0;
  const resetAccumulator = (): void => {
    activeBloomCapacity = maxDomains;
    listBloom = BloomFilter.create(activeBloomCapacity, falsePositiveRate);
    capacityOverflowed = false;
    exactCollector?.reset();
    adguardPayload = { exceptions: [], rewrites: {}, patterns: [] };
    rewriteCount = 0;
    count = 0;
    domainsSinceYield = 0;
    stats = createEmptyStats();
  };

  // Skip conditional 304 headers when resuming an incomplete checkpoint, missing stats,
  // recovering from a previous truncation/sync error, or rebuilding mismatched Bloom dimensions.
  const conditionalValidator = activeCheckpoint
    ? { etag: activeCheckpoint.etag, lastModified: activeCheckpoint.last_modified }
    : cacheHealthy && meta
      ? { etag: meta.etag, lastModified: meta.last_modified }
      : undefined;

  const {
    error: fetchError,
    truncated,
    truncationReason,
    partial,
    supportsRange,
    nextByteOffset,
    totalRulesSeen,
    totalBytes,
    commentLines,
    unsupportedLines,
    notModified,
    etag,
    lastModified
  } = await fetchListContent(
    canonicalUrl,
    maxListBytes,
    timeoutMs,
    (rule: ParsedAdGuardRule) => {
      if (count >= maxListDomains) {
        return "stop";
      }

      if (rule.kind === AdGuardRuleKind.BLOOM_DOMAIN && rule.domain) {
        if (rule.includeSubdomains) {
          listBloom.addPipePipe(rule.domain);
          exactCollector?.add(`||${rule.domain}`);
          stats.subdomain_rules++;
        } else {
          listBloom.add(rule.domain);
          exactCollector?.add(rule.domain);
          stats.exact_rules++;
        }
        count++;
        if (
          activeBloomCapacity < maxDomains &&
          stats.exact_rules + stats.subdomain_rules > activeBloomCapacity
        ) {
          capacityOverflowed = true;
        }
      } else if (rule.kind === AdGuardRuleKind.EXCEPTION && rule.domain) {
        if (adguardPayload.exceptions.length < maxExceptions) {
          adguardPayload.exceptions.push({
            domain: rule.domain,
            includeSubdomains: Boolean(rule.includeSubdomains),
            raw: rule.raw
          });
          stats.exception_rules++;
          count++;
        }
      } else if (rule.kind === AdGuardRuleKind.DNS_REWRITE && rule.domain && rule.rewrite) {
        if (rewriteCount < maxRewrites) {
          if (!Object.prototype.hasOwnProperty.call(adguardPayload.rewrites, rule.domain)) {
            rewriteCount++;
          }
          adguardPayload.rewrites[rule.domain] = {
            ...rule.rewrite,
            includeSubdomains: Boolean(rule.includeSubdomains),
            raw: rule.raw
          };
          stats.rewrite_rules++;
          count++;
        }
      } else if (rule.kind === AdGuardRuleKind.COMPLEX_PATTERN && rule.patternRegex) {
        if (adguardPayload.patterns.length < maxRegexRules) {
          adguardPayload.patterns.push({
            pattern: rule.patternRegex,
            apexIndex: rule.apexIndex,
            raw: rule.raw
          });
          if (rule.raw.startsWith("/")) {
            stats.regex_rules++;
          } else {
            stats.wildcard_rules++;
          }
          count++;
        }
      }

      if (count >= maxListDomains) {
        return "stop";
      }

      domainsSinceYield++;
      if (domainsSinceYield >= yieldBatchSize) {
        domainsSinceYield = 0;
        return new Promise<void>((resolve) => setTimeout(resolve, yieldSleepMs));
      }
    },
    {
      etag: activeCheckpoint || options?.force ? undefined : conditionalValidator?.etag,
      lastModified: activeCheckpoint || options?.force ? undefined : conditionalValidator?.lastModified,
      segmentBytes,
      startByteOffset: activeCheckpoint?.supports_range ? activeCheckpoint.next_byte_offset : 0,
      skipRules: activeCheckpoint && !activeCheckpoint.supports_range ? activeCheckpoint.skip_rules : 0,
      initialTotalBytes: activeCheckpoint?.supports_range ? activeCheckpoint.total_bytes : 0,
      maxBytesPerRun,
      maxRulesPerRun,
      onReset: () => {
        activeCheckpoint = null;
        resetAccumulator();
      }
    }
  );

  if (notModified) {
    console.log(`[Sync Global] URL ${canonicalUrl} 304 Not Modified (using cached global bloom).`);
    if (existingCheckpoint) {
      await clearCheckpointArtifacts();
    }
    await listModel.updateGlobalListMetadata(
      canonicalUrl,
      now,
      etag ?? meta?.etag,
      lastModified ?? meta?.last_modified,
      null
    );
    return { syncError: null, notModified: true, partial: false };
  }

  // Handle paused partial checkpoint (segmented sync across Worker triggers)
  if (
    !fetchError &&
    partial &&
    allowPartial &&
    typeof listModel.saveSyncState === "function" &&
    typeof listBloomModel.upsertStagingListBloom === "function"
  ) {
    const segNum = (activeCheckpoint?.segment_index ?? 0) + 1;
    stats.total_rules = count;
    stats.comment_lines = (activeCheckpoint?.supports_range ? stats.comment_lines : 0) + (commentLines ?? 0);
    stats.unsupported_lines = (activeCheckpoint?.supports_range ? stats.unsupported_lines : 0) + (unsupportedLines ?? 0);
    stats.total_bytes = totalBytes ?? stats.total_bytes;
    stats.truncated = false;

    const stagingSaved = await listBloomModel.upsertStagingListBloom(
      canonicalUrl,
      listBloom.toUint8Array().buffer as ArrayBuffer,
      now
    );
    const stateSaved = stagingSaved
      ? await listModel.saveSyncState({
          url: canonicalUrl,
          etag: etag ?? activeCheckpoint?.etag ?? null,
          last_modified: lastModified ?? activeCheckpoint?.last_modified ?? null,
          next_byte_offset: supportsRange ? (nextByteOffset ?? 0) : 0,
          skip_rules: supportsRange ? count : (totalRulesSeen ?? count),
          total_bytes: stats.total_bytes ?? 0,
          supports_range: Boolean(supportsRange),
          stats,
          adguard_payload: adguardPayload,
          segment_index: segNum,
          updated_at: now,
        })
      : false;

    if (stateSaved) {
      console.log(
        `[Sync Global] Segmented checkpoint #${segNum} saved for ${canonicalUrl} (${count} rules, ${stats.total_bytes ?? 0} bytes). Continuing in next pass.`
      );
      return { syncError: null, notModified: false, partial: true };
    }
  }

  let syncError: string | null = fetchError;

  if (!fetchError) {
    stats.total_rules = count;
    stats.comment_lines = (activeCheckpoint?.supports_range ? stats.comment_lines : 0) + (commentLines ?? 0);
    stats.unsupported_lines = (activeCheckpoint?.supports_range ? stats.unsupported_lines : 0) + (unsupportedLines ?? 0);
    stats.total_bytes = totalBytes;
    const hitRuleCap = count >= maxListDomains || truncationReason === "rules";
    stats.truncated = Boolean(truncated || hitRuleCap);
    adguardPayload.hasSubdomainRules = stats.subdomain_rules > 0;

    if (stats.truncated) {
      if (truncationReason === "bytes" && !hitRuleCap) {
        syncError = `List truncated at ${(maxListBytes / 1024 / 1024).toFixed(0)} MB: Maximum list size reached. Excess rules were omitted.`;
      } else {
        syncError = `List truncated at ${maxListDomains.toLocaleString()} rules: Maximum rule capacity reached. Excess rules were omitted.`;
      }
      console.warn(
        `[Sync Global] URL ${canonicalUrl} truncated (${truncationReason ?? "rules"}) with ${count} rules and ${totalBytes ?? 0} bytes. Warning: ${syncError}`
      );
    }

    const saveOps: Promise<any>[] = [
      listBloomModel.upsertListBloom(canonicalUrl, listBloom.toUint8Array().buffer as ArrayBuffer, now)
    ];
    if (env?.DB) {
      saveOps.push(new AdguardRulesModel(env.DB).upsertListRules(canonicalUrl, adguardPayload, now));
    }
    try {
      await Promise.all(saveOps);
      await invalidateListBloomCache(canonicalUrl);
      if (capacityOverflowed && !syncError) {
        syncError = `List grew beyond dynamic Bloom capacity (${activeBloomCapacity.toLocaleString()} rules); cache invalidated for full-capacity rebuild.`;
        console.warn(`[Sync Global] ${canonicalUrl}: ${syncError}`);
      }
      if (exactCollector && !activeCheckpoint && typeof localExactDb?.replaceExactDomainHashes === "function") {
        localExactDb.replaceExactDomainHashes(
          canonicalUrl,
          exactCollector.toUint8Array(),
          stats.exact_rules + stats.subdomain_rules,
          now
        );
      }
      if (existingCheckpoint) {
        await clearCheckpointArtifacts();
      }
      if (!truncated) {
        console.log(
          `[Sync Global] successfully updated global list ${canonicalUrl} with ${count} rules.`
        );
      }
    } catch (saveErr: any) {
      const saveMsg = saveErr?.message || String(saveErr);
      syncError = syncError ? `${syncError}; Save failed: ${saveMsg}` : `Save failed: ${saveMsg}`;
      console.error(`[Sync Global] failed to persist compiled data for ${canonicalUrl}:`, saveErr);
    }
  } else {
    console.warn(
      `[Sync Global] failed to fetch/parse global list ${canonicalUrl}. ` +
        `Skipping and keeping old bloom. Error: ${fetchError}`
    );
  }

  await listModel.updateGlobalListMetadata(
    canonicalUrl,
    now,
    capacityOverflowed ? null : (etag ?? meta?.etag),
    capacityOverflowed ? null : (lastModified ?? meta?.last_modified),
    syncError,
    fetchError ? undefined : stats
  );
  return { syncError, notModified: false, partial: false };
}

/**
 * Backward-compatible adapter delegating per-profile list sync to the system-side global list synchronizer.
 */
export async function syncSingleList(
  _profileId: string,
  list: { id: number; url: string; etag?: string | null; last_modified?: number | string | null },
  env: Env,
  listModel: ListModel,
  listBloomModel: ListBloomModel,
  now: number
): Promise<SingleListSyncResult> {
  return await syncGlobalList(list.url, env, listModel, listBloomModel, now);
}
