/**
 * @file test_pqc_integration.ts
 * @description End-to-end integration test for DNS Worker CNSA 2.0 ML-KEM-1024 Post-Quantum E2EE,
 * legacy v2 (P256-MLKEM768) & v1 (ECDH P-256) compatibility, and PQC enforcement checks.
 */

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { ml_kem768_p256 } from "@noble/post-quantum/hybrid.js";
import assert from "node:assert";
import { isValidE2eePublicKey } from "../src/lib/crypto/e2ee";
import { KeyStore } from "../web/src/services/e2ee/keyStore";
import { DecryptEngine } from "../web/src/services/e2ee/decryptEngine";
import { fetchListContent } from "../src/utils/listFetcher";
import { TursoD1Database, verifyTursoConnection } from "../src/lib/turso";
import { processBestEffortEch } from "../src/pipeline/resolver/ech";
import { verifyCloudflareDomainEchSupport, updateActiveCfProxyCidrs, clearEchSupportCache } from "../src/utils/ech";
import { buildDNSQuery, buildResponse, parseDNSAnswer } from "../src/utils/dns";

// Base64 helpers
function toBase64(bytes: Uint8Array | ArrayBuffer): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Buffer.from(u8).toString("base64");
}

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

// HKDF-SHA384 / SHA-256 derivation matching src/lib/crypto/e2ee/pqc.ts
async function deriveDekFromSharedSecret(
  sharedSecret: Uint8Array,
  hash: "SHA-256" | "SHA-384" = "SHA-384",
  info: string = "obex-cnsa2-dek-v3"
): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  const hkdfKey = await subtle.importKey(
    "raw",
    sharedSecret as BufferSource,
    { name: "HKDF" },
    false,
    ["deriveKey"]
  );

  return await subtle.deriveKey(
    {
      name: "HKDF",
      hash,
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(info),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

// PBKDF2 Recovery Key KEK derivation matching src/lib/crypto/e2ee.ts
async function deriveRecoveryKek(plaintextRecoveryKey: string, salt: Uint8Array): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  const keyMaterial = await subtle.importKey(
    "raw",
    new TextEncoder().encode(plaintextRecoveryKey.trim().toUpperCase()),
    { name: "PBKDF2" },
    false,
    ["deriveKey"]
  );

  return await subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

// Compact Log Encryption matching src/lib/crypto/e2ee.ts
async function encryptLogWithDek(dek: CryptoKey, sensitiveData: Record<string, unknown>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(sensitiveData));
  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    dek,
    plaintext
  );

  return JSON.stringify({
    iv: toBase64(iv),
    ciphertext: toBase64(ciphertextBuffer),
  });
}

// Compact Log Decryption matching src/lib/crypto/e2ee.ts
async function decryptLogWithDek(dek: CryptoKey, encryptedPayloadStr: string): Promise<Record<string, unknown>> {
  const payload = JSON.parse(encryptedPayloadStr) as { iv: string; ciphertext: string };
  const iv = fromBase64(payload.iv);
  const ciphertext = fromBase64(payload.ciphertext);

  const decryptedBytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    dek,
    ciphertext as BufferSource
  );

  return JSON.parse(new TextDecoder().decode(decryptedBytes)) as Record<string, unknown>;
}

async function runTestSuite(): Promise<void> {
  console.log("================================================================");
  console.log("   DNS Worker CNSA 2.0 PQC E2EE (ML-KEM-1024 + HKDF-SHA384) Test");
  console.log("================================================================\n");

  // Step 1: User Account Key Generation (Client side - 64B deterministic CSPRNG seed)
  console.log("[1] Generating CNSA 2.0 pure ML-KEM-1024 keypair from 64B seed...");
  const t0 = performance.now();
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const keys = ml_kem1024.keygen(seed);
  const tKeygen = performance.now() - t0;
  console.log(`    ✓ Public Key length: ${keys.publicKey.length} bytes (ML-KEM-1024 FIPS 203)`);
  console.log(`    ✓ Secret Key seed length: ${seed.length} bytes (expanded sk: ${keys.secretKey.length} bytes)`);
  console.log(`    ✓ Keygen duration: ${tKeygen.toFixed(2)} ms`);
  assert.strictEqual(keys.publicKey.length, 1568, "ML-KEM-1024 public key must be exactly 1568 bytes");
  assert.strictEqual(seed.length, 64, "ML-KEM-1024 seed must be exactly 64 bytes");
  assert.strictEqual(keys.secretKey.length, 3168, "ML-KEM-1024 secret key must be exactly 3168 bytes");

  // Step 2: Key Wrapping with Recovery Key
  console.log("\n[2] Wrapping ML-KEM-1024 seed with 30-digit Recovery Key...");
  const mockRecoveryKey = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ12";
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const wrapIv = crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveRecoveryKek(mockRecoveryKey, salt);
  const wrappedSeed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: wrapIv },
    kek,
    seed
  );
  console.log(`    ✓ Wrapped 64B seed ciphertext: ${wrappedSeed.byteLength} bytes`);

  // Step 3: Key Unwrapping with Recovery Key
  console.log("\n[3] Unwrapping ML-KEM-1024 seed on client device...");
  const unwrapKek = await deriveRecoveryKek(mockRecoveryKey, salt);
  const unwrappedSeed = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: wrapIv },
      unwrapKek,
      wrappedSeed
    )
  );
  assert.deepStrictEqual(unwrappedSeed, seed, "Unwrapped 64B seed must exactly match original seed");
  const recoveredKeys = ml_kem1024.keygen(unwrappedSeed);
  assert.deepStrictEqual(recoveredKeys.publicKey, keys.publicKey, "Deterministic keygen(seed) must reproduce identical PK");
  console.log("    ✓ Unwrapped seed & deterministic key expansion matched perfectly!");

  // Step 4: Hourly DEK Encapsulation by Server (DekManager)
  console.log("\n[4] Simulating hourly DEK rotation (ML-KEM-1024 encapsulate + HKDF-SHA384)...");
  const tEnc0 = performance.now();
  const enc = ml_kem1024.encapsulate(keys.publicKey);
  const tEnc = performance.now() - tEnc0;
  console.log(`    ✓ KEM ciphertext length: ${enc.cipherText.length} bytes (stored in kem_keys table)`);
  console.log(`    ✓ Shared secret length: ${enc.sharedSecret.length} bytes`);
  console.log(`    ✓ Encapsulation duration: ${tEnc.toFixed(2)} ms`);
  assert.strictEqual(enc.cipherText.length, 1568, "ML-KEM-1024 KEM ciphertext must be exactly 1568 bytes");
  assert.strictEqual(enc.sharedSecret.length, 32, "Shared secret must be 32 bytes");

  const serverDek = await deriveDekFromSharedSecret(enc.sharedSecret, "SHA-384", "obex-cnsa2-dek-v3");
  console.log("    ✓ Server derived AES-256-GCM DEK CryptoKey (HKDF-SHA384) for current hour");

  // Step 5: High-throughput log encryption pipeline (zero expiration checks on hot path)
  console.log("\n[5] Simulating batch log encryption (1,000 queries in hot path)...");
  const mockLogs: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 1000; i++) {
    mockLogs.push({
      domain: `user-device-${i}.internal.corp.com`,
      client_ip: `10.200.${(i >> 8) & 0xff}.${i & 0xff}`,
      geo_country: "US",
      answer: `198.51.100.${i % 250}`,
      dest_geoip: "Ashburn, VA",
      upstream: "https://1.1.1.1/dns-query",
      reason: i % 10 === 0 ? "Blocked by security filter" : null,
    });
  }

  const tEncrypt0 = performance.now();
  const encryptedPayloads: string[] = [];
  for (const log of mockLogs) {
    const payloadStr = await encryptLogWithDek(serverDek, log);
    encryptedPayloads.push(payloadStr);
  }
  const tEncryptTotal = performance.now() - tEncrypt0;
  const encryptThroughput = (1000 / tEncryptTotal) * 1000;
  console.log(`    ✓ Encrypted 1,000 logs in ${tEncryptTotal.toFixed(2)} ms (${encryptThroughput.toFixed(0)} logs/sec)`);

  // Verify compact payload structure (no redundant fields)
  const samplePayload = JSON.parse(encryptedPayloads[0]) as Record<string, unknown>;
  assert.strictEqual(Object.keys(samplePayload).sort().join(","), "ciphertext,iv", "Payload must ONLY contain iv and ciphertext");
  console.log(`    ✓ Payload size: ${encryptedPayloads[0].length} bytes (compact, minimal overhead)`);

  // Step 6: Client decapsulates DEK once per hour
  console.log("\n[6] Simulating Client query logs & batch decryption...");
  const tDecaps0 = performance.now();
  const clientSharedSecret = ml_kem1024.decapsulate(enc.cipherText, recoveredKeys.secretKey);
  const clientDek = await deriveDekFromSharedSecret(clientSharedSecret, "SHA-384", "obex-cnsa2-dek-v3");
  const tDecaps = performance.now() - tDecaps0;
  console.log(`    ✓ KEM Decapsulation + HKDF-SHA384 DEK derivation: ${tDecaps.toFixed(2)} ms (cached per kem_key_id)`);

  // Step 7: Client batch decrypts all 1,000 logs with cached DEK
  const tDecrypt0 = performance.now();
  let decryptedCount = 0;
  for (let i = 0; i < encryptedPayloads.length; i++) {
    const decrypted = await decryptLogWithDek(clientDek, encryptedPayloads[i]);
    assert.strictEqual(decrypted.domain, mockLogs[i].domain);
    assert.strictEqual(decrypted.client_ip, mockLogs[i].client_ip);
    assert.strictEqual(decrypted.answer, mockLogs[i].answer);
    assert.strictEqual(decrypted.upstream, mockLogs[i].upstream);
    assert.strictEqual(decrypted.reason, mockLogs[i].reason);
    decryptedCount++;
  }
  const tDecryptTotal = performance.now() - tDecrypt0;
  const decryptThroughput = (1000 / tDecryptTotal) * 1000;
  console.log(`    ✓ Decrypted ${decryptedCount} logs with 100% data fidelity in ${tDecryptTotal.toFixed(2)} ms (${decryptThroughput.toFixed(0)} logs/sec)`);

  // Step 8: Backward compatibility check (Legacy P-256 ECDH log decryption)
  console.log("\n[8] Testing backward compatibility with legacy P-256 ECDH (encrypt_version = 1)...");
  const subtle = crypto.subtle;
  const userLegacyKeypair = (await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"]
  )) as CryptoKeyPair;
  const userLegacyPubJwk = await subtle.exportKey("jwk", userLegacyKeypair.publicKey);
  const userLegacyPrivJwk = await subtle.exportKey("jwk", userLegacyKeypair.privateKey);

  // Server encrypts legacy log
  const ephemKeypair = (await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"]
  )) as CryptoKeyPair;
  const importedUserPub = await subtle.importKey("jwk", userLegacyPubJwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const legacySharedKey = await subtle.deriveKey(
    { name: "ECDH", public: importedUserPub } as any,
    ephemKeypair.privateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );
  const legacyIv = crypto.getRandomValues(new Uint8Array(12));
  const legacyData = { domain: "legacy-v1-test.com", client_ip: "1.2.3.4", upstream: "1.1.1.1" };
  const legacyCt = await subtle.encrypt(
    { name: "AES-GCM", iv: legacyIv },
    legacySharedKey,
    new TextEncoder().encode(JSON.stringify(legacyData))
  );
  const legacyEphemJwk = await subtle.exportKey("jwk", ephemKeypair.publicKey);

  // Client decrypts legacy log using legacy routine
  const importedLegacyPriv = await subtle.importKey("jwk", userLegacyPrivJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveKey"]);
  const importedEphemPub = await subtle.importKey("jwk", legacyEphemJwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const clientLegacySharedKey = await subtle.deriveKey(
    { name: "ECDH", public: importedEphemPub } as any,
    importedLegacyPriv,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
  const decryptedLegacyBytes = await subtle.decrypt(
    { name: "AES-GCM", iv: legacyIv },
    clientLegacySharedKey,
    legacyCt
  );
  const decryptedLegacy = JSON.parse(new TextDecoder().decode(decryptedLegacyBytes)) as Record<string, unknown>;
  assert.strictEqual(decryptedLegacy.domain, "legacy-v1-test.com");
  assert.strictEqual(decryptedLegacy.client_ip, "1.2.3.4");
  console.log("    ✓ Legacy v1 log decrypted flawlessly with backward compatibility!");

  // Step 8b: Backward compatibility check via DecryptEngine (v3 primary + carried-over v2 P256-MLKEM768 + v1)
  console.log("\n[8b] Testing DecryptEngine v3 + carried-over v2 (P256-MLKEM768) decryption...");
  const v2Keys = ml_kem768_p256.keygen();
  const v2Enc = ml_kem768_p256.encapsulate(v2Keys.publicKey);
  const v2Dek = await deriveDekFromSharedSecret(v2Enc.sharedSecret, "SHA-256", "obex-pqc-dek-v2");
  const v2Payload = await encryptLogWithDek(v2Dek, {
    domain: "legacy-v2-p256-mlkem768.example",
    client_ip: "198.51.100.77",
  });
  const ks = new KeyStore();
  ks.setPrivateKey("account", {
    alg: "ML-KEM-1024",
    seedBase64: toBase64(seed),
    legacyV2SeedBase64: toBase64(v2Keys.secretKey),
  });
  const decEngine = new DecryptEngine(ks);
  const decV3 = await decEngine.decryptLogEntry("prof-compat", {
    id: 1,
    timestamp: Math.floor(Date.now() / 1000),
    client_ip: "",
    geo_country: "",
    domain: "",
    record_type: "A",
    action: "PASS",
    encrypt_version: 3,
    kem_key_id: "kem_v3_1",
    kem_ct: toBase64(enc.cipherText),
    encrypted_payload: encryptedPayloads[0],
  });
  assert.strictEqual(decV3.domain, "user-device-0.internal.corp.com");
  const decV2 = await decEngine.decryptLogEntry("prof-compat", {
    id: 2,
    timestamp: Math.floor(Date.now() / 1000),
    client_ip: "",
    geo_country: "",
    domain: "",
    record_type: "A",
    action: "PASS",
    encrypt_version: 2,
    kem_key_id: "kem_v2_1",
    kem_ct: toBase64(v2Enc.cipherText),
    encrypted_payload: v2Payload,
  });
  assert.strictEqual(decV2.domain, "legacy-v2-p256-mlkem768.example");
  assert.strictEqual(decV2.client_ip, "198.51.100.77");
  console.log("    ✓ DecryptEngine decrypted both v3 (ML-KEM-1024) and carried-over v2 (P256-MLKEM768)!");

  // Step 7: PQC Enforcement & Anti-Downgrade Hardening Checks
  console.log("\n[7] Verifying CNSA 2.0 ML-KEM-1024 enforcement & anti-downgrade safeguards...");

  // 7a. isValidE2eePublicKey requires CNSA 2.0 ML-KEM-1024 (1568B) and rejects v2 / v1 by default
  assert.strictEqual(
    isValidE2eePublicKey({ alg: "ML-KEM-1024", pqc_pk: toBase64(keys.publicKey) }),
    true,
    "Valid 1568-byte ML-KEM-1024 key must pass validation"
  );
  assert.strictEqual(
    isValidE2eePublicKey({ alg: "ML-KEM-1024", pqc_pk: toBase64(v2Keys.publicKey) }),
    false,
    "ML-KEM-1024 header with wrong 1249-byte key length must be rejected"
  );
  assert.strictEqual(
    isValidE2eePublicKey({ alg: "P256-MLKEM768", pqc_pk: toBase64(v2Keys.publicKey) }),
    false,
    "New E2EE initialization must reject legacy v2 P256-MLKEM768 by default"
  );
  assert.strictEqual(
    isValidE2eePublicKey({ alg: "P256-MLKEM768", pqc_pk: toBase64(v2Keys.publicKey) }, { allowLegacyV2: true }),
    true,
    "Legacy v2 opt-in must still recognize 1249-byte P256-MLKEM768 key"
  );
  assert.strictEqual(
    isValidE2eePublicKey(userLegacyPubJwk),
    false,
    "New E2EE initialization must reject classical-only ECDH P-256 JWK by default"
  );
  assert.strictEqual(
    isValidE2eePublicKey(userLegacyPubJwk, { allowLegacyClassical: true }),
    true,
    "Legacy validation opt-in must still recognize P-256 JWK"
  );

  // 7b. listFetcher forbids plaintext http:// when forcePqc=true
  const listRes = await fetchListContent(
    "http://rules.example.com/list.txt",
    1024 * 1024,
    2000,
    () => {},
    { forcePqc: true }
  );
  assert.ok(
    listRes.error && listRes.error.includes("FORCE_PQC=true"),
    `Expected FORCE_PQC error for http:// list sync, got: ${listRes.error}`
  );

  // 7c. Turso client & health verification forbid http:// when FORCE_PQC=true
  assert.throws(
    () => new TursoD1Database("http://turso.example.com", "token-123", true),
    /FORCE_PQC=true/,
    "TursoD1Database must reject plaintext http:// under FORCE_PQC=true"
  );
  const tursoHttpCheck = await verifyTursoConnection({
    TURSO_DATABASE_URL: "http://turso.example.com",
    TURSO_AUTH_TOKEN: "token-123",
    FORCE_PQC: "true",
  });
  assert.strictEqual(tursoHttpCheck.ok, false);
  assert.strictEqual(tursoHttpCheck.errorCode, "invalid_url");

  // 7d. ECH raw probe & speculative ECH injection are bypassed when FORCE_PQC=true
  updateActiveCfProxyCidrs(["104.16.0.0/13"]);
  clearEchSupportCache();
  assert.strictEqual(
    await verifyCloudflareDomainEchSupport("example.org", "104.20.38.66", "cloudflare-ech.com", true),
    null,
    "ECH raw classical probe must return null without connecting under FORCE_PQC=true"
  );
  const qRaw = buildDNSQuery("unadvertised-cf.example", "HTTPS");
  const upstreamHttps = buildResponse(qRaw, "HTTPS", "1 . alpn=h2 ipv4hint=104.20.38.66", 300, 0);
  const echResult = await processBestEffortEch(
    { name: "unadvertised-cf.example", type: "HTTPS", raw: qRaw },
    parseDNSAnswer(upstreamHttps),
    upstreamHttps,
    {
      env: { SERVERFULL_HOST: "127.0.0.1", FORCE_PQC: "true" } as any,
      profileId: "test-prof",
      startTime: Date.now(),
      ctx: { waitUntil() {}, passThroughOnException() {} } as any,
    },
    {
      upstream: ["https://1.1.1.1/dns-query"],
      default_policy: "ALLOW",
      ecs: { enabled: false, use_client_ip: false },
      log_retention_days: 7,
      best_effort_ech: { enabled: true },
    },
    new Request("https://dns.local/test-prof"),
    async () => ({ answer: new Uint8Array(), latency: 1, ttl: 300, action: "PASS" }),
    "Pass"
  );
  assert.strictEqual(echResult.effectiveReason, "Pass");
  assert.ok(!echResult.parsedAnswers[0].data.includes("ech="), "Must not speculatively inject unverified ECH when FORCE_PQC=true");
  console.log("    ✓ All anti-downgrade & FORCE_PQC enforcement checks passed!");

  console.log("\n================================================================");
  console.log("   ALL INTEGRATION TESTS PASSED (100% SUCCESS)!");
  console.log("================================================================\n");
}

runTestSuite().catch((err: unknown) => {
  console.error("Test failed:", err);
  process.exit(1);
});
