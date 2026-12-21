/**
 * @file test_security_audit_fixes.ts
 * @description Regression tests for all security audit findings fixed across
 * DNSSEC, Auth/Middleware/Proxy, SSRF/IPv6, FORCE_PQC, List Sync, and DoH fallback.
 */

import assert from "node:assert";
import path from "node:path";
import { isPublicInternetIP, isSafeUrl } from "../src/utils/validator";
import { isForcePqcEnabled } from "../src/utils/tlsConfig";
import { extractClientIp } from "../src/serverfull/http/clientIp";
import { createIpRateLimiter } from "../src/serverfull/dnsCommon";
import {
  buildDNSQuery,
  buildResponse,
  encodeWireDomainName,
  parseWirePacket,
} from "../src/utils/dns";
import {
  clearDnssecZoneCache,
  validateDnsResponseDnssec,
} from "../src/pipeline/resolver/dnssec";
import { fetchListContent } from "../src/utils/listFetcher";
import { handleSystemRequest } from "../src/api/system";
import { getCurrentUser } from "../src/lib/middleware";
import { initNodeGlobals } from "../src/serverfull/cache";
import { cacheUtils } from "../src/utils/cache";
import { DatabaseSync } from "node:sqlite";
import { NodeD1Database, runMigrations } from "../src/serverfull/db";
import type { Env } from "../src/types";

function appendFakeRrsig(packet: Uint8Array, signerName: string, alg: number = 254): Uint8Array {
  const sigPayload = new Uint8Array(18 + encodeWireDomainName(signerName, true).length + 32);
  sigPayload[0] = 0x00;
  sigPayload[1] = 0x01; // A
  sigPayload[2] = alg;
  sigPayload[3] = 2; // labels
  sigPayload[6] = 0x01;
  sigPayload[7] = 0x2c; // ttl 300
  const signerWire = encodeWireDomainName(signerName, true);
  sigPayload.set(signerWire, 18);
  sigPayload.fill(0xaa, 18 + signerWire.length);

  const rr = new Uint8Array(12 + sigPayload.length);
  rr[0] = 0xc0;
  rr[1] = 0x0c; // pointer to QNAME
  rr[2] = 0x00;
  rr[3] = 46; // RRSIG
  rr[4] = 0x00;
  rr[5] = 0x01; // IN
  rr[6] = 0x00;
  rr[7] = 0x00;
  rr[8] = 0x01;
  rr[9] = 0x2c;
  rr[10] = (sigPayload.length >> 8) & 0xff;
  rr[11] = sigPayload.length & 0xff;
  rr.set(sigPayload, 12);

  const out = new Uint8Array(packet.length + rr.length);
  out.set(packet, 0);
  out.set(rr, packet.length);
  const newAn = ((packet[6] << 8) | packet[7]) + 1;
  out[6] = (newAn >> 8) & 0xff;
  out[7] = newAn & 0xff;
  return out;
}

async function testIpv6SsrfPrefixes(): Promise<void> {
  console.log("1. Testing IPv4-compatible & transition IPv6 SSRF prefixes...");
  const blocked = [
    "::7f00:1",
    "::127.0.0.1",
    "::1",
    "::",
    "64:ff9b:1::1",
    "2001::1",
    "2002:7f00:1::",
    "fec0::1",
  ];
  for (const ip of blocked) {
    assert.strictEqual(isPublicInternetIP(ip), false, `IP ${ip} must be blocked as non-public`);
  }
  assert.strictEqual(isSafeUrl("http://[::127.0.0.1]/"), false, "URL [::127.0.0.1] must be blocked");
  assert.strictEqual(isSafeUrl("http://[::7f00:1]/"), false, "URL [::7f00:1] must be blocked");
  assert.strictEqual(isPublicInternetIP("2606:4700:4700::1111"), true, "Public IPv6 must remain allowed");
  console.log("   ✓ IPv6 SSRF prefixes properly blocked");
}

async function testForcePqcEmptyStringFallback(): Promise<void> {
  console.log("2. Testing FORCE_PQC empty-string override handling...");
  assert.strictEqual(
    isForcePqcEnabled({ FORCE_PQC: "", SERVERFULL_FORCE_PQC: "true" }),
    true,
    "Empty FORCE_PQC must fall through to SERVERFULL_FORCE_PQC=true"
  );
  assert.strictEqual(
    isForcePqcEnabled({ FORCE_PQC: "   ", SERVERFULL_FORCE_PQC: true }),
    true,
    "Whitespace FORCE_PQC must fall through to SERVERFULL_FORCE_PQC=true"
  );
  assert.strictEqual(
    isForcePqcEnabled({ FORCE_PQC: "false", SERVERFULL_FORCE_PQC: "true" }),
    false,
    "Explicit FORCE_PQC=false must override SERVERFULL_FORCE_PQC=true"
  );
  console.log("   ✓ FORCE_PQC blank-string fallback verified");
}

async function testXffRightToLeft(): Promise<void> {
  console.log("3. Testing right-to-left X-Forwarded-For extraction...");
  const headers = new Headers({
    "X-Forwarded-For": "198.51.100.99, 203.0.113.42",
  });
  const resolved = extractClientIp(headers, "127.0.0.1");
  assert.strictEqual(resolved, "203.0.113.42", "Must trust rightmost non-proxy hop instead of spoofed leftmost IP");
  console.log("   ✓ Right-to-left XFF parsing verified");
}

async function testDnssecBindingAndBypassFixes(): Promise<void> {
  console.log("4. Testing DNSSEC question/owner/signer binding & depth limit fixes...");
  clearDnssecZoneCache();

  const noopQuery = async (): Promise<Uint8Array> => {
    throw new Error("Should not query trust chain for rejected mismatched packet");
  };

  // Question mismatch -> BOGUS
  const qOther = buildDNSQuery("other.com", "A");
  const respOther = buildResponse(qOther, "A", "93.184.216.34", 300);
  const qMismatch = await validateDnsResponseDnssec("victim.com", respOther, noopQuery, 1797400000, "t1");
  assert.strictEqual(qMismatch.status, "BOGUS", "Mismatched question must return BOGUS");

  // Answer owner mismatch -> BOGUS
  const qVictim = buildDNSQuery("victim.com", "A");
  const respVictim = buildResponse(qVictim, "A", "93.184.216.34", 300);
  // Overwrite answer owner pointer (0xC0 0x0C) with literal "evil.com"
  const parsedVictim = parseWirePacket(respVictim)!;
  const evilName = encodeWireDomainName("evil.com", false);
  const forged = new Uint8Array(
    parsedVictim.questionEnd + evilName.length + (respVictim.length - (parsedVictim.questionEnd + 2))
  );
  forged.set(respVictim.slice(0, parsedVictim.questionEnd), 0);
  forged.set(evilName, parsedVictim.questionEnd);
  forged.set(respVictim.slice(parsedVictim.questionEnd + 2), parsedVictim.questionEnd + evilName.length);
  const ownerMismatch = await validateDnsResponseDnssec("victim.com", forged, noopQuery, 1797400000, "t2");
  assert.strictEqual(ownerMismatch.status, "BOGUS", "Mismatched answer owner must return BOGUS");

  // Unbound signerName (unrelated unsigned domain) -> BOGUS
  const withUnboundSigner = appendFakeRrsig(respVictim, "unrelated.invalid", 8);
  const unboundRes = await validateDnsResponseDnssec("victim.com", withUnboundSigner, noopQuery, 1797400000, "t3");
  assert.strictEqual(unboundRes.status, "BOGUS", "Unrelated signerName must return BOGUS");

  // 11-label signerName bypass attempt -> BOGUS
  const withDeepSigner = appendFakeRrsig(respVictim, "a.b.c.d.e.f.g.h.i.j.k", 8);
  const deepRes = await validateDnsResponseDnssec("victim.com", withDeepSigner, noopQuery, 1797400000, "t4");
  assert.strictEqual(deepRes.status, "BOGUS", "11-label unbound signerName must return BOGUS");

  console.log("   ✓ DNSSEC question/owner/signer binding verified");
}

async function testWsTicketScopeBinding(): Promise<void> {
  console.log("5. Testing ws_ticket path & profileId scope binding...");
  const sqlite = new DatabaseSync(":memory:");
  const db = new NodeD1Database(sqlite) as any;
  await runMigrations(sqlite, path.resolve(__dirname, "..", "migrations"));

  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO users (id, username, hashed_password, role, created_at) VALUES (?, ?, ?, ?, ?)`
    )
    .bind("u1", "alice", "hash", "user", now)
    .run();
  await db
    .prepare(
      `INSERT INTO sessions (id, user_id, created_at, expires_at, is_paused, last_active_at) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind("s1", "u1", now, now + 3600, 0, now)
    .run();

  const env = { DB: db, JWT_SECRET: "test-secret-0123456789abcdef0123456789" } as unknown as Env;
  const cache = (caches as any).default;

  // Store ticket scoped to prof-A
  await cacheUtils.set(cache, "ws_ticket:tkt1", { userId: "u1", sessionId: "s1", profileId: "prof-A" }, 30);

  // Attempt replay on /api/account/me with Upgrade: websocket -> MUST be rejected
  const replayAccount = new Request("http://localhost/api/account/me?ticket=tkt1", {
    headers: { Upgrade: "websocket" },
  });
  assert.strictEqual(await getCurrentUser(replayAccount, env), null, "ws_ticket must not work on /api/account/me");

  // Attempt replay on wrong profile /api/profiles/prof-B/logs/ws -> MUST be rejected
  const replayOtherProfile = new Request("http://localhost/api/profiles/prof-B/logs/ws?ticket=tkt1", {
    headers: { Upgrade: "websocket" },
  });
  assert.strictEqual(await getCurrentUser(replayOtherProfile, env), null, "ws_ticket must not work for another profile");

  // Valid scoped redemption on /api/profiles/prof-A/logs/ws -> MUST succeed once
  const validWs = new Request("http://localhost/api/profiles/prof-A/logs/ws?ticket=tkt1", {
    headers: { Upgrade: "websocket" },
  });
  const redeemed = await getCurrentUser(validWs, env);
  assert.ok(redeemed && redeemed.id === "u1", "ws_ticket must succeed on matching profile logs WS");

  // Second replay -> MUST fail (single-use)
  assert.strictEqual(await getCurrentUser(validWs, env), null, "ws_ticket must be single-use");
  console.log("   ✓ ws_ticket strict scope binding & single-use verified");
}

async function testResolveValidationAndListLineCap(): Promise<void> {
  console.log("6. Testing /api/resolve validation & listFetcher single-line cap...");
  const env = {} as unknown as Env;
  const badReq = new Request("http://localhost/api/resolve?name=invalid%20domain!!$");
  const badRes = await handleSystemRequest(badReq, env);
  assert.strictEqual(badRes.status, 400, "/api/resolve must reject invalid hostname syntax");

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      const longLine = "a".repeat(40000) + "\n||blocked.example^\n";
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(longLine));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/plain" } });
    };
    const seen: string[] = [];
    const res = await fetchListContent("https://example.com/list.txt", 1024 * 1024, 10000, (rule) => {
      if (rule.raw) seen.push(rule.raw);
    });
    assert.strictEqual(res.error, null);
    assert.ok(seen.some((r) => r.includes("blocked.example")), "Must continue parsing lines after oversized line");
  } finally {
    globalThis.fetch = origFetch;
  }

  // LRU refresh in createIpRateLimiter
  const allow = createIpRateLimiter(1, 0, 2);
  assert.strictEqual(allow("1.1.1.1"), true);
  assert.strictEqual(allow("2.2.2.2"), true);
  // Touch 1.1.1.1 so 2.2.2.2 becomes LRU
  assert.strictEqual(allow("1.1.1.1"), false);
  // Insert 3.3.3.3 -> should evict 2.2.2.2 (LRU), keeping 1.1.1.1 rate-limited
  assert.strictEqual(allow("3.3.3.3"), true);
  assert.strictEqual(allow("1.1.1.1"), false, "Active IP refreshed on hit must not be evicted by FIFO");
  console.log("   ✓ /api/resolve validation, single-line cap, and LRU rate limiter verified");
}

async function runAll(): Promise<void> {
  initNodeGlobals();
  console.log("================================================================");
  console.log("            Security Audit Fix Regression Test Suite            ");
  console.log("================================================================\n");

  await testIpv6SsrfPrefixes();
  await testForcePqcEmptyStringFallback();
  await testXffRightToLeft();
  await testDnssecBindingAndBypassFixes();
  await testWsTicketScopeBinding();
  await testResolveValidationAndListLineCap();

  console.log("\nAll security audit fix regression tests passed!");
}

runAll().catch((err) => {
  console.error("Security regression test failed:", err);
  process.exit(1);
});
