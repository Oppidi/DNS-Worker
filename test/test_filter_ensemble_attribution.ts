import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NodeD1Database, runMigrations } from '../src/serverfull/db';
import { ensureExactDomainTables } from '../src/serverfull/exactSet';
import { ExactHashCollector } from '../src/utils/exactHash';
import { BloomFilter } from '../src/utils/bloom';
import { extractListFilename } from '../src/utils/listLabel';
import { ListModel } from '../src/models/list';
import { ListBloomModel } from '../src/models/listBloom';
import { ProfileModel } from '../src/models/profile';
import { ProfileBloomModel } from '../src/models/profileBloom';
import { AdguardRulesModel } from '../src/models/adguardRules';
import { combineAndPromote } from '../src/utils/sync/combine';
import { isGlobalListCacheHealthy, syncGlobalList } from '../src/utils/sync/singleListSync';
import { pipelineConfig } from '../src/pipeline/config';
import { pipelineFilter } from '../src/pipeline/filter';
import { configCache, invalidateListBloomCache, listBloomMemoryMap, unsupportedBloomCooldownMap } from '../src/pipeline/cache';
import type { Context, DNSQuery, Env, ExecutionContext, ProfileSettings } from '../src/types';

async function main(): Promise<void> {
  console.log('>>> [TEST] Running Filter Ensemble & Attribution Unit Tests...');

  // 1. Filename extraction edge cases
  assert.equal(
    extractListFilename('https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/refs/heads/master/anti-ad-domains.txt'),
    'anti-ad-domains.txt'
  );
  assert.equal(extractListFilename('https://smet.cz/nrd/data/7d.txt?v=123#frag'), '7d.txt');
  assert.equal(extractListFilename('https://big.oisd.nl/'), 'big.oisd.nl');
  assert.equal(extractListFilename('https://big.oisd.nl'), 'big.oisd.nl');
  assert.equal(extractListFilename('https://example.com/lists/my%20list.txt'), 'my list.txt');
  assert.equal(extractListFilename('https://example.com/bad/\u0000ctrl.txt'), 'ctrl.txt');
  assert.equal(extractListFilename(''), 'unknown-list');
  console.log('  [OK] extractListFilename edge cases');

  // 2. Reusable EDH hashPair parity with test() and testPipePipe()
  const smallBloom = BloomFilter.create(1000, 0.0001);
  const mediumBloom = BloomFilter.create(50000, 0.0001);
  const largeBloom = BloomFilter.create(200000, 0.0001);
  assert.notEqual(smallBloom.getSize(), mediumBloom.getSize(), 'Dynamic blooms must have different sizes');
  assert.notEqual(mediumBloom.getSize(), largeBloom.getSize(), 'Dynamic blooms must have different sizes');

  smallBloom.add('exact-small.test');
  mediumBloom.addPipePipe('ads-medium.test');
  largeBloom.add('anti-ad-hit.test');

  const [h1, h2] = BloomFilter.hashPair('exact-small.test');
  assert.equal(smallBloom.testHashPair(h1, h2), smallBloom.test('exact-small.test'));
  assert.equal(smallBloom.testHashPair(h1, h2), true);
  assert.equal(mediumBloom.testHashPair(h1, h2), false);

  const [ph1, ph2] = BloomFilter.hashPairPipePipe('ads-medium.test');
  assert.equal(mediumBloom.testHashPair(ph1, ph2), mediumBloom.testPipePipe('ads-medium.test'));
  assert.equal(mediumBloom.testHashPair(ph1, ph2), true);
  assert.equal(smallBloom.testHashPair(ph1, ph2), false);
  console.log('  [OK] Reusable EDH hashPair parity across heterogeneous dimensions');

  // 3. End-to-end heterogeneous Filter Ensemble + filename attribution + Serverfull exact check + shared L1 cache
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-worker-ensemble-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  const originalCaches = (globalThis as unknown as { caches?: unknown }).caches;
  (globalThis as unknown as { caches?: unknown }).caches = undefined;

  try {
    runMigrations(rawDb, path.resolve(process.cwd(), 'migrations'));
    ensureExactDomainTables(rawDb);
    const d1 = new NodeD1Database(rawDb, dbPath);
    const nowSec = Math.floor(Date.now() / 1000);

    const userId = 'user-ens';
    const profileA = 'prof-ens-a';
    const profileB = 'prof-ens-b';
    const settings: ProfileSettings = {
      upstream: ['https://dns.quad9.net/dns-query'],
      default_policy: 'ALLOW',
      log_retention_days: 7,
      ecs: { enabled: false, use_client_ip: false },
    };

    await d1.prepare(
      'INSERT INTO users (id, username, hashed_password, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(userId, 'tester', 'hash', 'admin', nowSec).run();
    for (const pid of [profileA, profileB]) {
      await d1.prepare(
        'INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(pid, userId, pid, JSON.stringify(settings), nowSec, nowSec).run();
    }

    const antiAdUrl = 'https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/refs/heads/master/anti-ad-domains.txt';
    const nrdUrl = 'https://smet.cz/nrd/data/7d.txt';
    const adguardUrl = 'https://example.test/rules/custom-ads.txt';

    const listModel = new ListModel(d1);
    const listBloomModel = new ListBloomModel(d1);
    const adguardModel = new AdguardRulesModel(d1);

    await listModel.addList(profileA, antiAdUrl);
    await listModel.addList(profileA, nrdUrl);
    await listModel.addList(profileA, adguardUrl);
    // Profile B shares antiAdUrl to verify global L1 listBloomMemoryMap reuse
    await listModel.addList(profileB, antiAdUrl);

    // Deliberately different dynamic capacities per list (cannot be bitwise-OR merged!)
    const antiAdBloom = BloomFilter.create(5000, 0.0001);
    antiAdBloom.add('tracker-anti.test');
    // Inject simulated false positive on antiAdBloom for a domain that genuinely exists in nrdUrl
    antiAdBloom.add('shared-fp.test');

    const nrdBloom = BloomFilter.create(20000, 0.0001);
    nrdBloom.add('newly-registered.test');
    nrdBloom.add('shared-fp.test');

    const adguardBloom = BloomFilter.create(2000, 0.0001);
    adguardBloom.addPipePipe('badparent.test');

    await listBloomModel.upsertListBloom(antiAdUrl, antiAdBloom.toUint8Array().buffer as ArrayBuffer, nowSec);
    await listBloomModel.upsertListBloom(nrdUrl, nrdBloom.toUint8Array().buffer as ArrayBuffer, nowSec);
    await listBloomModel.upsertListBloom(adguardUrl, adguardBloom.toUint8Array().buffer as ArrayBuffer, nowSec);

    await listModel.updateGlobalListMetadata(antiAdUrl, nowSec, '"e1"', nowSec, null, {
      total_rules: 1, exact_rules: 1, subdomain_rules: 0, exception_rules: 0,
      rewrite_rules: 0, wildcard_rules: 0, regex_rules: 0, comment_lines: 0,
      unsupported_lines: 0, total_bytes: 100, truncated: false,
    });
    await listModel.updateGlobalListMetadata(nrdUrl, nowSec, '"e2"', nowSec, null, {
      total_rules: 2, exact_rules: 2, subdomain_rules: 0, exception_rules: 0,
      rewrite_rules: 0, wildcard_rules: 0, regex_rules: 0, comment_lines: 0,
      unsupported_lines: 0, total_bytes: 200, truncated: false,
    });
    await listModel.updateGlobalListMetadata(adguardUrl, nowSec, '"e3"', nowSec, null, {
      total_rules: 1, exact_rules: 0, subdomain_rules: 1, exception_rules: 0,
      rewrite_rules: 0, wildcard_rules: 0, regex_rules: 0, comment_lines: 0,
      unsupported_lines: 0, total_bytes: 100, truncated: false,
    });

    await adguardModel.upsertListRules(antiAdUrl, { hasSubdomainRules: false, exceptions: [], rewrites: {}, patterns: [] }, nowSec);
    await adguardModel.upsertListRules(nrdUrl, { hasSubdomainRules: false, exceptions: [], rewrites: {}, patterns: [] }, nowSec);
    await adguardModel.upsertListRules(adguardUrl, { hasSubdomainRules: true, exceptions: [], rewrites: {}, patterns: [] }, nowSec);

    // Populate Serverfull exact 64-bit hashes: note "shared-fp.test" is ONLY in nrdUrl, NOT in antiAdUrl!
    const antiExact = new ExactHashCollector();
    antiExact.add('tracker-anti.test');
    d1.replaceExactDomainHashes(antiAdUrl, antiExact.toUint8Array(), 1, nowSec);

    const nrdExact = new ExactHashCollector();
    nrdExact.add('newly-registered.test');
    nrdExact.add('shared-fp.test');
    d1.replaceExactDomainHashes(nrdUrl, nrdExact.toUint8Array(), 2, nowSec);

    const adExact = new ExactHashCollector();
    adExact.add('||badparent.test');
    d1.replaceExactDomainHashes(adguardUrl, adExact.toUint8Array(), 1, nowSec);

    configCache.clear();
    listBloomMemoryMap.clear();

    const env = { DB: d1 } as unknown as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://localhost/dns-query');
    const makeQuery = (name: string): DNSQuery => ({ name, type: 'A', raw: new Uint8Array(12) });

    const ctxA: Context = { env, ctx, profileId: profileA, protocol: 'DoH', startTime: Date.now() };
    const loadedA = await pipelineConfig.load(ctxA, () => {});
    assert.ok(loadedA?.ensemble && loadedA.ensemble.length === 3, 'Profile A must load all 3 heterogeneous blooms');
    // Sorted smallest-first
    assert.equal(loadedA.ensemble[0].label, 'custom-ads.txt');
    assert.equal(loadedA.ensemble[1].label, 'anti-ad-domains.txt');
    assert.equal(loadedA.ensemble[2].label, '7d.txt');

    // Profile B should reuse the exact same BloomFilter instance from listBloomMemoryMap
    const ctxB: Context = { env, ctx, profileId: profileB, protocol: 'DoH', startTime: Date.now() };
    const loadedB = await pipelineConfig.load(ctxB, () => {});
    assert.ok(loadedB?.ensemble && loadedB.ensemble.length === 1);
    assert.equal(loadedB.ensemble[0].bloom, loadedA.ensemble[1].bloom, 'Shared list URL must reuse single L1 Bloom instance');

    // Check filename-only attribution on exact hit
    const hitAnti = await pipelineFilter.match(req, makeQuery('tracker-anti.test'), ctxA, settings, [], undefined, () => {}, undefined, { ensemble: loadedA.ensemble });
    assert.equal(hitAnti?.action, 'BLOCK');
    assert.equal(hitAnti?.reason, 'External List: anti-ad-domains.txt');
    assert.ok(!hitAnti?.reason?.includes('https://'), 'Reason must NOT include full URL');

    // Check exact-only list does NOT block subdomains
    const subOfExact = await pipelineFilter.match(req, makeQuery('sub.tracker-anti.test'), ctxA, settings, [], undefined, () => {}, undefined, { ensemble: loadedA.ensemble });
    assert.equal(subOfExact, null, 'Exact-only list must NOT block subdomains');

    // Check false positive in anti-ad-domains.txt is suppressed AND genuine hit in 7d.txt is attributed properly!
    const fpSuppressedThenReal = await pipelineFilter.match(req, makeQuery('shared-fp.test'), ctxA, settings, [], undefined, () => {}, undefined, { ensemble: loadedA.ensemble });
    assert.equal(fpSuppressedThenReal?.action, 'BLOCK');
    assert.equal(fpSuppressedThenReal?.reason, 'External List: 7d.txt', 'Must suppress FP on anti-ad-domains.txt and attribute true hit to 7d.txt');

    // Check || subdomain match attributes custom-ads.txt
    const hitSub = await pipelineFilter.match(req, makeQuery('a.b.badparent.test'), ctxA, settings, [], undefined, () => {}, undefined, { ensemble: loadedA.ensemble });
    assert.equal(hitSub?.action, 'BLOCK');
    assert.equal(hitSub?.reason, 'External List: custom-ads.txt');

    // Check invalidateListBloomCache evicts the global URL entry
    await invalidateListBloomCache(antiAdUrl, false, false);
    assert.equal(listBloomMemoryMap.has(antiAdUrl), false);
    assert.equal(listBloomMemoryMap.has(nrdUrl), true);

    // 4. Verify v2->v3 incompatible Bloom upgrade does NOT cause reload storm or uncaught throws
    configCache.clear();
    listBloomMemoryMap.clear();
    unsupportedBloomCooldownMap.clear();
    const v2Profile = 'prof-v2-legacy';
    await d1.prepare(
      'INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(v2Profile, userId, v2Profile, JSON.stringify(settings), nowSec, nowSec).run();
    const v2Url = 'https://example.test/legacy-v2.txt';
    await listModel.addList(v2Profile, v2Url);
    const v2Bytes = BloomFilter.create(1000, 0.0001).toUint8Array();
    v2Bytes[4] = 2; // Simulate BLMZ v2 blob from commit 5b39d87d
    await listBloomModel.upsertListBloom(v2Url, v2Bytes.buffer as ArrayBuffer, nowSec);
    await d1.prepare(
      'INSERT INTO profile_blooms (profile_id, chunk_index, bloom_filter_chunk, updated_at) VALUES (?, ?, ?, ?)'
    ).bind(v2Profile, 0, v2Bytes.buffer as ArrayBuffer, nowSec).run();

    const v2Tracks: string[] = [];
    const ctxV2: Context = { env, ctx, profileId: v2Profile, protocol: 'DoH', startTime: Date.now() };
    const loadedV2First = await pipelineConfig.load(ctxV2, (s) => v2Tracks.push(s));
    assert.ok(loadedV2First, 'v2 legacy DB must fail open gracefully without throwing');
    assert.equal(loadedV2First.ensemble, undefined);
    assert.equal(loadedV2First.bloom, undefined);
    assert.equal(unsupportedBloomCooldownMap.has(v2Url), true, 'v2 list must be placed on cooldown');
    assert.equal(unsupportedBloomCooldownMap.has(`profile:${v2Profile}:sub`), true, 'v2 legacy profile bloom must be placed on cooldown');

    const v2TracksSecond: string[] = [];
    const loadedV2Second = await pipelineConfig.load(ctxV2, (s) => v2TracksSecond.push(s));
    assert.ok(loadedV2Second);
    assert.deepEqual(v2TracksSecond, ['load_config_l1_mem'], 'Second request must hit L1 configCache instead of re-reading v2 BLOBs');

    // Invalidating the list clears its cooldown immediately for v3 re-sync
    await invalidateListBloomCache(v2Url, false, false);
    assert.equal(unsupportedBloomCooldownMap.has(v2Url), false);

    // 5. Oversized legacy 5M bloom for a tiny list must be flagged unhealthy and shrunk dynamically
    const tinyUrl = 'http://93.184.216.34/tiny-rules.txt';
    const bloatedBloom = BloomFilter.create(5_000_000, 0.0001);
    bloatedBloom.add('old-rule.test');
    await listBloomModel.upsertListBloom(tinyUrl, bloatedBloom.toUint8Array().buffer as ArrayBuffer, nowSec);
    await listModel.updateGlobalListMetadata(tinyUrl, nowSec, '"tiny-v1"', nowSec, null, {
      total_rules: 2,
      exact_rules: 2,
      subdomain_rules: 0,
      exception_rules: 0,
      rewrite_rules: 0,
      wildcard_rules: 0,
      regex_rules: 0,
      comment_lines: 0,
      unsupported_lines: 0,
      total_bytes: 40,
      truncated: false,
    });

    const healthBefore = await isGlobalListCacheHealthy(tinyUrl, listModel, listBloomModel, 5_000_000, 0.0001);
    assert.equal(healthBefore.healthy, false, 'Grossly oversized legacy bloom must be flagged unhealthy for dynamic shrink');

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('tiny-a.test\ntiny-b.test\n', {
        status: 200,
        headers: { 'Content-Type': 'text/plain', ETag: '"tiny-v2"' },
      })) as typeof fetch;
    try {
      const shrinkEnv = { DB: d1, MAX_SYNC_DOMAINS: 5_000_000, BLOOM_FALSE_POSITIVE_RATE: 0.0001 } as unknown as Env;
      // Even with allowPartial=true and no segment caps (Serverfull Cron path), dynamic shrink must trigger
      const shrinkRes = await syncGlobalList(tinyUrl, shrinkEnv, listModel, listBloomModel, nowSec, { allowPartial: true });
      assert.equal(shrinkRes.syncError, null);
      const shrunkBuf = await listBloomModel.getListBloom(tinyUrl);
      assert.ok(shrunkBuf);
      const shrunkDims = BloomFilter.readHeaderDimensions(new Uint8Array(shrunkBuf));
      assert.ok(shrunkDims && shrunkDims.size < 100_000, `Expected shrunk bloom (<100k bits), got ${shrunkDims?.size}`);
      const healthAfter = await isGlobalListCacheHealthy(tinyUrl, listModel, listBloomModel, 5_000_000, 0.0001);
      assert.equal(healthAfter.healthy, true, 'Dynamically shrunk bloom must be considered healthy');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 6. Regression: combineAndPromote must NOT invalidate healthy dynamically sized multi-list Blooms
    const profileModel = new ProfileModel(d1);
    const profileBloomModel = new ProfileBloomModel(d1);
    await combineAndPromote(
      profileA,
      listModel,
      listBloomModel,
      profileBloomModel,
      profileModel,
      ctx,
      nowSec,
      5_000_000,
      0.0001,
      env
    );
    for (const url of [antiAdUrl, nrdUrl, adguardUrl]) {
      const preserved = await listModel.getGlobalListMetadata(url);
      assert.ok(preserved?.etag, `combineAndPromote must preserve etag for dynamic list ${url}`);
      assert.ok(preserved?.stats, `combineAndPromote must preserve stats for dynamic list ${url}`);
      assert.ok(preserved?.last_synced_at, `combineAndPromote must preserve last_synced_at for dynamic list ${url}`);
    }
    configCache.clear();
    listBloomMemoryMap.clear();
    const loadCtx: Context = {
      profileId: profileA,
      protocol: 'DoH',
      startTime: Date.now(),
      env,
      ctx,
    };
    const afterCombineLoaded = await pipelineConfig.load(loadCtx, () => {});
    assert.ok(afterCombineLoaded?.ensemble && afterCombineLoaded.ensemble.length === 3, 'Filter Ensemble must remain active after combineAndPromote');
    const postCombineHit = await pipelineFilter.match(
      req,
      { name: 'tracker-anti.test', type: 'A', raw: new Uint8Array() } as DNSQuery,
      loadCtx,
      afterCombineLoaded!.settings,
      afterCombineLoaded!.rules,
      afterCombineLoaded!.bloom,
      () => {},
      afterCombineLoaded!.adguard,
      {
        ensemble: afterCombineLoaded!.ensemble,
        exactListUrls: afterCombineLoaded!.exactListUrls,
        subdomainListUrls: afterCombineLoaded!.subdomainListUrls,
      }
    );
    assert.equal(postCombineHit?.reason, 'External List: anti-ad-domains.txt');
    console.log('  [OK] combineAndPromote preserves dynamic per-list Blooms and keeps Filter Ensemble attribution intact');

    console.log('[PASS] test_filter_ensemble_attribution.ts');
  } finally {
    (globalThis as unknown as { caches?: unknown }).caches = originalCaches;
    configCache.clear();
    listBloomMemoryMap.clear();
    unsupportedBloomCooldownMap.clear();
    rawDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] test_filter_ensemble_attribution.ts:', err);
  process.exit(1);
});
