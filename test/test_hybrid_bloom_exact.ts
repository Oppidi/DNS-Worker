import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NodeD1Database, runMigrations } from '../src/serverfull/db';
import { ensureExactDomainTables } from '../src/serverfull/exactSet';
import { ExactHashCollector, computeEntryHash64 } from '../src/utils/exactHash';
import { BloomFilter } from '../src/utils/bloom';
import { ListModel } from '../src/models/list';
import { ListBloomModel } from '../src/models/listBloom';
import { ProfileBloomModel } from '../src/models/profileBloom';
import { ProfileModel } from '../src/models/profile';
import { AdguardRulesModel } from '../src/models/adguardRules';
import { combineAndPromote } from '../src/utils/sync/combine';
import { pipelineFilter } from '../src/pipeline/filter';
import type { Context, DNSQuery, Env, ExecutionContext, ProfileSettings } from '../src/types';

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-worker-hybrid-bloom-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const rawDb = new DatabaseSync(dbPath);

  try {
    runMigrations(rawDb, path.resolve(process.cwd(), 'migrations'));
    ensureExactDomainTables(rawDb);
    const d1 = new NodeD1Database(rawDb, dbPath);

    // 1. Test ExactHashCollector parity & prefix isolation
    const collector = new ExactHashCollector(4);
    collector.add('NewSite.Test');
    collector.add('||Tracker.Test');
    assert.equal(collector.size, 2);
    const flat = collector.toUint8Array();
    assert.equal(flat.byteLength, 16);
    assert.deepEqual(flat.slice(0, 8), computeEntryHash64('newsite.test'));
    assert.deepEqual(flat.slice(8, 16), computeEntryHash64('||tracker.test'));
    assert.notDeepEqual(computeEntryHash64('tracker.test'), computeEntryHash64('||tracker.test'));

    const nowSec = Math.floor(Date.now() / 1000);
    const exactUrl = 'https://example.test/nrd-7d.txt';
    const subUrl = 'https://example.test/ads.txt';

    const exactCollector = new ExactHashCollector();
    exactCollector.add('newsite.test');
    d1.replaceExactDomainHashes(exactUrl, exactCollector.toUint8Array(), 1, nowSec);

    const subCollector = new ExactHashCollector();
    subCollector.add('||tracker.test');
    d1.replaceExactDomainHashes(subUrl, subCollector.toUint8Array(), 1, nowSec);

    // 2. Test exact hash verifier verdicts
    assert.equal(d1.verifyExactRuleHit([exactUrl], 'newsite.test'), true);
    assert.equal(d1.verifyExactRuleHit([exactUrl], 'bing.com'), false);
    assert.equal(d1.verifyExactRuleHit([subUrl], '||tracker.test'), true);
    assert.equal(d1.verifyExactRuleHit([subUrl], 'tracker.test'), false);
    // Fail-safe null when an unindexed URL is present and no indexed URL hits
    assert.equal(d1.verifyExactRuleHit([exactUrl, 'https://example.test/unindexed.txt'], 'bing.com'), null);
    // Still confirms true positive even if another URL is unindexed
    assert.equal(d1.verifyExactRuleHit([exactUrl, 'https://example.test/unindexed.txt'], 'newsite.test'), true);

    // 3. Test combineAndPromote separates exact-only and subdomain (||) Blooms
    const userId = 'user-hybrid';
    const profileId = 'prof-hybrid';
    await d1.prepare(
      'INSERT INTO users (id, username, hashed_password, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(userId, 'tester', 'hash', 'admin', nowSec).run();
    await d1.prepare(
      'INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(profileId, userId, 'Default', JSON.stringify({ default_policy: 'ALLOW' }), nowSec, nowSec).run();

    const listModel = new ListModel(d1);
    const listBloomModel = new ListBloomModel(d1);
    const profileBloomModel = new ProfileBloomModel(d1);
    const profileModel = new ProfileModel(d1);
    const adguardModel = new AdguardRulesModel(d1);

    await listModel.addList(profileId, exactUrl);
    await listModel.addList(profileId, subUrl);

    const maxDomains = 10000;
    const fpr = 0.0001;

    const exactListBloom = BloomFilter.create(maxDomains, fpr);
    exactListBloom.add('newsite.test');
    await listBloomModel.upsertListBloom(exactUrl, exactListBloom.toUint8Array().buffer as ArrayBuffer, nowSec);
    await adguardModel.upsertListRules(exactUrl, {
      hasSubdomainRules: false,
      exceptions: [],
      rewrites: {},
      patterns: [],
    }, nowSec);

    const subListBloom = BloomFilter.create(maxDomains, fpr);
    subListBloom.addPipePipe('tracker.test');
    await listBloomModel.upsertListBloom(subUrl, subListBloom.toUint8Array().buffer as ArrayBuffer, nowSec);
    await adguardModel.upsertListRules(subUrl, {
      hasSubdomainRules: true,
      exceptions: [],
      rewrites: {},
      patterns: [],
    }, nowSec);

    const env = { DB: d1 } as unknown as Env;
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    await combineAndPromote(
      profileId,
      listModel,
      listBloomModel,
      profileBloomModel,
      profileModel,
      ctx,
      nowSec,
      maxDomains,
      fpr,
      env
    );

    const mergedSubBuf = await profileBloomModel.getProfileBloom(profileId);
    const mergedExactBuf = await profileBloomModel.getProfileExactBloom(profileId);
    assert.ok(mergedSubBuf, 'Expected subdomain merged bloom to exist');
    assert.ok(mergedExactBuf, 'Expected exact-only merged bloom to exist');

    const mergedSub = BloomFilter.fromUint8Array(new Uint8Array(mergedSubBuf));
    const mergedExact = BloomFilter.fromUint8Array(new Uint8Array(mergedExactBuf));

    assert.equal(mergedSub.testPipePipe('tracker.test'), true, 'Subdomain bloom must contain ||tracker.test');
    assert.equal(mergedSub.test('newsite.test'), false, 'Subdomain bloom must NOT be polluted by exact-only list');
    assert.equal(mergedExact.test('newsite.test'), true, 'Exact bloom must contain newsite.test');
    assert.equal(mergedExact.testPipePipe('tracker.test'), false, 'Exact bloom must NOT contain subdomain list');

    // 4. Test pipelineFilter.match suppresses simulated Bloom false positives via exact verification
    // Simulate a false positive for "bing.com" inside exactBloom (NOT in exact_domain_hashes)
    mergedExact.add('bing.com');
    const settings: ProfileSettings = {
      upstream: ['https://dns.quad9.net/dns-query'],
      default_policy: 'ALLOW',
      log_retention_days: 7,
      ecs: { enabled: false, use_client_ip: false },
    };
    const context: Context = {
      env,
      ctx,
      profileId,
      protocol: 'DoH',
      startTime: Date.now(),
    };
    const makeQuery = (name: string): DNSQuery => ({
      name,
      type: 'A',
      raw: new Uint8Array(12),
    });
    const req = new Request('https://localhost/dns-query');

    const fpResult = await pipelineFilter.match(
      req,
      makeQuery('bing.com'),
      context,
      settings,
      [],
      mergedSub,
      () => {},
      undefined,
      {
        exactBloom: mergedExact,
        exactListUrls: [exactUrl],
        subdomainListUrls: [subUrl],
      }
    );
    assert.equal(fpResult, null, 'Expected Bloom false positive for bing.com to be suppressed by exact verifier');

    // Confirm genuine exact hit is still blocked
    const trueExactHit = await pipelineFilter.match(
      req,
      makeQuery('newsite.test'),
      context,
      settings,
      [],
      mergedSub,
      () => {},
      undefined,
      {
        exactBloom: mergedExact,
        exactListUrls: [exactUrl],
        subdomainListUrls: [subUrl],
      }
    );
    assert.equal(trueExactHit?.action, 'BLOCK', 'Expected genuine exact hit newsite.test to be blocked');

    // Confirm subdomain of exact-only domain is NOT blocked
    const exactSubResult = await pipelineFilter.match(
      req,
      makeQuery('sub.newsite.test'),
      context,
      settings,
      [],
      mergedSub,
      () => {},
      undefined,
      {
        exactBloom: mergedExact,
        exactListUrls: [exactUrl],
        subdomainListUrls: [subUrl],
      }
    );
    assert.equal(exactSubResult, null, 'Expected subdomain of exact-only entry NOT to be blocked');

    // Confirm genuine subdomain hit IS blocked
    const trueSubHit = await pipelineFilter.match(
      req,
      makeQuery('sub.tracker.test'),
      context,
      settings,
      [],
      mergedSub,
      () => {},
      undefined,
      {
        exactBloom: mergedExact,
        exactListUrls: [exactUrl],
        subdomainListUrls: [subUrl],
      }
    );
    assert.equal(trueSubHit?.action, 'BLOCK', 'Expected genuine subdomain hit sub.tracker.test to be blocked');

    console.log('[PASS] test_hybrid_bloom_exact.ts');
  } finally {
    rawDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] test_hybrid_bloom_exact.ts:', err);
  process.exit(1);
});
