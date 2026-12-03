/// <reference types="node" />
/**
 * @file test_log_protocol_and_dest_flag.ts
 * @description Tests for inbound DNS request protocol detection, migration 0082 persistence/retrieval,
 * and frontend destination GeoIP flag resolution helpers.
 */

import assert from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { NodeD1Database } from "../src/serverfull/db";
import { EMBEDDED_MIGRATIONS } from "../src/lib/turso/embeddedMigrations";
import { LogCoreModel } from "../src/models/log/core";
import { getRequestHttpVersion, resolveDohProtocol } from "../src/lib/httpVersion";
import {
  extractDestGeoDetails,
  formatCountryTitle,
  isEncryptedLogLocked,
  resolveDestCountryCode,
} from "../web/src/views/LogsView/utils/logDisplay";
import type { DnsRequestProtocol } from "../src/types";

function createMigratedNodeDb(): { sqlite: DatabaseSync; db: NodeD1Database } {
  const sqlite = new DatabaseSync(":memory:");
  const ordered = Object.entries(EMBEDDED_MIGRATIONS).sort(([a], [b]) => a.localeCompare(b));
  for (const [, sql] of ordered) {
    sqlite.exec(sql);
  }
  const db = new NodeD1Database(sqlite);
  return { sqlite, db };
}

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Starting Log Request Protocol & Destination Flag Tests...");

  // 1. DoH / DoH3 HTTP version mapping
  {
    const h3Req = {
      headers: new Headers(),
      cf: { httpProtocol: "HTTP/3" },
    } as unknown as Request;
    const h2Req = new Request("https://dns.example/dns-query", {
      headers: { "X-Http-Version": "HTTP/2" },
    });
    const h1Req = new Request("https://dns.example/dns-query", {
      headers: { "X-Http-Version": "1.1" },
    });
    const unknownReq = new Request("https://dns.example/dns-query");

    assert.strictEqual(resolveDohProtocol(getRequestHttpVersion(h3Req)), "DoH3");
    assert.strictEqual(resolveDohProtocol(getRequestHttpVersion(h2Req)), "DoH");
    assert.strictEqual(resolveDohProtocol(getRequestHttpVersion(h1Req)), "DoH");
    assert.strictEqual(resolveDohProtocol(getRequestHttpVersion(unknownReq)), "DoH");
  }

  // 2. Database migration 0082 + LogCoreModel persistence and queries
  {
    assert.ok(
      "0082_add_log_protocol.sql" in EMBEDDED_MIGRATIONS,
      "Migration 0082 must be present in EMBEDDED_MIGRATIONS"
    );

    const { sqlite, db } = createMigratedNodeDb();
    try {
      const now = Math.floor(Date.now() / 1000);
      sqlite
        .prepare(
          "INSERT INTO users (id, username, hashed_password, role, created_at) VALUES (?, ?, ?, 'user', ?)"
        )
        .run("u1", "proto_tester", "hash", now);
      sqlite
        .prepare(
          "INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run("p1", "u1", "Default", "{}", now, now);

      const core = new LogCoreModel(db as unknown as D1Database);
      const protocols: Array<DnsRequestProtocol | null> = ["DoH3", "DoH", "DoT", "DoQ", "Classic", null];

      for (let i = 0; i < protocols.length; i++) {
        await core.insert({
          id: 100 + i,
          profile_id: "p1",
          timestamp: now - i,
          client_ip: "203.0.113.10",
          geo_country: "JP",
          domain: `svc${i}.example.com`,
          record_type: "A",
          protocol: protocols[i],
          action: "PASS",
          answer: "172.253.118.138",
          dest_country_code: i === 0 ? "US" : null,
          dest_country: i === 0 ? "United States" : null,
          latency: 12,
        });
      }

      const listLogs = await core.getLogs("p1", {
        since: now - 60,
        until: now + 60,
        limit: 20,
      });
      assert.strictEqual(listLogs.length, protocols.length);
      for (let i = 0; i < protocols.length; i++) {
        assert.strictEqual(listLogs[i].protocol ?? null, protocols[i]);
      }
      assert.strictEqual(listLogs[0].dest_country_code, "US");

      const exportLogs = await core.getLogs("p1", {
        since: now - 60,
        until: now + 60,
        export: true,
      });
      assert.strictEqual(exportLogs.length, protocols.length);
      assert.strictEqual(exportLogs[2].protocol, "DoT");

      const detail = await core.getLog("p1", 103, now - 3);
      assert.ok(detail);
      assert.strictEqual(detail.protocol, "DoQ");
    } finally {
      sqlite.close();
    }
  }

  // 3. Destination GeoIP flag & E2EE lock helpers
  {
    assert.strictEqual(
      resolveDestCountryCode({ dest_country_code: "sg", dest_geoip: undefined }),
      "SG"
    );
    assert.strictEqual(
      resolveDestCountryCode({
        dest_country_code: null,
        dest_geoip: JSON.stringify({ country_code: "jp", country: "Japan" }),
      }),
      "JP"
    );
    assert.strictEqual(
      resolveDestCountryCode({ dest_country_code: "UNKNOWN", dest_geoip: "{bad-json" }),
      null
    );
    assert.strictEqual(
      resolveDestCountryCode({ dest_country_code: "XX", dest_geoip: undefined }),
      null
    );

    assert.strictEqual(
      isEncryptedLogLocked({ encrypt_version: 2, domain: "[Encrypted]" }),
      true
    );
    assert.strictEqual(
      isEncryptedLogLocked({ encrypt_version: 0, domain: "example.com" }),
      false
    );

    const geo = extractDestGeoDetails(null, {
      id: 1,
      timestamp: 1700000000,
      domain: "youtube.com",
      record_type: "A",
      protocol: "DoH3",
      action: "PASS",
      client_ip: "198.51.100.5",
      dest_geoip: JSON.stringify({
        country_code: "us",
        country: "United States",
        city: "Mountain View",
        region: "California",
        isp: "Google LLC",
      }),
    });
    assert.strictEqual(geo.countryCode, "US");
    assert.strictEqual(geo.isp, "Google LLC");
    assert.strictEqual(formatCountryTitle("LAN", null, "en-US"), "Private Network");
  }

  console.log(">>> [PASS] All Log Request Protocol & Destination Flag tests passed!");
}

runTests().catch((err) => {
  console.error(">>> [FAIL] Test suite failed:", err);
  process.exit(1);
});
