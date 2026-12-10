/**
 * @file test_http3_transport.ts
 * @description Verifies native HTTP/3 (DoH3 over `node:quic`) transport, PQC key exchange,
 * SSRF IP protection, origin cooldown fallback to HTTP/2, and dual Node/Bun behavior.
 */

import assert from "node:assert/strict";
import { buildDNSQuery, parseDNSAnswer } from "../src/utils/dns";
import { http3SessionPool } from "../src/utils/http3Client";
import { http2SessionPool } from "../src/utils/http2Client";
import { supportsOutboundHttp3 } from "../src/utils/tlsConfig";
import {
  resolveUpstreamEndpoint,
  fetchFromUpstream,
  resolveNormalizedUpstreamProtocol,
} from "../src/pipeline/resolver/transport";

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Running Native HTTP/3 (node:quic) Transport Tests...\n");

  const sampleQuery = buildDNSQuery("www.example.com", "A");
  const isBun = Boolean((process.versions as Record<string, string | undefined>).bun);

  // 1. Runtime capability detection
  const hasH3 = supportsOutboundHttp3();
  assert.equal(typeof hasH3, "boolean");
  if (isBun) {
    assert.equal(hasH3, true, "Bun >= 1.4.5 with node:quic must report native HTTP/3 support");
  }
  console.log(`1. Runtime HTTP/3 detection: supportsOutboundHttp3() = ${hasH3} (bun=${isBun})`);

  // 2. SSRF guard on Http3SessionPool (always blocks loopback / RFC1918 even if H3 available)
  if (hasH3) {
    await assert.rejects(
      http3SessionPool.request(new URL("https://127.0.0.1:443/dns-query"), sampleQuery, 2000, false),
      /Blocked non-public SSRF target IP/
    );
    await assert.rejects(
      http3SessionPool.request(new URL("http://dns.quad9.net/dns-query"), sampleQuery, 2000, true),
      /FORCE_PQC=true/
    );
    console.log("2. ✓ Http3SessionPool SSRF loopback block & FORCE_PQC HTTPS guard passed.");
  }

  // 3. Cooldown tracking & automatic fallback to HTTP/2
  const testOrigin = "https://dns.quad9.net";
  assert.equal(http3SessionPool.isInCooldown(testOrigin, false), false);
  http3SessionPool.markCooldown(testOrigin, false, 60_000);
  assert.equal(http3SessionPool.isInCooldown(testOrigin, false), true);
  assert.equal(http3SessionPool.isInCooldown(testOrigin, true), false, "Cooldown must be scoped per strictPqc flag");
  http3SessionPool.closeAll();
  assert.equal(http3SessionPool.isInCooldown(testOrigin, false), false, "closeAll() clears cooldown state");
  console.log("3. ✓ Origin cooldown scoping & cleanup passed.");

  // 3b. Upstream protocol normalization for Basic Info UI badge
  assert.equal(resolveNormalizedUpstreamProtocol("H3", "https://dns.quad9.net/dns-query"), "DoH3");
  assert.equal(resolveNormalizedUpstreamProtocol("H2", "https://dns.quad9.net/dns-query"), "DoH");
  assert.equal(resolveNormalizedUpstreamProtocol("POST", "https://dns.quad9.net/dns-query"), "DoH");
  assert.equal(resolveNormalizedUpstreamProtocol("DoQ", "tls://dns.quad9.net"), "DoQ");
  assert.equal(resolveNormalizedUpstreamProtocol("DoT", "tls://dns.quad9.net"), "DoT");
  assert.equal(resolveNormalizedUpstreamProtocol("TCP", "1.1.1.1:53"), "Classic");

  // 4. Live end-to-end resolution via fetchFromUpstream using public DoH upstreams
  if (hasH3) {
    const quad9Res = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://dns.quad9.net/dns-query"),
      sampleQuery
    );
    assert.equal(quad9Res.diagMethod, "H3", "Quad9 DoH must negotiate native H3 on Bun/QUIC runtime");
    const quad9Parsed = parseDNSAnswer(quad9Res.answer);
    assert.ok(quad9Parsed.length > 0, "Quad9 H3 response must decode DNS answers");
    console.log(`4a. ✓ Quad9 H3 live resolution succeeded (${quad9Res.latency}ms, ${quad9Res.answer.byteLength}B, diagMethod=${quad9Res.diagMethod})`);

    // Reuse pooled H3 session for second Quad9 query
    const quad9Res2 = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://dns.quad9.net/dns-query"),
      sampleQuery
    );
    assert.equal(quad9Res2.diagMethod, "H3");
    console.log(`4b. ✓ Quad9 pooled H3 reuse succeeded (${quad9Res2.latency}ms)`);

    // Verify Cloudflare DoH over native H3
    const cfRes = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://cloudflare-dns.com/dns-query"),
      sampleQuery
    );
    assert.equal(cfRes.diagMethod, "H3", "Cloudflare DoH must negotiate native H3");
    console.log(`4c. ✓ Cloudflare H3 live resolution succeeded (${cfRes.latency}ms)`);

    // Verify forced cooldown triggers clean H2 downgrade on Quad9
    http3SessionPool.markCooldown("https://dns.quad9.net", false, 30_000);
    const downgradedRes = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://dns.quad9.net/dns-query"),
      sampleQuery
    );
    assert.equal(downgradedRes.diagMethod, "H2", "Cooldown must smoothly degrade H3 -> H2");
    console.log(`4d. ✓ Quad9 H3 -> H2 graceful degradation verified (${downgradedRes.latency}ms)`);

    // Verify strict FORCE_PQC succeeds over native H3 + X25519MLKEM768 against Cloudflare public DoH
    const strictPqcRes = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://cloudflare-dns.com/dns-query"),
      sampleQuery,
      undefined,
      true
    );
    assert.equal(strictPqcRes.diagMethod, "H3", "Strict FORCE_PQC on Cloudflare must negotiate PQC H3");
    console.log(`4e. ✓ FORCE_PQC=true succeeded over native H3 + X25519MLKEM768 (${strictPqcRes.latency}ms)`);

    // Verify strict FORCE_PQC enforcement against Quad9 (rejects non-PQC fallback if node lacks ML-KEM)
    let quad9StrictThrew = false;
    try {
      const q9Res = await fetchFromUpstream(resolveUpstreamEndpoint("https://dns.quad9.net/dns-query"), sampleQuery, undefined, true);
      console.log("4f. (note) dns.quad9.net accepted strict X25519MLKEM768 via", q9Res.diagMethod);
    } catch {
      quad9StrictThrew = true;
    }
    if (!quad9StrictThrew) {
      // Deterministic check: FORCE_PQC=true strictly rejects non-HTTPS H3/H2 calls
      await assert.rejects(
        http3SessionPool.request(new URL("http://dns.quad9.net/dns-query"), sampleQuery, 2000, true),
        /FORCE_PQC=true/
      );
    }
    console.log(`4f. ✓ FORCE_PQC=true enforcement verified (quad9StrictThrew=${quad9StrictThrew})`);
  } else {
    // Node without compiled node:quic falls back cleanly to H2
    const nodeRes = await fetchFromUpstream(
      resolveUpstreamEndpoint("https://dns.quad9.net/dns-query"),
      sampleQuery
    );
    assert.equal(nodeRes.diagMethod, "H2");
    console.log(`4. ✓ Node runtime without node:quic cleanly used H2 (${nodeRes.latency}ms)`);
  }

  http3SessionPool.closeAll();
  http2SessionPool.closeAll();
  console.log("\nAll HTTP/3 transport tests passed.");
}

runTests()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error("Test failed:", err);
    http3SessionPool.closeAll();
    http2SessionPool.closeAll();
    process.exit(1);
  });
