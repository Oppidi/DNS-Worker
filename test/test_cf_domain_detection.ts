/**
 * @file test_cf_domain_detection.ts
 * @description Verifies Cloudflare-proxied hostname detection in /api/clientinfo and /api/resolve.
 */

import assert from "node:assert";
import { handleSystemRequest } from "../src/api/system";
import { updateActiveCfProxyCidrs } from "../src/utils/ech";
import type { Env } from "../src/types";

async function runTests(): Promise<void> {
  console.log("-------------------------------------------------------------------");
  console.log("Testing Cloudflare-proxied domain detection in /api/clientinfo & /api/resolve");
  console.log("-------------------------------------------------------------------");

  updateActiveCfProxyCidrs(["104.16.0.0/13", "172.64.0.0/13"]);

  const mockDb = {
    prepare: () => ({
      bind: (key: string) => ({
        first: async () => {
          if (key === "cf_proxy_cidrs") {
            return { value: JSON.stringify(["104.16.0.0/13", "172.64.0.0/13"]) };
          }
          return null;
        },
        run: async () => ({ meta: {} }),
        all: async () => ({ results: [] }),
      }),
      first: async () => null,
      run: async () => ({ meta: {} }),
      all: async () => ({ results: [] }),
    }),
  } as unknown as Env["DB"];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const name = parsed.searchParams.get("name") || "";
    const type = parsed.searchParams.get("type") || "A";

    if (name === "cf-site.example.com" && type === "A") {
      return new Response(JSON.stringify({ Answer: [{ type: 1, data: "104.16.1.1" }] }), { status: 200 });
    }
    if (name === "vps-site.example.com" && type === "A") {
      return new Response(JSON.stringify({ Answer: [{ type: 1, data: "45.77.1.2" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ Answer: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    const baseEnv = { DB: mockDb } as Partial<Env> as Env;

    console.log("1. Testing CF-proxied domain via /api/clientinfo...");
    {
      const req = new Request("https://cf-site.example.com/api/clientinfo");
      const res = await handleSystemRequest(req, baseEnv);
      const body = (await res.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(body.isCloudflareDomain, true);
      console.log("   ✓ cf-site.example.com detected as isCloudflareDomain=true");
    }

    console.log("2. Testing direct VPS domain via /api/clientinfo...");
    {
      const req = new Request("https://vps-site.example.com/api/clientinfo");
      const res = await handleSystemRequest(req, baseEnv);
      const body = (await res.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(body.isCloudflareDomain, false);
      console.log("   ✓ vps-site.example.com detected as isCloudflareDomain=false");
    }

    console.log("3. Testing localhost and IP literal via /api/clientinfo...");
    {
      const localRes = await handleSystemRequest(new Request("http://localhost:10080/api/clientinfo"), baseEnv);
      const localBody = (await localRes.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(localBody.isCloudflareDomain, false);

      const ipRes = await handleSystemRequest(new Request("http://192.168.1.10:10080/api/clientinfo"), baseEnv);
      const ipBody = (await ipRes.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(ipBody.isCloudflareDomain, false);
      console.log("   ✓ localhost & IP literal detected as isCloudflareDomain=false");
    }

    console.log("4. Testing /api/resolve isCloudflare flag...");
    {
      const cfRes = await handleSystemRequest(new Request("https://cf-site.example.com/api/resolve?name=cf-site.example.com"), baseEnv);
      const cfBody = (await cfRes.json()) as { ipv4: string[]; isCloudflare?: boolean };
      assert.deepStrictEqual(cfBody.ipv4, ["104.16.1.1"]);
      assert.strictEqual(cfBody.isCloudflare, true);

      const vpsRes = await handleSystemRequest(new Request("https://vps-site.example.com/api/resolve?name=vps-site.example.com"), baseEnv);
      const vpsBody = (await vpsRes.json()) as { ipv4: string[]; isCloudflare?: boolean };
      assert.deepStrictEqual(vpsBody.ipv4, ["45.77.1.2"]);
      assert.strictEqual(vpsBody.isCloudflare, false);
      console.log("   ✓ /api/resolve accurately reports isCloudflare");
    }

    console.log("5. Testing Demo Mode /api/clientinfo isCloudflareDomain...");
    {
      const cfDemoRes = await handleSystemRequest(
        new Request("https://dns.worker.domain/api/clientinfo"),
        { DB: mockDb, DEMO_MODE: "true" } as Partial<Env> as Env
      );
      const cfDemoBody = (await cfDemoRes.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(cfDemoBody.isCloudflareDomain, true);

      const serverfullDemoRes = await handleSystemRequest(
        new Request("https://dns.worker.domain/api/clientinfo"),
        { DB: mockDb, DEMO_MODE: "true", SERVERFULL_HOST: "0.0.0.0" } as Partial<Env> as Env
      );
      const serverfullDemoBody = (await serverfullDemoRes.json()) as { isCloudflareDomain?: boolean };
      assert.strictEqual(serverfullDemoBody.isCloudflareDomain, false);
      console.log("   ✓ Demo Mode reflects mode-appropriate isCloudflareDomain");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log("\nAll 5 Cloudflare domain detection tests passed!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
