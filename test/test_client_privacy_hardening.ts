/**
 * @file test_client_privacy_hardening.ts
 * @description Regression tests for client-side privacy and security hardening:
 * 1. Domain normalization and local/internal/encrypted domain exclusion for DuckDuckGo favicons
 * 2. Service Worker `isIconRequest` full-URL interception matching
 * 3. CSP hardening (`script-src-attr 'none'`, `object-src 'none'`, `base-uri 'self'`, DuckDuckGo `connect-src`)
 * 4. Retirement of backend `/api/icon/` proxy endpoint (404 response)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { normalizeIconDomain, getDomainIconUrl } from "../web/src/utils/domainIcon";
import { applySecurityHeaders } from "../src/lib/middleware";
import { handleApiRouter } from "../src/router/api";
import { signJWT, importJwtSecret } from "../src/lib/jwt";
import type { Env, ExecutionContext } from "../src/types";

interface MockSessionRow {
  id: string;
  session_id: string;
  user_id: string;
  username: string;
  role: string;
  pin_hash: string | null;
  session_lock_timeout: number;
  is_paused: number;
  created_at: number;
  last_active_at: number;
}

/**
 * Verifies public FQDN filtering and direct DuckDuckGo icon URL generation.
 */
function testDomainIconFiltering(): void {
  console.log("1. Testing domainIcon normalization & privacy filtering...");

  assert.equal(normalizeIconDomain("Example.COM."), "example.com");
  assert.equal(normalizeIconDomain("*.Sub.Example.org"), "sub.example.org");
  assert.equal(
    getDomainIconUrl("www.google.com"),
    "https://icons.duckduckgo.com/ip3/www.google.com.ico"
  );

  const blockedDomains: Array<string | null | undefined> = [
    null,
    undefined,
    "",
    "[Encrypted]",
    "[Encrypted (PQC)]",
    "localhost",
    "singlelabel",
    "printer.local",
    "wpad.lan",
    "nas.home",
    "service.internal",
    "portal.corp",
    "box.localdomain",
    "1.1.168.192.in-addr.arpa",
    "192.168.1.1",
    "2001:db8::1",
    "hidden.onion",
    "127.0.0.1.local",
  ];

  for (const domain of blockedDomains) {
    assert.equal(
      normalizeIconDomain(domain),
      null,
      `Expected domain ${String(domain)} to be excluded from external icon fetches`
    );
    assert.equal(
      getDomainIconUrl(domain),
      null,
      `Expected icon URL for ${String(domain)} to be null`
    );
  }

  console.log("   ✓ Public FQDNs normalized cleanly; encrypted/IP/local domains blocked.");
}

/**
 * Verifies Service Worker icon request matching against full DuckDuckGo URLs.
 */
async function testServiceWorkerIconMatcher(): Promise<void> {
  console.log("2. Testing Service Worker isIconRequest URL matching...");

  const repoRoot = path.resolve(__dirname, "..");
  const entry = path.join(repoRoot, "web/src/service-worker/sw-icon-cache.ts");
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
  });
  const code = bundled.outputFiles[0].text;
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`
  )) as {
    isIconRequest: (url: string) => boolean;
    fetchIcon: (url: string) => Promise<Response>;
  };

  assert.equal(
    mod.isIconRequest("https://icons.duckduckgo.com/ip3/example.com.ico"),
    true,
    "Must intercept direct DuckDuckGo favicon URLs"
  );
  assert.equal(
    mod.isIconRequest("https://d2.example.com/api/icon/example.com"),
    false,
    "Must not match retired /api/icon/ URLs"
  );
  assert.equal(
    mod.isIconRequest("/api/icon/example.com"),
    false,
    "Must not match relative /api/icon/ paths"
  );
  assert.equal(
    mod.isIconRequest("https://evil.example/ip3/example.com.ico"),
    false,
    "Must reject non-DuckDuckGo icon origins"
  );

  interface BrowserFetchInit {
    mode?: string;
    credentials?: string;
    referrerPolicy?: string;
  }

  const origFetch = globalThis.fetch;
  let capturedInit: BrowserFetchInit | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit & BrowserFetchInit) => {
    capturedInit = init;
    return new Response(new Uint8Array([0]), { status: 200 });
  }) as typeof fetch;

  try {
    await mod.fetchIcon("https://icons.duckduckgo.com/ip3/example.com.ico");
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(capturedInit?.mode, "no-cors", "DuckDuckGo fetch must use mode: 'no-cors' to avoid CORS errors");
  assert.equal(capturedInit?.credentials, "omit", "DuckDuckGo fetch must omit credentials");
  assert.equal(capturedInit?.referrerPolicy, "no-referrer", "DuckDuckGo fetch must suppress referrer");

  const domainIconSource = fs.readFileSync(
    path.join(repoRoot, "web/src/components/DomainIcon.tsx"),
    "utf8"
  );
  assert.ok(
    !domainIconSource.includes('crossOrigin="anonymous"'),
    "DomainIcon must not force CORS mode on DuckDuckGo <img> tags"
  );

  console.log("   ✓ SW icon matcher & no-cors/credential-less fetch behavior verified.");
}

/**
 * Verifies Content-Security-Policy hardening headers on responses.
 */
function testCspHardeningHeaders(): void {
  console.log("3. Testing CSP tightening on applySecurityHeaders...");

  const response = applySecurityHeaders(new Response("ok"), "testnonce123");
  const csp = response.headers.get("Content-Security-Policy") ?? "";

  assert.ok(csp.includes("script-src-attr 'none'"), `Expected script-src-attr 'none' in CSP: ${csp}`);
  assert.ok(!csp.includes("script-src-attr 'unsafe-inline'"), `Must not allow script-src-attr 'unsafe-inline': ${csp}`);
  assert.ok(csp.includes("object-src 'none'"), `Expected object-src 'none' in CSP: ${csp}`);
  assert.ok(csp.includes("base-uri 'self'"), `Expected base-uri 'self' in CSP: ${csp}`);
  const directives = csp
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const connectSrcDirective = directives.find((part) => part.startsWith("connect-src "));
  assert.ok(connectSrcDirective, `Expected connect-src directive in CSP: ${csp}`);

  const connectSrcSources = (connectSrcDirective ?? "").split(/\s+/).slice(1);
  assert.ok(
    connectSrcSources.some((src) => src === "'self'"),
    `Expected connect-src to include 'self': ${csp}`
  );
  const allowsDuckDuckGoOrigin = connectSrcSources.some((src) => {
    try {
      const parsed = new URL(src);
      return (
        parsed.protocol === "https:" &&
        parsed.hostname === "icons.duckduckgo.com" &&
        parsed.port === "" &&
        parsed.pathname === "/"
      );
    } catch {
      return false;
    }
  });
  assert.ok(
    allowsDuckDuckGoOrigin,
    `Expected connect-src to include DuckDuckGo icon origin: ${csp}`
  );

  console.log("   ✓ Security headers enforce strict CSP directives and allow DuckDuckGo connect-src.");
}

/**
 * Verifies `/api/icon/:domain` is completely retired and returns 404 even when authenticated.
 */
async function testApiIconRouteRetired(): Promise<void> {
  console.log("4. Testing backend /api/icon/ route retirement...");

  const jwtSecret = "test_client_privacy_hardening_jwt_secret_key_123456";
  const jwtKey = await importJwtSecret(jwtSecret);
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await signJWT(
    { userId: "user_privacy_test", role: "admin", sessionId: "sess_privacy_test", exp: nowSec + 3600 },
    jwtKey
  );

  const sessionRow: MockSessionRow = {
    id: "sess_privacy_test",
    session_id: "sess_privacy_test",
    user_id: "user_privacy_test",
    username: "tester",
    role: "admin",
    pin_hash: null,
    session_lock_timeout: 0,
    is_paused: 0,
    created_at: nowSec - 60,
    last_active_at: nowSec,
  };

  const mockDb = {
    prepare(query: string) {
      return {
        bind(..._args: unknown[]) {
          return {
            async first<T = unknown>(): Promise<T | null> {
              if (query.includes("FROM sessions")) {
                return sessionRow as unknown as T;
              }
              return null;
            },
            async run() {
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };

  const mockEnv = {
    DB: mockDb,
    JWT_SECRET: jwtSecret,
  } as unknown as Env;

  const mockCtx = {
    waitUntil(_promise: Promise<unknown>) {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  const unauthReq = new Request("https://dns.example.com/api/icon/google.com");
  const unauthUrl = new URL(unauthReq.url);
  const { response: unauthRes } = await handleApiRouter(unauthReq, unauthUrl, mockEnv, mockCtx, {
    isServerfull: false,
    dbService: "D1",
    nonce: "testnonce123",
  });
  assert.equal(
    unauthRes.status,
    401,
    `Unauthenticated /api/icon/:domain must not bypass auth, got ${unauthRes.status}`
  );

  const req = new Request("https://dns.example.com/api/icon/google.com", {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const url = new URL(req.url);
  const { response: res } = await handleApiRouter(req, url, mockEnv, mockCtx, {
    isServerfull: false,
    dbService: "D1",
    nonce: "testnonce123",
  });
  assert.equal(
    res.status,
    404,
    `Retired /api/icon/:domain endpoint must return 404 when authenticated, got ${res.status}`
  );

  console.log("   ✓ Backend /api/icon/ route returns 404.");
}

async function main(): Promise<void> {
  testDomainIconFiltering();
  await testServiceWorkerIconMatcher();
  testCspHardeningHeaders();
  await testApiIconRouteRetired();
  console.log("\nAll client privacy & security hardening checks passed.");
}

main().catch((err: unknown) => {
  console.error("Client privacy hardening test failed:", err);
  process.exit(1);
});
