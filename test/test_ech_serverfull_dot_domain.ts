/**
 * @file test_ech_serverfull_dot_domain.ts
 * @description Validates ECH behavior for SERVERFULL_DOT_DOMAIN, DDR queries, and Cloudflare IP domains.
 * Ensures no unintended `ech=` parameters are synthesized when ECH rewrite is off or when no custom ECH is configured.
 */

import assert from "node:assert";
import { processBestEffortEch } from "../src/pipeline/resolver/ech";
import { buildDNSQuery, buildResponse, parseDNSAnswer } from "../src/utils/dns";
import { Context, DNSQuery, ProfileSettings } from "../src/types";
import { updateActiveCfProxyCidrs, extractEchPublicName, setEchAcceptanceProbeOverride, clearEchSupportCache } from "../src/utils/ech";
import { CLOUDFLARE_DEFAULT_ECH_BASE64 } from "../src/utils/ech/constants";

async function runTests() {
  console.log("-------------------------------------------------------------------");
  console.log("Testing processBestEffortEch for SERVERFULL_DOT_DOMAIN & ECH Rewrite");
  console.log("-------------------------------------------------------------------");

  // Pre-seed Cloudflare CIDRs to prevent outbound HTTP fetches in test
  updateActiveCfProxyCidrs(["104.16.0.0/13", "172.64.0.0/13"]);

  const serverDomain = "user.example.com";
  const dummyRequest = new Request("https://example.com/dns-query");

  // Mock probe resolver that returns 1.2.3.4 (VPS non-Cloudflare IP) for user.example.com
  // and 104.16.1.1 (Cloudflare IP) for cf.example.com
  const mockProbeResolver = async (
    _req: Request,
    query: DNSQuery
  ): Promise<any> => {
    if (query.name === "cf.example.com") {
      const { buildResponse } = await import("../src/utils/dns");
      return {
        answer: buildResponse(query.raw, "A", "104.16.1.1", 300, 0),
        latency: 5
      };
    }
    const { buildResponse } = await import("../src/utils/dns");
    return {
      answer: buildResponse(query.raw, "A", "1.2.3.4", 300, 0),
      latency: 5
    };
  };

  // Mock DB with preloaded CIDRs
  const mockDb = {
    prepare: (sql: string) => ({
      bind: (...args: any[]) => ({
        first: async () => {
          if (args[0] === "cf_proxy_cidrs") {
            return { value: JSON.stringify(["104.16.0.0/13", "172.64.0.0/13"]) };
          }
          if (args[0] === "cf_active_ech_config") {
            // Must be a valid ECHConfigList: buildCloudflareEchConfig prefers the cached active config.
            return { value: CLOUDFLARE_DEFAULT_ECH_BASE64 };
          }
          return null;
        },
        run: async () => ({ meta: {} }),
        all: async () => ({ results: [] })
      }),
      first: async () => null,
      run: async () => ({ meta: {} }),
      all: async () => ({ results: [] })
    })
  } as any;

  const createTestContext = (envProps: Record<string, any>): Context => ({
    env: envProps as any,
    profileId: "test-profile",
    startTime: Date.now(),
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} } as any
  });

  const createTestSettings = (echEnabled: boolean): ProfileSettings => ({
    upstream: ["https://1.1.1.1/dns-query"],
    default_policy: "ALLOW",
    log_retention_days: 7,
    ecs: { enabled: true, use_client_ip: true },
    best_effort_ech: { enabled: echEnabled }
  });

  // ---------------------------------------------------------------------------
  // Test 1: SERVERFULL_DOT_DOMAIN with ECH Rewrite OFF (default profile settings)
  // Expected: NO ech= synthesized.
  // ---------------------------------------------------------------------------
  console.log("1. Testing SERVERFULL_DOT_DOMAIN with ECH Rewrite OFF (default)...");
  {
    const queryRaw = buildDNSQuery(serverDomain, "HTTPS");
    const query: DNSQuery = { name: serverDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      DB: mockDb
    });
    const settings = createTestSettings(false);

    const initialAnswer = new Uint8Array([0, 0]); // Empty upstream answer
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(!dataStr.includes("ech="), `Must not contain ech= when ECH Rewrite is OFF. Actual: ${dataStr}`);
    assert.strictEqual(res.answer, initialAnswer, "Must return initialAnswer untouched when ECH Rewrite is OFF");
    console.log("   ✓ Verified: No ech= synthesized when ECH Rewrite is OFF.");
  }

  // ---------------------------------------------------------------------------
  // Test 2: SERVERFULL_ECH_ENABLED=false (env flag set to false)
  // Expected: NO ech= synthesized even if profile has best_effort_ech: true.
  // ---------------------------------------------------------------------------
  console.log("2. Testing SERVERFULL_ECH_ENABLED=false (server-level disable)...");
  {
    const queryRaw = buildDNSQuery(serverDomain, "HTTPS");
    const query: DNSQuery = { name: serverDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      SERVERFULL_ECH_ENABLED: "false",
      DB: mockDb
    });
    const settings = createTestSettings(true);

    const initialAnswer = new Uint8Array([0, 0]);
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(!dataStr.includes("ech="), `Must not contain ech= when SERVERFULL_ECH_ENABLED=false. Actual: ${dataStr}`);
    assert.strictEqual(res.answer, initialAnswer, "Must return initialAnswer untouched when SERVERFULL_ECH_ENABLED=false");
    console.log("   ✓ Verified: SERVERFULL_ECH_ENABLED=false strictly respected.");
  }

  // ---------------------------------------------------------------------------
  // Test 3: SERVERFULL_DOT_DOMAIN with ECH Rewrite ON, but server is VPS IP (isCf = false)
  // and no custom SERVERFULL_ECH_CONFIG
  // Expected: MUST NOT inject fake Cloudflare ECH into self-hosted server domain!
  // ---------------------------------------------------------------------------
  console.log("3. Testing SERVERFULL_DOT_DOMAIN on non-CF VPS with ECH Rewrite ON (no custom ECH)...");
  {
    const queryRaw = buildDNSQuery(serverDomain, "HTTPS");
    const query: DNSQuery = { name: serverDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      SERVERFULL_ECH_ENABLED: "true",
      DB: mockDb
    });
    const settings = createTestSettings(true);

    const initialAnswer = new Uint8Array([0, 0]);
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(!dataStr.includes("ech="), `Must NOT inject fake Cloudflare ech= for self-hosted VPS domain. Actual: ${dataStr}`);
    assert.strictEqual(res.answer, initialAnswer, "Must return initialAnswer when VPS domain has no custom ECH and is not CF");
    console.log("   ✓ Verified: Fake Cloudflare ECH is NOT injected for self-hosted domain.");
  }

  // ---------------------------------------------------------------------------
  // Test 4: SERVERFULL_DOT_DOMAIN with ECH Rewrite ON AND custom SERVERFULL_ECH_CONFIG provided
  // Expected: Synthesizes HTTPS record with custom ech=
  // ---------------------------------------------------------------------------
  console.log("4. Testing SERVERFULL_DOT_DOMAIN with custom SERVERFULL_ECH_CONFIG...");
  {
    const customEch = Buffer.from(new Uint8Array([0xfe, 0x0d, 0x00, 0x10, 0x01, 0x02, 0x03, 0x04])).toString("base64");
    const queryRaw = buildDNSQuery(serverDomain, "HTTPS");
    const query: DNSQuery = { name: serverDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      SERVERFULL_ECH_ENABLED: "true",
      SERVERFULL_ECH_CONFIG: customEch,
      SERVERFULL_HTTPS_PORT: 443,
      DB: mockDb
    });
    const settings = createTestSettings(true);

    const initialAnswer = new Uint8Array([0, 0]);
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(dataStr.includes(`ech=${customEch}`), `Must contain custom ech=. Actual: ${dataStr}`);
    assert.ok(dataStr.includes("alpn=h3,h2"), "Must advertise h3,h2 ALPN");
    assert.strictEqual(res.effectiveReason, "Server HTTPS (H3/ECH)");
    console.log("   ✓ Verified: Custom SERVERFULL_ECH_CONFIG properly synthesized.");
  }

  // ---------------------------------------------------------------------------
  // Test 5: DDR query (_dns.user.example.com) with ECH OFF
  // Expected: Advertises DoT/DoQ port WITHOUT ech=
  // ---------------------------------------------------------------------------
  console.log("5. Testing DDR query (_dns.user.example.com) with ECH OFF...");
  {
    const ddrDomain = `_dns.${serverDomain}`;
    const queryRaw = buildDNSQuery(ddrDomain, "SVCB");
    const query: DNSQuery = { name: ddrDomain, type: "SVCB", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      SERVERFULL_DOT_PORT: 853,
      DB: mockDb
    });
    const settings = createTestSettings(false);

    const initialAnswer = new Uint8Array([0, 0]);
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(dataStr.includes("alpn=doq,dot port=853"), `Must advertise doq,dot port 853. Actual: ${dataStr}`);
    assert.ok(!dataStr.includes("ech="), `Must not contain ech= when ECH is OFF. Actual: ${dataStr}`);
    assert.strictEqual(res.effectiveReason, "DDR SVCB (DoQ/DoT)");
    console.log("   ✓ Verified: DDR advertises DoT/DoQ without ech= when ECH is OFF.");
  }

  // ---------------------------------------------------------------------------
  // Test 6: Cloudflare-fronted domain (cf.example.com) with ECH Rewrite ON
  // Expected: Synthesizes valid Cloudflare ECH rewrite
  // ---------------------------------------------------------------------------
  console.log("6. Testing Cloudflare-fronted domain with ECH Rewrite ON...");
  {
    const cfDomain = "cf.example.com";
    const queryRaw = buildDNSQuery(cfDomain, "HTTPS");
    const query: DNSQuery = { name: cfDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      DB: mockDb
    });
    const settings = createTestSettings(true);

    const initialAnswer = new Uint8Array([0, 0]);
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    const dataStr = res.parsedAnswers.map(a => a.data).join(" ");
    assert.ok(dataStr.includes("ech="), `Must contain ech= for Cloudflare-fronted domain. Actual: ${dataStr}`);
    assert.strictEqual(res.effectiveReason, "ECH Rewritten");
    console.log("   ✓ Verified: Cloudflare-fronted domain successfully gets ECH rewritten.");
  }

  // ---------------------------------------------------------------------------
  // Test 7: skip_existing = true when upstream Type 65 already contains ech=
  // Expected: Upstream answer is passed through untouched even with different fronting_domain
  // ---------------------------------------------------------------------------
  console.log("7. Testing skip_existing=true with existing upstream ECH...");
  {
    const cfDomain = "cf-has-ech.example.com";
    const queryRaw = buildDNSQuery(cfDomain, "HTTPS");
    const query: DNSQuery = { name: cfDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({ DB: mockDb });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "crypto.cloudflare.com",
        skip_existing: true
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      `1 . alpn=h2 port=8443 ipv4hint=104.16.1.1 ech=${CLOUDFLARE_DEFAULT_ECH_BASE64}`,
      120,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.strictEqual(res.answer, initialAnswer, "Must pass through initialAnswer untouched when skip_existing=true");
    assert.strictEqual(res.effectiveReason, "Pass", "Must preserve original reason without ECH rewrite");
    console.log("   ✓ Verified: Existing Type 65 ECH is preserved untouched when skip_existing=true.");
  }

  // ---------------------------------------------------------------------------
  // Test 8: skip_existing = true when upstream Type 65 is MISSING ech=
  // Expected: Injects ech= while preserving upstream alpn, port, ipv4hint, and TTL
  // ---------------------------------------------------------------------------
  console.log("8. Testing skip_existing=true when upstream Type 65 is missing ECH...");
  {
    const cfDomain = "cf-missing-ech.example.com";
    const queryRaw = buildDNSQuery(cfDomain, "HTTPS");
    const query: DNSQuery = { name: cfDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({ DB: mockDb });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "crypto.cloudflare.com",
        skip_existing: true
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      "1 . alpn=h2 port=8443 ipv4hint=104.16.1.1",
      180,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.strictEqual(res.effectiveReason, "ECH Rewritten");
    assert.strictEqual(res.parsedAnswers.length, 1);
    const ans = res.parsedAnswers[0];
    assert.strictEqual(ans.ttl, 180, "Must preserve upstream RR TTL");
    assert.ok(ans.data.includes("alpn=h2 "), `Must preserve upstream alpn=h2. Actual: ${ans.data}`);
    assert.ok(ans.data.includes("port=8443"), `Must preserve upstream port=8443. Actual: ${ans.data}`);
    assert.ok(ans.data.includes("ipv4hint=104.16.1.1"), `Must preserve ipv4hint. Actual: ${ans.data}`);
    const echMatch = ans.data.match(/\bech=([A-Za-z0-9+/=]+)/);
    assert.ok(echMatch, `Must inject ech=. Actual: ${ans.data}`);
    assert.strictEqual(extractEchPublicName(echMatch![1]), "crypto.cloudflare.com");
    console.log("   ✓ Verified: Missing ECH injected while preserving original SvcParams & TTL.");
  }

  // ---------------------------------------------------------------------------
  // Test 9: skip_existing = false when upstream Type 65 has different fronting public_name
  // Expected: Rewrites outer SNI to fronting_domain while preserving alpn, port, TTL
  // ---------------------------------------------------------------------------
  console.log("9. Testing skip_existing=false rewriting existing ECH public_name...");
  {
    const cfDomain = "cf-rewrite-sni.example.com";
    const queryRaw = buildDNSQuery(cfDomain, "HTTPS");
    const query: DNSQuery = { name: cfDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({ DB: mockDb });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "crypto.cloudflare.com",
        skip_existing: false
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      `1 . alpn=h2 port=8443 ipv4hint=104.16.1.1 ech=${CLOUDFLARE_DEFAULT_ECH_BASE64}`,
      240,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.strictEqual(res.effectiveReason, "ECH Rewritten");
    const ans = res.parsedAnswers[0];
    assert.strictEqual(ans.ttl, 240);
    assert.ok(ans.data.includes("port=8443"), `Must preserve upstream port. Actual: ${ans.data}`);
    assert.ok(ans.data.includes("alpn=h2 "), `Must preserve upstream alpn. Actual: ${ans.data}`);
    const echMatch = ans.data.match(/\bech=([A-Za-z0-9+/=]+)/);
    assert.ok(echMatch);
    assert.strictEqual(extractEchPublicName(echMatch![1]), "crypto.cloudflare.com");
    console.log("   ✓ Verified: Rewrites ECH outer SNI while preserving upstream SvcParams.");
  }

  // ---------------------------------------------------------------------------
  // Test 10: skip_existing = false when upstream Type 65 already matches target fronting_domain
  // Expected: Avoids redundant rewrite and passes upstream response through untouched
  // ---------------------------------------------------------------------------
  console.log("10. Testing no-op passthrough when existing ECH already matches fronting_domain...");
  {
    const cfDomain = "cf-same-sni.example.com";
    const queryRaw = buildDNSQuery(cfDomain, "HTTPS");
    const query: DNSQuery = { name: cfDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({ DB: mockDb });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "cloudflare-ech.com",
        skip_existing: false
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      `1 . alpn=h2 ipv4hint=104.16.1.1 ech=${CLOUDFLARE_DEFAULT_ECH_BASE64}`,
      90,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.strictEqual(res.answer, initialAnswer, "Must not rewrite when public_name already matches fronting_domain");
    assert.strictEqual(res.effectiveReason, "Pass");
    console.log("   ✓ Verified: Matching fronting_domain avoids redundant rewrite.");
  }

  // ---------------------------------------------------------------------------
  // Test 11: Serverfull probe detects ECH-disabled Cloudflare zone (e.g. ko-fi.com)
  // Expected: Skips ECH injection so browsers do not fail with ERR_ECH_NOT_NEGOTIATED
  // ---------------------------------------------------------------------------
  console.log("11. Testing Serverfull ECH probe skips injection when Cloudflare zone rejects ECH...");
  try {
    clearEchSupportCache();
    let probedArgs: string[] = [];
    setEchAcceptanceProbeOverride(async (targetIp, innerHostname, frontingDomain) => {
      probedArgs = [targetIp, innerHostname, frontingDomain];
      return false;
    });

    const targetDomain = "ech-disabled.example.com";
    const queryRaw = buildDNSQuery(targetDomain, "HTTPS");
    const query: DNSQuery = { name: targetDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      DB: mockDb
    });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "cloudflare-ech.com",
        skip_existing: false
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      "1 . alpn=h2 ipv4hint=104.20.38.66",
      300,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.deepStrictEqual(probedArgs, ["104.20.38.66", "ech-disabled.example.com", "cloudflare-ech.com"]);
    assert.strictEqual(res.answer, initialAnswer, "Must skip ECH injection when edge rejects ECH");
    assert.strictEqual(res.effectiveReason, "Pass", "Must not report ECH Rewritten when skipped");
    console.log("   ✓ Verified: ECH-disabled Cloudflare zone skips rewrite cleanly.");
  } finally {
    setEchAcceptanceProbeOverride(null);
    clearEchSupportCache();
  }

  // ---------------------------------------------------------------------------
  // Test 12: Serverfull probe confirms ECH-enabled Cloudflare zone lacking DNS ech=
  // Expected: Injects ECHConfig and reports ECH Rewritten
  // ---------------------------------------------------------------------------
  console.log("12. Testing Serverfull ECH probe injects ECH when Cloudflare edge accepts ECH...");
  try {
    clearEchSupportCache();
    setEchAcceptanceProbeOverride(async () => true);

    const targetDomain = "ech-accepted.example.com";
    const queryRaw = buildDNSQuery(targetDomain, "HTTPS");
    const query: DNSQuery = { name: targetDomain, type: "HTTPS", raw: queryRaw };
    const context = createTestContext({
      SERVERFULL_DOT_DOMAIN: serverDomain,
      DB: mockDb
    });
    const settings: ProfileSettings = {
      ...createTestSettings(true),
      best_effort_ech: {
        enabled: true,
        fronting_domain: "cloudflare-ech.com",
        skip_existing: false
      }
    };

    const initialAnswer = buildResponse(
      queryRaw,
      "HTTPS",
      "1 . alpn=h2 ipv4hint=104.18.32.47",
      300,
      0
    );
    const initialParsedAnswers = parseDNSAnswer(initialAnswer);

    const res = await processBestEffortEch(
      query,
      initialParsedAnswers,
      initialAnswer,
      context,
      settings,
      dummyRequest,
      mockProbeResolver,
      "Pass"
    );

    assert.strictEqual(res.effectiveReason, "ECH Rewritten");
    assert.ok(res.parsedAnswers[0].data.includes("ech="), "Must inject ech= when edge confirms acceptance");
    console.log("   ✓ Verified: Edge-confirmed Cloudflare zone gets ECH Rewritten.");
  } finally {
    setEchAcceptanceProbeOverride(null);
    clearEchSupportCache();
  }

  console.log("\nAll 12 ECH tests passed successfully!");
}

runTests().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
