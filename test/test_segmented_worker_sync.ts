/**
 * @file test_segmented_worker_sync.ts
 * @description End-to-end Cloudflare Worker (`Miniflare` + D1) tests for segmented list synchronization:
 * 1. HTTP Range (`206 Partial Content` + `If-Range`) segmented fetching across segment boundaries.
 * 2. Multi-pass Cron (`syncNextGlobalList`) checkpointing (`global_list_sync_state` & `global_list_blooms_staging`)
 *    without exposing half-built filters prior to final promotion.
 * 3. Automatic clean reset when upstream ETag mutates mid-resume (`HTTP 200` on `If-Range`).
 * 4. Non-Range streaming checkpoint continuation (`skip_rules`).
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { fetchListContent } from "../src/utils/listFetcher";
import { initNodeGlobals } from "../src/serverfull/cache";

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Running Worker (Miniflare + D1) Segmented List Sync Tests...\n");
  initNodeGlobals();

  const repoRoot = path.resolve(__dirname, "..");

  // 1. Build a real Worker module executing production sync & model code inside workerd
  const workerSrc = `
import { syncGlobalList } from ${JSON.stringify(path.join(repoRoot, "src/utils/sync/singleListSync.ts"))};
import { syncNextGlobalList } from ${JSON.stringify(path.join(repoRoot, "src/utils/sync/orchestrator/globalSync.ts"))};
import { ListModel } from ${JSON.stringify(path.join(repoRoot, "src/models/list"))};
import { ListBloomModel } from ${JSON.stringify(path.join(repoRoot, "src/models/listBloom.ts"))};
import { ProfileBloomModel } from ${JSON.stringify(path.join(repoRoot, "src/models/profileBloom.ts"))};
import { BloomFilter } from ${JSON.stringify(path.join(repoRoot, "src/utils/bloom.ts"))};

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);
    const listModel = new ListModel(env.DB);
    const listBloomModel = new ListBloomModel(env.DB);
    const profileBloomModel = new ProfileBloomModel(env.DB);
    const now = Math.floor(Date.now() / 1000);

    if (reqUrl.pathname === "/cron-pass") {
      const targetUrl = reqUrl.searchParams.get("url");
      const profileId = reqUrl.searchParams.get("profileId");
      const maxPerRun = reqUrl.searchParams.get("maxPerRun");
      const maxBytesPerRun = reqUrl.searchParams.get("maxBytesPerRun");
      const segBytes = reqUrl.searchParams.get("segBytes");

      const runEnv = {
        ...env,
        ...(maxPerRun ? { SYNC_MAX_DOMAINS_PER_RUN: maxPerRun } : {}),
        ...(maxBytesPerRun ? { SYNC_MAX_BYTES_PER_RUN: maxBytesPerRun } : {}),
        ...(segBytes ? { SYNC_SEGMENT_BYTES: segBytes } : {})
      };

      const didWork = await syncNextGlobalList(runEnv, ctx);
      const meta = targetUrl ? await listModel.getGlobalListMetadata(targetUrl) : null;
      const checkpoint = targetUrl ? await listModel.getSyncState(targetUrl) : null;
      const listBuf = targetUrl ? await listBloomModel.getListBloom(targetUrl) : null;
      const profileBuf = profileId ? await profileBloomModel.getProfileBloom(profileId) : null;

      const probes = (reqUrl.searchParams.get("probes") || "").split(",").filter(Boolean);
      const probeResults: Record<string, boolean> = {};
      if (profileBuf && probes.length > 0) {
        const bf = BloomFilter.fromUint8Array(new Uint8Array(profileBuf));
        for (const p of probes) {
          probeResults[p] = bf.test(p);
        }
      }

      return new Response(
        JSON.stringify({
          didWork,
          meta,
          checkpoint: checkpoint
            ? {
                segment_index: checkpoint.segment_index,
                next_byte_offset: checkpoint.next_byte_offset,
                skip_rules: checkpoint.skip_rules,
                supports_range: checkpoint.supports_range,
                total_rules: checkpoint.stats.total_rules,
                total_bytes: checkpoint.total_bytes
              }
            : null,
          hasListBloom: !!listBuf,
          hasProfileBloom: !!profileBuf,
          probeResults
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    if (reqUrl.pathname === "/sync-url") {
      const targetUrl = reqUrl.searchParams.get("url");
      const allowPartial = reqUrl.searchParams.get("partial") === "1";
      const maxPerRun = reqUrl.searchParams.get("maxPerRun");
      const runEnv = maxPerRun ? { ...env, SYNC_MAX_DOMAINS_PER_RUN: maxPerRun } : env;

      const res = await syncGlobalList(targetUrl, runEnv, listModel, listBloomModel, now, { allowPartial });
      const meta = await listModel.getGlobalListMetadata(targetUrl);
      const checkpoint = await listModel.getSyncState(targetUrl);
      const buf = await listBloomModel.getListBloom(targetUrl);
      const probes = (reqUrl.searchParams.get("probes") || "").split(",").filter(Boolean);
      const probeResults: Record<string, boolean> = {};
      if (buf && probes.length > 0) {
        const bf = BloomFilter.fromUint8Array(new Uint8Array(buf));
        for (const p of probes) {
          probeResults[p] = bf.test(p);
        }
      }
      return new Response(
        JSON.stringify({
          res,
          meta,
          checkpoint: checkpoint
            ? {
                segment_index: checkpoint.segment_index,
                next_byte_offset: checkpoint.next_byte_offset,
                skip_rules: checkpoint.skip_rules,
                supports_range: checkpoint.supports_range,
                total_rules: checkpoint.stats.total_rules
              }
            : null,
          probeResults
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("ok");
  }
};
`;

  const bundled = await build({
    stdin: { contents: workerSrc, resolveDir: repoRoot, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "cloudflare:*"]
  });

  // 2. Test HTTP Range boundary alignment & If-Range reset directly via fetchListContent + local mock fetch
  console.log("1. Testing Range boundary line-realignment and If-Range ETag reset...");
  {
    const sampleDomains = Array.from({ length: 6000 }, (_, i) => `nrd-domain-${String(i).padStart(4, "0")}.example`).join("\n") + "\n";
    const sampleBytes = new TextEncoder().encode(sampleDomains);
    const originalFetch = globalThis.fetch;
    let rangeHeaderCount = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rangeHeader = headers.get("Range");
      if (!rangeHeader) {
        return new Response(sampleBytes, {
          status: 200,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Length": String(sampleBytes.byteLength),
            ETag: '"range-v1"',
            "Content-Type": "text/plain"
          }
        });
      }
      rangeHeaderCount++;
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
      const start = parseInt(m[1], 10);
      const end = Math.min(parseInt(m[2], 10), sampleBytes.byteLength - 1);
      const slice = sampleBytes.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${sampleBytes.byteLength}`,
          "Content-Length": String(slice.byteLength),
          ETag: '"range-v1"',
          "Content-Type": "text/plain"
        }
      });
    }) as any;

    try {
      const collected: string[] = [];
      const res = await fetchListContent(
        "http://93.184.216.34/nrd-range.csv",
        1024 * 1024,
        15000,
        (rule) => {
          if (rule.domain) collected.push(rule.domain);
        },
        {
          // Exercise 64 KB segments (~168 KB total -> 3 HTTP Range slices with unaligned line boundaries)
          segmentBytes: 64 * 1024
        }
      );
      assert.strictEqual(res.error, null);
      assert.strictEqual(res.count, 6000);
      assert.strictEqual(collected.length, 6000);
      assert.strictEqual(collected[0], "nrd-domain-0000.example");
      assert.strictEqual(collected[5999], "nrd-domain-5999.example");
      assert.ok(rangeHeaderCount > 1, `Expected multiple Range fetches, got ${rangeHeaderCount}`);
      console.log(`   ✓ Range-segmented fetch reassembled 6000 domains cleanly across ${rangeHeaderCount} segments.`);

      // Verify If-Range reset when upstream version flips during resume
      let resetCalled = false;
      const updatedBody = new TextEncoder().encode("fresh-zero.example\nfresh-one.example\n");
      globalThis.fetch = (async () =>
        new Response(updatedBody, {
          status: 200,
          headers: { ETag: '"range-v2"', "Content-Type": "text/plain" }
        })) as any;

      const resumed: string[] = [];
      const resReset = await fetchListContent(
        "http://93.184.216.34/nrd-range.csv",
        1024 * 1024,
        15000,
        (rule) => {
          if (rule.domain) resumed.push(rule.domain);
        },
        {
          startByteOffset: 5000,
          initialTotalBytes: 5000,
          etag: '"range-v1"',
          onReset: () => {
            resetCalled = true;
          }
        }
      );
      assert.strictEqual(resetCalled, true, "onReset must fire when upstream responds HTTP 200 during Range resume");
      assert.strictEqual(resReset.count, 2);
      assert.deepStrictEqual(resumed, ["fresh-zero.example", "fresh-one.example"]);
      console.log("   ✓ Mid-resume upstream mutation triggered clean reset from byte 0.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 3. Boot real Miniflare (workerd + D1) against a local Range-capable & non-Range HTTP server
  //    Wait: use 93.184.216.34? No, validator.ts blocks 127.0.0.1! Wait — check SSRF in workerd:
  //    Let's verify whether validator allows public IPs and if local tests should use Miniflare fetch interception or mock server!
  console.log("2. Booting Miniflare (workerd + D1) and verifying multi-pass Cron checkpointing...");
  const payload3000 = Array.from({ length: 3000 }, (_, i) => `segdom-${String(i).padStart(4, "0")}.test`).join("\n") + "\n";

  // Inject fetch interceptor directly inside worker test harness so workerd stays 100% deterministic & SSRF-compliant
  const wrappedWorkerScript = `
const ORIGINAL_FETCH = globalThis.fetch;
const PAYLOAD_BYTES = new TextEncoder().encode(${JSON.stringify(payload3000)});
globalThis.fetch = async (input, init) => {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (urlStr === "http://93.184.216.34/range-nrd.csv") {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get("Range");
    if (!range) {
      return new Response(PAYLOAD_BYTES, {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(PAYLOAD_BYTES.byteLength),
          ETag: "\\"worker-seg-v1\\"",
          "Content-Type": "text/plain"
        }
      });
    }
    const m = /^bytes=(\\d+)-(\\d+)$/.exec(range);
    const start = parseInt(m[1], 10);
    const end = Math.min(parseInt(m[2], 10), PAYLOAD_BYTES.byteLength - 1);
    const slice = PAYLOAD_BYTES.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": "bytes " + start + "-" + end + "/" + PAYLOAD_BYTES.byteLength,
        "Content-Length": String(slice.byteLength),
        ETag: "\\"worker-seg-v1\\"",
        "Content-Type": "text/plain"
      }
    });
  }
  if (urlStr === "http://93.184.216.34/stream-nrd.txt") {
    return new Response(PAYLOAD_BYTES, {
      status: 200,
      headers: {
        ETag: "\\"worker-stream-v1\\"",
        "Content-Type": "text/plain"
      }
    });
  }
  return ORIGINAL_FETCH(input, init);
};
` + bundled.outputFiles[0].text;

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: wrappedWorkerScript,
      compatibilityDate: "2026-02-28",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "test-seg-db" },
      bindings: {
        SYNC_TIMEOUT_MS: "120000",
        MAX_SYNC_DOMAINS: "100000",
        MAX_LIST_DOMAINS: "100000",
        MAX_LIST_BYTES: "67108864",
        SYNC_SEGMENT_BYTES: "4194304",
        BLOOM_FALSE_POSITIVE_RATE: "0.001"
      }
    } as any)
  );

  try {
    const db = await mf.getD1Database("DB");
    const migDir = path.join(repoRoot, "migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      const sql = fs.readFileSync(path.join(migDir, f), "utf8").replace(/\r\n/g, "\n");
      for (const stmt of unstable_splitSqlQuery(sql)) {
        const t = stmt.trim();
        if (t) await db.prepare(t).run();
      }
    }

    // Seed user, profile, and Range-capable list subscription
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare("INSERT INTO users (id, username, hashed_password, role, created_at, timezone, locale) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind("u_seg", "seguser", "hash", "user", nowSec, "UTC", "en-US")
      .run();
    await db
      .prepare("INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("p_seg", "u_seg", "Segmented Profile", "{}", nowSec, nowSec)
      .run();

    const rangeUrl = "http://93.184.216.34/range-nrd.csv";
    await db
      .prepare("INSERT INTO lists (profile_id, url, is_system, enabled) VALUES (?, ?, 0, 1)")
      .bind("p_seg", rangeUrl)
      .run();

    // Pass 1 & Pass 2: 1200 rules per Cron pass (3 passes total for 3000 rules)
    const p1 = (await (
      await mf.dispatchFetch(
        `http://localhost/cron-pass?url=${encodeURIComponent(rangeUrl)}&profileId=p_seg&maxPerRun=1200&probes=segdom-0000.test,segdom-1500.test,segdom-2999.test`
      )
    ).json()) as any;
    assert.strictEqual(p1.didWork, true);
    assert.ok(p1.checkpoint && p1.checkpoint.segment_index === 1);
    assert.strictEqual(p1.checkpoint.supports_range, true);
    assert.strictEqual(p1.checkpoint.total_rules, 1200);
    assert.ok(p1.checkpoint.next_byte_offset > 0, "Expected non-zero Range resume byte offset");
    assert.strictEqual(p1.hasProfileBloom, false, "Profile bloom must NOT promote until final segment completes");
    console.log("   ✓ Worker Cron Pass 1 checkpointed at 1,200 rules without premature promotion.");

    const p2 = (await (
      await mf.dispatchFetch(
        `http://localhost/cron-pass?url=${encodeURIComponent(rangeUrl)}&profileId=p_seg&maxPerRun=1200`
      )
    ).json()) as any;
    assert.strictEqual(p2.didWork, true);
    assert.ok(p2.checkpoint && p2.checkpoint.segment_index === 2);
    assert.strictEqual(p2.checkpoint.total_rules, 2400);
    assert.strictEqual(p2.hasProfileBloom, false);
    console.log("   ✓ Worker Cron Pass 2 checkpointed at 2,400 rules cleanly.");

    const p3 = (await (
      await mf.dispatchFetch(
        `http://localhost/cron-pass?url=${encodeURIComponent(rangeUrl)}&profileId=p_seg&maxPerRun=1200&probes=segdom-0000.test,segdom-1500.test,segdom-2999.test,clean-safe.example`
      )
    ).json()) as any;
    assert.strictEqual(p3.didWork, true);
    assert.strictEqual(p3.checkpoint, null, "Checkpoint must be cleaned up upon final completion");
    assert.strictEqual(p3.meta?.stats?.total_rules, 3000);
    assert.strictEqual(p3.hasListBloom, true);
    assert.strictEqual(p3.hasProfileBloom, true);
    assert.strictEqual(p3.probeResults["segdom-0000.test"], true);
    assert.strictEqual(p3.probeResults["segdom-1500.test"], true);
    assert.strictEqual(p3.probeResults["segdom-2999.test"], true);
    assert.strictEqual(p3.probeResults["clean-safe.example"], false);
    console.log("   ✓ Worker Cron Pass 3 completed 3,000 rules, promoted profile bloom, and verified edge queries!");

    // Verify Non-Range stream multi-pass checkpoint continuation inside Miniflare
    const streamUrl = "http://93.184.216.34/stream-nrd.txt";
    const s1 = (await (
      await mf.dispatchFetch(
        `http://localhost/sync-url?url=${encodeURIComponent(streamUrl)}&partial=1&maxPerRun=1600`
      )
    ).json()) as any;
    assert.strictEqual(s1.res.partial, true);
    assert.strictEqual(s1.checkpoint?.supports_range, false);
    assert.strictEqual(s1.checkpoint?.skip_rules, 1600);

    const s2 = (await (
      await mf.dispatchFetch(
        `http://localhost/sync-url?url=${encodeURIComponent(streamUrl)}&partial=1&maxPerRun=1600&probes=segdom-0000.test,segdom-2999.test`
      )
    ).json()) as any;
    assert.strictEqual(s2.res.partial, false);
    assert.strictEqual(s2.checkpoint, null);
    assert.strictEqual(s2.meta?.stats?.total_rules, 3000);
    assert.strictEqual(s2.probeResults["segdom-0000.test"], true);
    assert.strictEqual(s2.probeResults["segdom-2999.test"], true);
    console.log("   ✓ Non-Range stream multi-pass skip_rules checkpoint completed 3,000 rules in Miniflare.");
  } finally {
    await mf.dispose();
  }

  console.log("\n======================================================");
  console.log("  ALL WORKER SEGMENTED SYNC TESTS PASSED SUCCESSFULLY!");
  console.log("======================================================");
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
