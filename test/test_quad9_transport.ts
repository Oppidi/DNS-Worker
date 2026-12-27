/**
 * @file test_quad9_transport.ts
 * @description Validates HTTP/2 upstream DoH resolution, session reuse, strict error surfacing without silent DoT fallback, and native DoT presets.
 */

import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import tls from "node:tls";
import { resolveUpstreamEndpoint, fetchFromUpstream } from "../src/pipeline/resolver/transport";
import { isSafeUrl } from "../src/utils/validator";
import { http2SessionPool, isHttp2Supported } from "../src/utils/http2Client";
import {
  PQC_PREFERRED_TLS_GROUPS,
  PQC_STRICT_TLS_GROUP,
  resolvePreferredTlsEcdhCurveSync,
  getPqcTlsOptionsSync,
  isForcePqcEnabled,
  supportsOutboundQuic,
  supportsOutboundHttp3
} from "../src/utils/tlsConfig";
import { connectUniversal } from "../src/utils/sockets";
import { getAppUserAgent, getListFetcherUserAgent, getSystemVersion } from "../src/constants/version";

async function runTests(): Promise<void> {
  console.log("================================================================");
  console.log("   Universal HTTP/2 Upstream Transport Verification Test        ");
  console.log("================================================================\n");

  const sampleQueryRaw = new Uint8Array([
    0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x07, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x03, 0x63, 0x6f, 0x6d, 0x00,
    0x00, 0x01, 0x00, 0x01
  ]);

  // 1. Verify URL Safety
  console.log("[1] Testing URL safety for diverse upstream endpoints...");
  assert.strictEqual(isSafeUrl("https://dns11.quad9.net/dns-query"), true);
  assert.strictEqual(isSafeUrl("https://dns.quad9.net/dns-query"), true);
  assert.strictEqual(isSafeUrl("https://cloudflare-dns.com/dns-query"), true);
  assert.strictEqual(isSafeUrl("https://dns.google/dns-query"), true);
  assert.strictEqual(isSafeUrl("h3://security.cloudflare-dns.com/dns-query"), true);
  assert.strictEqual(isSafeUrl("quic://no-ads-malware-typo.freedns.controld.com"), true);
  assert.strictEqual(isSafeUrl("tls://dns.quad9.net"), true);
  assert.strictEqual(isSafeUrl("tcp://9.9.9.11:9953"), true);
  console.log("    ✓ All upstream endpoints validated as safe URLs.");

  // 1b. Verify System Version & Standardized User-Agent
  console.log("\n[1b] Testing standardized User-Agent with real system version...");
  const version = getSystemVersion();
  assert.match(version, /^\d+\.\d+\.\d+/, "System version must follow semantic versioning x.y.z");
  const appUa = getAppUserAgent();
  assert.strictEqual(appUa, `DNS-Worker/${version}`, "App User-Agent must use real version x.y.z");
  const listUa = getListFetcherUserAgent();
  assert.ok(listUa.startsWith(`DNS-Worker/${version}`), "List fetcher User-Agent must use real version x.y.z");
  console.log(`    ✓ Validated User-Agent: ${appUa}`);
  console.log(`    ✓ Validated List User-Agent: ${listUa}`);

  // 2. Verify Endpoint Resolution (Clean, no hardcoded isQuad9Doh)
  console.log("\n[2] Testing clean endpoint resolution (agnostic, zero hardcoding)...");
  const epDns11 = resolveUpstreamEndpoint("https://dns11.quad9.net/dns-query");
  assert.strictEqual(epDns11.diagMethod, "POST");
  assert.strictEqual(epDns11.effectiveUrl, "https://dns11.quad9.net/dns-query");
  console.log(`    ✓ https://dns11.quad9.net/dns-query preserved as universal DoH endpoint`);

  const epDnsStandard = resolveUpstreamEndpoint("https://dns.quad9.net/dns-query");
  assert.strictEqual(epDnsStandard.diagMethod, "POST");
  assert.strictEqual(epDnsStandard.effectiveUrl, "https://dns.quad9.net/dns-query");
  console.log(`    ✓ https://dns.quad9.net/dns-query preserved as universal DoH endpoint`);

  const epQuad9Dot = resolveUpstreamEndpoint("tls://dns.quad9.net");
  assert.strictEqual(epQuad9Dot.diagMethod, "DoT");
  assert.strictEqual(epQuad9Dot.diagTarget, "tls://dns.quad9.net:853");
  console.log(`    ✓ tls://dns.quad9.net resolved as native DoT preset endpoint`);

  const epCf = resolveUpstreamEndpoint("https://cloudflare-dns.com/dns-query");
  assert.strictEqual(epCf.diagMethod, "POST");
  assert.strictEqual(epCf.effectiveUrl, "https://cloudflare-dns.com/dns-query");
  console.log(`    ✓ https://cloudflare-dns.com/dns-query preserved as universal DoH endpoint`);

  const epCfH3 = resolveUpstreamEndpoint("h3://security.cloudflare-dns.com/dns-query");
  assert.strictEqual(epCfH3.diagMethod, "DoH3");
  assert.strictEqual(epCfH3.diagTarget, "h3://security.cloudflare-dns.com/dns-query");
  assert.strictEqual(epCfH3.effectiveUrl, "https://security.cloudflare-dns.com/dns-query");
  console.log(`    ✓ h3://security.cloudflare-dns.com/dns-query resolved with DoH3 priority`);

  // 3. Verify H2 runtime detection
  console.log("\n[3] Verifying runtime HTTP/2 support detection...");
  const h2Available = isHttp2Supported();
  assert.strictEqual(h2Available, true, "HTTP/2 should be natively supported in Node.js environment");
  console.log(`    ✓ isHttp2Supported() = ${h2Available}`);

  // 4. Live query against Quad9 DoH (H3 preferred when supported, H2 otherwise)
  const h3Capable = supportsOutboundHttp3();
  const assertExpectedDiagMethod = (diagMethod: string | undefined, label: string) => {
    if (h3Capable) {
      assert.ok(diagMethod === "H3" || diagMethod === "H2", `${label}: expected H3 or H2, got ${diagMethod}`);
    } else {
      assert.strictEqual(diagMethod, "H2", `${label}: must use native HTTP/2 for DoH when HTTP/3 is unavailable`);
    }
  };

  console.log(`\n[4] Testing live DoH query against Quad9 (https://dns.quad9.net/dns-query) via ${h3Capable ? 'H3/H2' : 'H2'}...`);
  try {
    const resQuad9 = await fetchFromUpstream(epDnsStandard, sampleQueryRaw);
    assert.ok(resQuad9.answer.length > 0, "Quad9 DoH must return wire answer");
    assertExpectedDiagMethod(resQuad9.diagMethod, "Quad9");
    console.log(`    ✓ Quad9 ${resQuad9.diagMethod} query succeeded! Latency: ${resQuad9.latency}ms, Answer size: ${resQuad9.answer.length} bytes`);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn(`    ⚠ Live network test failed or skipped (network dependency):`, errorMsg);
  }

  // 5. Live query against Quad9 ECS DoH (https://dns11.quad9.net/dns-query)
  console.log(`\n[5] Testing live DoH query against Quad9 ECS (https://dns11.quad9.net/dns-query) via ${h3Capable ? 'H3/H2' : 'H2'}...`);
  try {
    const resDns11 = await fetchFromUpstream(epDns11, sampleQueryRaw);
    assert.ok(resDns11.answer.length > 0, "Quad9 ECS DoH must return wire answer");
    assertExpectedDiagMethod(resDns11.diagMethod, "Quad9 ECS");
    console.log(`    ✓ Quad9 ECS ${resDns11.diagMethod} query succeeded! Latency: ${resDns11.latency}ms, Answer size: ${resDns11.answer.length} bytes`);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn(`    ⚠ Live network test failed or skipped (network dependency):`, errorMsg);
  }

  // 6. Live query against Cloudflare DoH
  console.log(`\n[6] Testing live DoH query against Cloudflare (https://cloudflare-dns.com/dns-query) via ${h3Capable ? 'H3/H2' : 'H2'}...`);
  try {
    const resCf = await fetchFromUpstream(epCf, sampleQueryRaw);
    assert.ok(resCf.answer.length > 0, "Cloudflare DoH must return wire answer");
    assertExpectedDiagMethod(resCf.diagMethod, "Cloudflare");
    console.log(`    ✓ Cloudflare ${resCf.diagMethod} query succeeded! Latency: ${resCf.latency}ms, Answer size: ${resCf.answer.length} bytes`);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn(`    ⚠ Live network test failed or skipped (network dependency):`, errorMsg);
  }

  // 7. Loopback/private upstreams are blocked by the SSRF guard before any connection is made,
  //    and the HTTP/2 client surfaces upstream error statuses (e.g. 505) instead of masking them
  console.log("\n[7] Testing SSRF blocking of a loopback DoH upstream and HTTP/2 error status surfacing...");
  let mockRequests = 0;
  const server = http2.createServer((req, res) => {
    mockRequests++;
    res.writeHead(505, { "content-type": "text/html" });
    res.end("<html><body>This server requires HTTP/2</body></html>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const serverPort = (server.address() as any).port;

  const mockEndpoint = {
    effectiveUrl: `http://127.0.0.1:${serverPort}/dns-query`,
    diagMethod: "POST",
    diagTarget: `http://127.0.0.1:${serverPort}/dns-query`
  };

  try {
    await assert.rejects(
      fetchFromUpstream(mockEndpoint, sampleQueryRaw),
      /Blocked unsafe upstream URL/,
      "Loopback DoH upstream must be blocked by the SSRF guard"
    );
    assert.strictEqual(mockRequests, 0, "Blocked upstream must not receive any request");
    console.log("    ✓ Loopback DoH upstream blocked before connecting");

    const h2Res = await http2SessionPool.request(new URL(mockEndpoint.effectiveUrl), sampleQueryRaw, 5000);
    assert.strictEqual(h2Res.status, 505, "HTTP/2 client must surface the upstream 505 status");
    console.log("    ✓ HTTP/2 client surfaced upstream status 505");
  } finally {
    server.close();
  }

  // 8. The HTTP/2 client does not downgrade to HTTP/1.1 when an upstream only speaks HTTP/1.1
  console.log("\n[8] Testing that the HTTP/2 client fails against an HTTP/1.1-only upstream instead of downgrading...");
  const http1Server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/dns-message" });
    res.end();
  });
  await new Promise<void>((resolve) => http1Server.listen(0, "127.0.0.1", resolve));
  const http1Port = (http1Server.address() as any).port;
  try {
    await assert.rejects(
      http2SessionPool.request(new URL(`http://127.0.0.1:${http1Port}/dns-query`), sampleQueryRaw, 2000),
      "HTTP/2 request to an HTTP/1.1-only upstream must fail"
    );
    console.log("    ✓ HTTP/2 request to HTTP/1.1-only upstream failed as expected");
  } finally {
    http1Server.close();
  }

  // 9. Verify PQC-first TLS key exchange negotiation and graceful downgrade
  console.log("\n[9] Testing PQC-first TLS key exchange negotiation and downgrade fallback...");
  assert.strictEqual(typeof supportsOutboundQuic(), "boolean");
  assert.strictEqual(typeof supportsOutboundHttp3(), "boolean");
  const preferredCurve = resolvePreferredTlsEcdhCurveSync(tls);
  if (preferredCurve === PQC_PREFERRED_TLS_GROUPS) {
    const cert = fs.readFileSync("test/fixtures/tls/test_cert.pem");
    const key = fs.readFileSync("test/fixtures/tls/test_key.pem");
    const pqcServer = tls.createServer({ cert, key, ecdhCurve: preferredCurve }, () => {});
    const classicServer = tls.createServer({ cert, key, ecdhCurve: "X25519" }, () => {});
    await Promise.all([
      new Promise<void>((resolve) => pqcServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => classicServer.listen(0, "127.0.0.1", resolve))
    ]);
    const pqcPort = (pqcServer.address() as any).port;
    const classicPort = (classicServer.address() as any).port;
    const connectAndInspect = (port: number) =>
      new Promise<{ protocol: string | null; groupName?: string }>((resolve, reject) => {
        const sock = tls.connect(
          { host: "127.0.0.1", port, ca: cert, servername: "test.dns.local", rejectUnauthorized: true, ecdhCurve: preferredCurve },
          () => {
            const info = sock.getEphemeralKeyInfo() as { name?: string } | null;
            const res = { protocol: sock.getProtocol(), groupName: info?.name };
            sock.end();
            resolve(res);
          }
        );
        sock.on("error", reject);
      });
    try {
      const isBun = Boolean((process.versions as Record<string, string | undefined>).bun);
      const negotiatedPqc = await connectAndInspect(pqcPort);
      assert.strictEqual(negotiatedPqc.protocol, "TLSv1.3");
      if (!isBun || negotiatedPqc.groupName !== undefined) {
        assert.strictEqual(negotiatedPqc.groupName, "X25519MLKEM768", "PQC hybrid group X25519MLKEM768 must be negotiated first");
      }
      const negotiatedFallback = await connectAndInspect(classicPort);
      assert.strictEqual(negotiatedFallback.protocol, "TLSv1.3");
      if (!isBun || negotiatedFallback.groupName !== undefined) {
        assert.strictEqual(negotiatedFallback.groupName, "X25519", "Non-PQC peer must gracefully downgrade to X25519");
      }
      console.log(`    ✓ PQC TLS handshake negotiated ${negotiatedPqc.groupName ?? 'TLSv1.3/PQC'} and downgraded cleanly for classic peer (${negotiatedFallback.groupName ?? 'TLSv1.3/X25519'})`);
    } finally {
      pqcServer.close();
      classicServer.close();
    }
  } else {
    console.log(`    ✓ Runtime OpenSSL fell back safely to ${preferredCurve}`);
  }

  // 10. Verify FORCE_PQC strict enforcement (rejects plaintext upstreams & non-PQC TLS peers)
  console.log("\n[10] Testing FORCE_PQC strict enforcement...");
  assert.strictEqual(isForcePqcEnabled({ FORCE_PQC: true }), true);
  assert.strictEqual(isForcePqcEnabled({ FORCE_PQC: "1" }), true);
  assert.strictEqual(isForcePqcEnabled({ FORCE_PQC: "false" }), false);
  await assert.rejects(
    fetchFromUpstream(resolveUpstreamEndpoint("tcp://1.1.1.1:53"), sampleQueryRaw, undefined, true),
    /FORCE_PQC=true/
  );
  await assert.rejects(
    connectUniversal({ hostname: "1.1.1.1", port: 53, secureTransport: "off", forcePqc: true }),
    /FORCE_PQC=true/
  );

  if (preferredCurve === PQC_PREFERRED_TLS_GROUPS) {
    const strictOpts = getPqcTlsOptionsSync(tls, true);
    assert.strictEqual(strictOpts.ecdhCurve, PQC_STRICT_TLS_GROUP);
    assert.strictEqual(strictOpts.minVersion, "TLSv1.3");
    const cert = fs.readFileSync("test/fixtures/tls/test_cert.pem");
    const key = fs.readFileSync("test/fixtures/tls/test_key.pem");
    const strictServer = tls.createServer({ cert, key, ...strictOpts }, () => {});
    const classicOnlyServer = tls.createServer({ cert, key, ecdhCurve: "X25519" }, () => {});
    await Promise.all([
      new Promise<void>((resolve) => strictServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => classicOnlyServer.listen(0, "127.0.0.1", resolve))
    ]);
    const strictPort = (strictServer.address() as any).port;
    const classicOnlyPort = (classicOnlyServer.address() as any).port;
    const dialTls = (port: number, opts: tls.ConnectionOptions) =>
      new Promise<string | undefined>((resolve, reject) => {
        const sock = tls.connect({ host: "127.0.0.1", port, ca: cert, servername: "test.dns.local", ...opts }, () => {
          const info = sock.getEphemeralKeyInfo() as { name?: string } | null;
          sock.end();
          resolve(info?.name);
        });
        sock.on("error", reject);
      });
    try {
      const isBun = Boolean((process.versions as Record<string, string | undefined>).bun);
      const okGroup = await dialTls(strictPort, strictOpts);
      if (!isBun || okGroup !== undefined) {
        assert.strictEqual(okGroup, "X25519MLKEM768");
      }
      await assert.rejects(dialTls(strictPort, { ecdhCurve: "X25519" }), "Strict PQC server must reject classic client");
      await assert.rejects(dialTls(classicOnlyPort, strictOpts), "Strict PQC client must reject classic server");
      console.log("    ✓ FORCE_PQC strictly enforced X25519MLKEM768 on inbound & outbound TLS and blocked plaintext upstreams");
    } finally {
      strictServer.close();
      classicOnlyServer.close();
    }
  }

  // 11. Regression: HTTP/2 timeout and GOAWAY evict & destroy stalled sessions so subsequent queries recover
  console.log("\n[11] Testing HTTP/2 timeout & GOAWAY session eviction and recovery...");
  let h2Attempt = 0;
  const flakyH2Server = http2.createServer((req, res) => {
    h2Attempt++;
    if (h2Attempt === 1) {
      // Intentionally stall the first request past the client timeout
      req.on("data", () => {});
      return;
    }
    res.writeHead(200, { "content-type": "application/dns-message" });
    res.end(sampleQueryRaw);
  });
  await new Promise<void>((resolve) => flakyH2Server.listen(0, "127.0.0.1", resolve));
  const flakyPort = (flakyH2Server.address() as any).port;
  const flakyUrl = new URL(`http://127.0.0.1:${flakyPort}/dns-query`);
  try {
    const firstSession = await http2SessionPool.getSession(flakyUrl.origin, false);
    await assert.rejects(
      http2SessionPool.request(flakyUrl, sampleQueryRaw, 150, false),
      /HTTP\/2 Request Timeout \(150ms\)/,
      "Stalled HTTP/2 request must reject on timeout"
    );
    assert.strictEqual(firstSession.destroyed, true, "Timed-out HTTP/2 session must be destroyed and evicted");

    const recovered = await http2SessionPool.request(flakyUrl, sampleQueryRaw, 1500, false);
    assert.strictEqual(recovered.status, 200, "Subsequent request must recover on a fresh HTTP/2 session");
    const secondSession = await http2SessionPool.getSession(flakyUrl.origin, false);
    assert.notStrictEqual(secondSession, firstSession, "Pool must replace the timed-out session");

    // Emit goaway locally on the active session and verify immediate eviction + destroy
    secondSession.emit("goaway", 0, 0, Buffer.alloc(0));
    assert.strictEqual(secondSession.destroyed, true, "Session receiving GOAWAY must be destroyed and evicted");
    console.log("    ✓ HTTP/2 timeout and GOAWAY evicted/destroyed stale sessions and recovered cleanly");
  } finally {
    http2SessionPool.closeAll();
    flakyH2Server.close();
  }

  // 12. Regression: HTTP/2 stream closing without valid :status rejects & evicts instead of returning status 0
  console.log("\n[12] Testing HTTP/2 missing :status rejection and eviction...");
  const { EventEmitter } = await import("node:events");
  const fakeOrigin = "https://missing-status.invalid";
  const fakePoolKey = `${fakeOrigin}|pref`;
  const fakeSession: any = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    destroy() {
      this.destroyed = true;
      this.closed = true;
    },
    request() {
      const req: any = Object.assign(new EventEmitter(), {
        write() {},
        end() {
          queueMicrotask(() => req.emit("end"));
        },
        destroy() {}
      });
      return req;
    }
  });
  (http2SessionPool as any).sessions.set(fakePoolKey, fakeSession);
  await assert.rejects(
    http2SessionPool.request(new URL(`${fakeOrigin}/dns-query`), sampleQueryRaw, 1000, false),
    /without valid response status/,
    "HTTP/2 stream ending without :status must reject instead of resolving status 0"
  );
  assert.strictEqual(fakeSession.destroyed, true, "Poisoned HTTP/2 session returning status 0 must be destroyed");
  console.log("    ✓ HTTP/2 missing :status rejected and destroyed the poisoned session");

  // Clean up pooled H2 sessions
  http2SessionPool.closeAll();

  console.log("\n================================================================");
  console.log("   ALL UNIVERSAL HTTP/2 TRANSPORT TESTS PASSED!                 ");
  console.log("================================================================\n");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
