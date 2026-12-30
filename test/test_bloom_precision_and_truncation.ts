/**
 * @file test_bloom_precision_and_truncation.ts
 * @description Regression tests verifying:
 * 1. Exact truncation diagnostics ("rules" limit vs "bytes" limit — never blaming "64 MB" for rule caps)
 * 2. Elimination of double Bloom insertion on `||domain` rules
 * 3. `hasSubdomainRules = false` guard preventing phantom `External List: ||parent` blocks on exact-only lists (e.g., NRD 7d.txt)
 * 4. Single-list Bloom dimension mismatch invalidation in combineAndPromote
 */

import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeD1Database, runMigrations } from "../src/serverfull/db";
import { ListModel } from "../src/models/list";
import { ListBloomModel } from "../src/models/listBloom";
import { ProfileBloomModel } from "../src/models/profileBloom";
import { ProfileModel } from "../src/models/profile";
import { AdguardRulesModel } from "../src/models/adguardRules";
import { syncGlobalList } from "../src/utils/sync/singleListSync";
import { syncAllListsForProfile } from "../src/utils/sync/orchestrator";
import { combineAndPromote } from "../src/utils/sync/combine";
import { BloomFilter } from "../src/utils/bloom";
import { AdGuardProfileEngine } from "../src/lib/adguard";
import { pipelineFilter } from "../src/pipeline/filter";
import { initNodeGlobals } from "../src/serverfull/cache";
import type { Context, DNSQuery, Env, ExecutionContext, ProfileSettings } from "../src/types";

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Running Bloom Precision & Truncation Diagnostics Tests...\n");
  initNodeGlobals();

  const rawDb = new DatabaseSync(":memory:");
  runMigrations(rawDb, path.resolve(__dirname, "../migrations"));
  const db = new NodeD1Database(rawDb);

  const now = Math.floor(Date.now() / 1000);
  rawDb
    .prepare(
      "INSERT INTO users (id, username, hashed_password, role, created_at, timezone, locale) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run("u_bloom", "bloomtester", "hash", "user", now, "UTC", "en-US");

  const profileModel = new ProfileModel(db);
  const listModel = new ListModel(db);
  const listBloomModel = new ListBloomModel(db);
  const profileBloomModel = new ProfileBloomModel(db);
  const adguardModel = new AdguardRulesModel(db);

  await profileModel.create({
    id: "prof_bloom",
    owner_id: "u_bloom",
    name: "Bloom Test",
    settings: {
      upstream: ["1.1.1.1"],
      ecs: { enabled: false, use_client_ip: false },
      log_retention_days: 7,
      default_policy: "ALLOW",
    },
  });

  const ctx = {
    waitUntil(p: Promise<unknown>) {
      p.catch(() => {});
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  const origFetch = globalThis.fetch;

  try {
    // 1. Test rule-limit truncation vs byte-limit truncation messages
    console.log("1. Testing exact truncation diagnostics (rule limit vs byte limit)...");
    const manyDomainsBody = Array.from({ length: 20 }, (_, i) => `newdomain-${i}.example`).join("\n") + "\n";
    globalThis.fetch = (async () =>
      new Response(manyDomainsBody, {
        status: 200,
        headers: { "Content-Type": "text/plain", ETag: '"trunc-v1"' },
      })) as typeof fetch;

    const ruleCapEnv = {
      DB: db,
      MAX_SYNC_DOMAINS: 1000,
      MAX_LIST_DOMAINS: 5,
      MAX_LIST_BYTES: 64 * 1024 * 1024,
      BLOOM_FALSE_POSITIVE_RATE: 0.0001,
    } as unknown as Env;

    const ruleCapUrl = "http://93.184.216.34/rule-cap-nrd.txt";
    const ruleCapRes = await syncGlobalList(ruleCapUrl, ruleCapEnv, listModel, listBloomModel, now);
    assert.ok(
      ruleCapRes.syncError?.includes("5 rules"),
      `Rule cap truncation must report rule count limit, got: ${ruleCapRes.syncError}`
    );
    assert.ok(
      !ruleCapRes.syncError?.includes("64 MB"),
      `Rule cap truncation must NOT falsely blame 64 MB, got: ${ruleCapRes.syncError}`
    );

    const byteCapEnv = {
      DB: db,
      MAX_SYNC_DOMAINS: 1000,
      MAX_LIST_DOMAINS: 1000,
      MAX_LIST_BYTES: 80,
      BLOOM_FALSE_POSITIVE_RATE: 0.0001,
    } as unknown as Env;

    const byteCapUrl = "http://93.184.216.34/byte-cap-nrd.txt";
    const byteCapRes = await syncGlobalList(byteCapUrl, byteCapEnv, listModel, listBloomModel, now);
    assert.ok(
      byteCapRes.syncError?.includes("MB"),
      `Byte cap truncation must report byte size limit, got: ${byteCapRes.syncError}`
    );
    console.log("   ✓ Rule-cap and byte-cap truncation diagnostics are accurate and distinct.");

    // 2. Test exact-only NRD list sets hasSubdomainRules = false and prevents phantom ||bing.com block
    console.log("2. Testing exact-only list skips parent testPipePipe checks...");
    const exactRules = await adguardModel.getListRules(ruleCapUrl);
    assert.ok(exactRules, "AdGuard rules payload must exist for exact-only list");
    assert.equal(exactRules.hasSubdomainRules, false, "Exact-only list must record hasSubdomainRules = false");

    // Simulate a Bloom filter where `addPipePipe("bing.com")` bits happen to collide inside bitArray
    const collidingBloom = BloomFilter.create(1000, 0.0001);
    collidingBloom.addPipePipe("bing.com");
    collidingBloom.add("exact-bad.example");

    const exactEngine = new AdGuardProfileEngine(exactRules);
    const mockContext = {
      profileId: "prof_bloom",
      protocol: "doh",
      startTime: Date.now(),
      env: ruleCapEnv,
      ctx,
    } as unknown as Context;
    const settings: ProfileSettings = {
      upstream: ["1.1.1.1"],
      ecs: { enabled: false, use_client_ip: false },
      log_retention_days: 7,
      default_policy: "ALLOW",
    };
    const bingQuery: DNSQuery = { name: "www.bing.com", type: "A", raw: new Uint8Array([0, 1]) };

    // Because exactEngine.hasSubdomainBloomRules() === false, www.bing.com MUST NOT walk to ||bing.com!
    const exactMatch = await pipelineFilter.match(
      new Request("https://dns.example/dns-query"),
      bingQuery,
      mockContext,
      settings,
      [],
      collidingBloom,
      () => {},
      exactEngine
    );
    assert.equal(
      exactMatch,
      null,
      "Exact-only profile must NEVER emit a phantom ||bing.com parent block"
    );
    console.log("   ✓ Exact-only lists skip parent testPipePipe checks and eliminate phantom ||parent blocks.");

    // 3. Test ||rule avoids double-insertion into BloomFilter
    console.log("3. Testing ||domain rules insert only once via addPipePipe (no double-insertion)...");
    const adguardUrl = "http://93.184.216.34/sub-adguard.txt";
    globalThis.fetch = (async () =>
      new Response("||single-insert-tracker.example^\n", {
        status: 200,
        headers: { "Content-Type": "text/plain", ETag: '"sub-v1"' },
      })) as typeof fetch;

    const adEnv = {
      DB: db,
      MAX_SYNC_DOMAINS: 100000,
      MAX_LIST_DOMAINS: 100000,
      BLOOM_FALSE_POSITIVE_RATE: 0.0001,
    } as unknown as Env;

    await syncGlobalList(adguardUrl, adEnv, listModel, listBloomModel, now);
    const adBuf = await listBloomModel.getListBloom(adguardUrl);
    assert.ok(adBuf);
    const adFilter = BloomFilter.fromUint8Array(new Uint8Array(adBuf));
    assert.equal(
      adFilter.testPipePipe("single-insert-tracker.example"),
      true,
      "||rule must be indexed under PipePipe seed"
    );
    assert.equal(
      adFilter.test("single-insert-tracker.example"),
      false,
      "||rule must NOT redundantly insert a duplicate bare-domain hash"
    );
    const adRules = await adguardModel.getListRules(adguardUrl);
    assert.equal(adRules?.hasSubdomainRules, true, "AdGuard || list must set hasSubdomainRules = true");
    console.log("   ✓ ||domain rules occupy exactly 1 Bloom entry and propagate hasSubdomainRules = true.");

    // 4. Test single-list combineAndPromote preserves dynamic capacity (matching k) and invalidates mismatched hash count (k)
    console.log("4. Testing single-list combineAndPromote preserves dynamic m_i and invalidates mismatched k...");
    await listModel.addList("prof_bloom", adguardUrl);
    await combineAndPromote(
      "prof_bloom",
      listModel,
      listBloomModel,
      profileBloomModel,
      profileModel,
      ctx,
      now,
      200000, // Different dynamic capacity m_i, same false-positive rate (same k)
      0.0001,
      adEnv
    );
    const preservedMeta = await listModel.getGlobalListMetadata(adguardUrl);
    assert.ok(
      preservedMeta?.stats,
      "Dynamic per-list capacity (matching k) must preserve cached metadata instead of triggering a rebuild loop"
    );

    await combineAndPromote(
      "prof_bloom",
      listModel,
      listBloomModel,
      profileBloomModel,
      profileModel,
      ctx,
      now,
      200000,
      0.01, // Different false-positive rate -> different hash count k
      adEnv
    );
    const clearedMeta = await listModel.getGlobalListMetadata(adguardUrl);
    assert.equal(
      clearedMeta?.etag,
      null,
      "Single-list hash count (k) mismatch must invalidate cached ETag so next sync rebuilds for the new FPR"
    );
    console.log("   ✓ Dynamic capacity preserved; hash count (k) mismatch triggers clean cache invalidation.");

    // 5. Test manual syncAllListsForProfile recovers from stale truncated/mismatched cache without 304 freeze
    console.log("5. Testing syncAllListsForProfile auto-recovery on stale truncated/mismatched cache...");
    const staleUrl = "http://93.184.216.34/stale-nrd.txt";
    await profileModel.create({
      id: "prof_stale",
      owner_id: "u_bloom",
      name: "Stale Recovery Test",
      settings: {
        upstream: ["1.1.1.1"],
        ecs: { enabled: false, use_client_ip: false },
        log_retention_days: 7,
        default_policy: "ALLOW",
      },
    });
    await listModel.addList("prof_stale", staleUrl);
    const staleBloom = BloomFilter.create(500, 0.001);
    await listBloomModel.upsertListBloom(staleUrl, staleBloom.toUint8Array().buffer as ArrayBuffer, now - 100);
    await listModel.updateGlobalListMetadata(
      staleUrl,
      now - 100,
      '"stale-etag"',
      now - 100,
      "List truncated at 64 MB: Maximum list size reached. Excess rules were omitted.",
      {
        total_rules: 500,
        exact_rules: 500,
        subdomain_rules: 0,
        exception_rules: 0,
        rewrite_rules: 0,
        wildcard_rules: 0,
        regex_rules: 0,
        comment_lines: 0,
        unsupported_lines: 0,
        total_bytes: 1024,
        truncated: true,
      }
    );

    let receivedIfNoneMatch: string | undefined;
    let fetchCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount++;
      const headers = (init?.headers || {}) as Record<string, string>;
      receivedIfNoneMatch = headers["If-None-Match"];
      if (receivedIfNoneMatch) {
        return new Response(null, { status: 304 });
      }
      return new Response("stale-recovered-1.example\nstale-recovered-2.example\n", {
        status: 200,
        headers: { "Content-Type": "text/plain", ETag: '"fresh-etag"' },
      });
    }) as typeof fetch;

    const recoveryEnv = {
      DB: db,
      MAX_SYNC_DOMAINS: 1000,
      MAX_LIST_DOMAINS: 1000,
      MAX_LIST_BYTES: 64 * 1024 * 1024,
      BLOOM_FALSE_POSITIVE_RATE: 0.0001,
    } as unknown as Env;

    await syncAllListsForProfile("prof_stale", recoveryEnv, ctx);
    assert.equal(fetchCount, 1, "syncAllListsForProfile must re-fetch stale truncated/mismatched list in one pass");
    assert.equal(
      receivedIfNoneMatch,
      undefined,
      "Stale truncated/mismatched cache recovery must NOT send If-None-Match"
    );
    const recoveredMeta = await listModel.getGlobalListMetadata(staleUrl);
    assert.equal(recoveredMeta?.sync_error, null, "sync_error must be cleared after recovery");
    assert.equal(recoveredMeta?.stats?.truncated, false, "stats.truncated must become false after recovery");
    assert.equal(recoveredMeta?.stats?.total_rules, 2, "Recovered stats must reflect actual rules");
    console.log("   ✓ syncAllListsForProfile cleanly bypassed stale 304 and rebuilt full filter in a single pass.");
  } finally {
    globalThis.fetch = origFetch;
    rawDb.close();
  }

  console.log("\nAll Bloom precision & truncation diagnostic tests passed.");
}

runTests().catch((err: unknown) => {
  console.error("Test failed:", err);
  process.exit(1);
});
