/// <reference types="node" />
/**
 * @file test_crypto_worker_benchmark.ts
 * @description Functional compatibility suite and side-by-side performance benchmark
 * running inside a real constrained Cloudflare Worker runtime (`Miniflare` / `workerd` + D1).
 */

import assert from "node:assert";
import path from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { EMBEDDED_MIGRATIONS } from "../src/lib/turso/embeddedMigrations";
import { initNodeGlobals } from "../src/serverfull/cache";

interface BenchmarkEntry {
  name: string;
  iterations: number;
  legacyTotalMs: number;
  optimizedTotalMs: number;
  speedup: number;
}

async function runTests(): Promise<void> {
  console.log(">>> [TEST] Booting Miniflare (workerd + D1) Crypto Optimization & Benchmark Suite...\n");
  initNodeGlobals();

  const repoRoot = path.resolve(__dirname, "..");

  const workerSrc = `
import {
  generateSessionHash,
  hashWithPBKDF2,
  hashPassword,
  verifyPassword,
  hashChallenge,
  hmacSha256,
  pbkdf2
} from ${JSON.stringify(path.join(repoRoot, "src/utils/crypto.ts"))};

async function rawSha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
import {
  importJwtSecret,
  signJWT,
  verifyJWT
} from ${JSON.stringify(path.join(repoRoot, "src/lib/jwt.ts"))};
import {
  generatePqcLogKeyPair,
  wrapPqcPrivateKeyWithRecoveryKey,
  unwrapPqcPrivateKeyWithRecoveryKey
} from ${JSON.stringify(path.join(repoRoot, "src/lib/crypto/e2ee/pqc.ts"))};
import {
  deriveRecoveryKek,
  RECOVERY_HKDF_SALT_PREFIX
} from ${JSON.stringify(path.join(repoRoot, "src/lib/crypto/e2ee/recovery.ts"))};
import { toBase64, fromBase64 } from ${JSON.stringify(path.join(repoRoot, "src/lib/crypto/e2ee/base64.ts"))};
import {
  generateTOTPSecret,
  verifyTOTPWithStep
} from ${JSON.stringify(path.join(repoRoot, "src/lib/totp.ts"))};
import { handleAuthRegisterRequest } from ${JSON.stringify(path.join(repoRoot, "src/api/auth/register.ts"))};
import { handleLoginRequest } from ${JSON.stringify(path.join(repoRoot, "src/api/auth/login.ts"))};
import { handleSessionLockRequest } from ${JSON.stringify(path.join(repoRoot, "src/api/auth/lock.ts"))};
import { handlePinRequest } from ${JSON.stringify(path.join(repoRoot, "src/api/account/security/pin.ts"))};
import { handlePasskeysRequest } from ${JSON.stringify(path.join(repoRoot, "src/api/account/security/passkeys.ts"))};
import { verifyAuthenticationResponse } from ${JSON.stringify(path.join(repoRoot, "src/lib/webauthn/assertion.ts"))};
import { ensureActiveDek, resolveDekLifetimeMs } from ${JSON.stringify(path.join(repoRoot, "src/lib/crypto/dekManager.ts"))};
import { KemKeyModel } from ${JSON.stringify(path.join(repoRoot, "src/models/kemKey.ts"))};

async function computeHotpForTest(secret, step) {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = [];
  let buf = 0, bits = 0;
  for (const ch of secret.toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    buf = (buf << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buf >> bits) & 0xff);
    }
  }
  const key = await crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const counterBytes = new Uint8Array(8);
  new DataView(counterBytes.buffer).setUint32(4, step >>> 0, false);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, counterBytes));
  const offset = sig[sig.length - 1] & 0x0f;
  const code = ((sig[offset] & 0x7f) << 24) | ((sig[offset + 1] & 0xff) << 16) | ((sig[offset + 2] & 0xff) << 8) | (sig[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, "0");
}

function b64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/verify-compat") {
      const results = {};

      // 1. Password v3 signup + prelogin (no serverSalt) + login
      {
        const signupRes = await handleAuthRegisterRequest(
          new Request("https://worker.test/api/auth/signup", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.1",
              "CF-IPLatitude": "35.6895",
              "CF-IPLongitude": "139.6917"
            },
            body: JSON.stringify({
              username: "v3user01",
              password: "StrongPassword!123"
            })
          }),
          env
        );
        if (signupRes.status !== 200) throw new Error("v3 signup failed: " + await signupRes.text());
        const row = await env.DB.prepare("SELECT password_version, hashed_password FROM users WHERE username = 'v3user01'").first();
        if (!row || row.password_version !== 3) throw new Error("Expected password_version = 3");

        const preRes = await handleLoginRequest(
          new Request("https://worker.test/api/auth/prelogin", {
            method: "POST",
            headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
            body: JSON.stringify({ username: "v3user01" })
          }),
          env
        );
        const preJson = await preRes.json();
        if (preJson.password_version !== 3 || preJson.serverSalt !== null) {
          throw new Error("v3 prelogin must not leak serverSalt");
        }
        const preCookie = preRes.headers.get("Set-Cookie").split(";")[0];

        const loginRes = await handleLoginRequest(
          new Request("https://worker.test/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Cookie": preCookie,
              "CF-Connecting-IP": "198.51.100.2",
              "CF-IPLatitude": "35.6895",
              "CF-IPLongitude": "139.6917"
            },
            body: JSON.stringify({ password: "StrongPassword!123" })
          }),
          env
        );
        if (loginRes.status !== 200) throw new Error("v3 login failed: " + await loginRes.text());
        const loginJson = await loginRes.json();
        const headerJson = JSON.parse(atob(loginJson.accessToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
        if (headerJson.alg !== "HS256") throw new Error("Expected HS256 JWT, got " + headerJson.alg);
        results.v3Flow = { accessToken: loginJson.accessToken };
      }

      // 2. Legacy v1 login auto-upgrades to v3; Legacy v2 challenge-response stays compatible
      {
        const now = Math.floor(Date.now() / 1000);
        const v1Hash = await hashPassword("LegacyV1Pass!123", 1);
        await env.DB.prepare(
          "INSERT INTO users (id, username, hashed_password, role, created_at, password_version, has_password) VALUES (?, ?, ?, 'user', ?, 1, 1)"
        ).bind("u_leg_v1", "legacyv1", v1Hash, now).run();

        const pre1 = await handleLoginRequest(
          new Request("https://worker.test/api/auth/prelogin", {
            method: "POST",
            headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.3" },
            body: JSON.stringify({ username: "legacyv1" })
          }),
          env
        );
        const pre1Cookie = pre1.headers.get("Set-Cookie").split(";")[0];
        const login1 = await handleLoginRequest(
          new Request("https://worker.test/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Cookie": pre1Cookie,
              "CF-Connecting-IP": "198.51.100.3",
              "CF-IPLatitude": "35.6895",
              "CF-IPLongitude": "139.6917"
            },
            body: JSON.stringify({ password: "LegacyV1Pass!123" })
          }),
          env
        );
        if (login1.status !== 200) throw new Error("v1 login failed: " + await login1.text());
        const upgradedRow = await env.DB.prepare("SELECT password_version FROM users WHERE id = 'u_leg_v1'").first();
        if (!upgradedRow || upgradedRow.password_version !== 3) throw new Error("Expected v1 auto-upgrade to v3");

        // v2 compatibility
        const clientHashV2 = await hashWithPBKDF2("LegacyV2Pass!123", new TextEncoder().encode("legacyv2"), 1000);
        const v2Hash = await hashPassword(clientHashV2, 2);
        await env.DB.prepare(
          "INSERT INTO users (id, username, hashed_password, role, created_at, password_version, has_password) VALUES (?, ?, ?, 'user', ?, 2, 1)"
        ).bind("u_leg_v2", "legacyv2", v2Hash, now).run();

        const pre2 = await handleLoginRequest(
          new Request("https://worker.test/api/auth/prelogin", {
            method: "POST",
            headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.4" },
            body: JSON.stringify({ username: "legacyv2" })
          }),
          env
        );
        const pre2Json = await pre2.json();
        const pre2Cookie = pre2.headers.get("Set-Cookie").split(";")[0];
        if (pre2Json.password_version !== 2 || !pre2Json.serverSalt) throw new Error("v2 prelogin metadata mismatch");

        const saltBytes = new Uint8Array(pre2Json.serverSalt.match(/.{2}/g).map(h => parseInt(h, 16)));
        const derivedBytes = await pbkdf2(clientHashV2, saltBytes, 100000, 256);
        const combined = new Uint8Array(16 + derivedBytes.length);
        combined.set(saltBytes);
        combined.set(derivedBytes, 16);
        const storedReconstructed = btoa(String.fromCharCode(...combined));
        const challengeResp = await hmacSha256(storedReconstructed, pre2Json.nonce);

        const login2 = await handleLoginRequest(
          new Request("https://worker.test/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Cookie": pre2Cookie,
              "CF-Connecting-IP": "198.51.100.4",
              "CF-IPLatitude": "35.6895",
              "CF-IPLongitude": "139.6917"
            },
            body: JSON.stringify({ password: challengeResp })
          }),
          env
        );
        if (login2.status !== 200) throw new Error("v2 legacy login failed: " + await login2.text());
        results.v1AndV2Compat = true;
      }

      // 3. Passwordless signup skips PBKDF2 and rejects password login
      {
        const pwlessRes = await handleAuthRegisterRequest(
          new Request("https://worker.test/api/auth/signup", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.5",
              "CF-IPLatitude": "35.6895",
              "CF-IPLongitude": "139.6917"
            },
            body: JSON.stringify({ username: "pwless_wk", skipPassword: true })
          }),
          env
        );
        if (pwlessRes.status !== 200) throw new Error("pwless signup failed");
        const row = await env.DB.prepare("SELECT hashed_password, has_password, password_version FROM users WHERE username = 'pwless_wk'").first();
        if (row.hashed_password !== "!PASSWORDLESS" || row.has_password !== 0 || row.password_version !== 3) {
          throw new Error("Passwordless user DB state unexpected: " + JSON.stringify(row));
        }
        results.passwordless = true;
      }

      // 4. PIN v2 (zero PBKDF2) + PIN v1 legacy compat
      {
        const token = results.v3Flow.accessToken;
        const v3User = await env.DB.prepare("SELECT id, username, role FROM users WHERE username = 'v3user01'").first();
        const pinVerifierV2 = "v2:" + (await rawSha256Hex("1234:" + v3User.id));

        const setPinRes = await handlePinRequest(
          new Request("https://worker.test/api/account/pin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pinHash: pinVerifierV2, password: "StrongPassword!123" })
          }),
          env,
          v3User,
          ["api", "account", "pin"],
          ctx
        );
        if (setPinRes.status !== 200) throw new Error("setPin v2 failed: " + await setPinRes.text());

        const nonceRes = await handleSessionLockRequest(
          new Request("https://worker.test/api/auth/unlock-session", {
            method: "GET",
            headers: { "Authorization": "Bearer " + token }
          }),
          env
        );
        const nonceJson = await nonceRes.json();
        if (nonceJson.pinVersion !== 2) throw new Error("Expected pinVersion 2");

        const unlockResp = await hmacSha256(pinVerifierV2, nonceJson.nonce);
        const unlockRes = await handleSessionLockRequest(
          new Request("https://worker.test/api/auth/unlock-session", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
            body: JSON.stringify({ pinHash: unlockResp, nonce: nonceJson.nonce })
          }),
          env
        );
        if (unlockRes.status !== 200) throw new Error("unlock v2 failed: " + await unlockRes.text());

        // Legacy v1 64-hex PIN compat check
        const legacyPinV1 = await rawSha256Hex("legacy-64-hex-v1-pin");
        await env.DB.prepare("UPDATE users SET pin_hash = ? WHERE id = ?").bind(legacyPinV1, v3User.id).run();
        const nonceRes1 = await handleSessionLockRequest(
          new Request("https://worker.test/api/auth/unlock-session", {
            method: "GET",
            headers: { "Authorization": "Bearer " + token }
          }),
          env
        );
        const nonceJson1 = await nonceRes1.json();
        if (nonceJson1.pinVersion !== 1) throw new Error("Expected pinVersion 1");
        const unlockResp1 = await hashChallenge(legacyPinV1, nonceJson1.nonce);
        const unlockRes1 = await handleSessionLockRequest(
          new Request("https://worker.test/api/auth/unlock-session", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
            body: JSON.stringify({ pinHash: unlockResp1, nonce: nonceJson1.nonce })
          }),
          env
        );
        if (unlockRes1.status !== 200) throw new Error("unlock v1 legacy failed: " + await unlockRes1.text());
        results.pinCompat = true;
      }

      // 5. Recovery Key HKDF-v1 + legacy PBKDF2-v1 unwrap compatibility (with CNSA 2.0 ML-KEM-1024)
      {
        const pqc = generatePqcLogKeyPair();
        const recKey = "123453-678908-246802-135798-987659";
        const wrappedNew = await wrapPqcPrivateKeyWithRecoveryKey(fromBase64(pqc.secretKeyBase64), recKey);
        if (!wrappedNew.salt.startsWith(RECOVERY_HKDF_SALT_PREFIX)) {
          throw new Error("Expected hkdf-v1 salt prefix");
        }
        const unwrappedNew = await unwrapPqcPrivateKeyWithRecoveryKey(
          wrappedNew.encryptedSk,
          wrappedNew.iv,
          wrappedNew.salt,
          recKey
        );
        if (toBase64(unwrappedNew) !== pqc.secretKeyBase64) throw new Error("HKDF PQC unwrap mismatch");

        // Legacy raw Base64 salt + PBKDF2-v1 wrap
        const legSalt = crypto.getRandomValues(new Uint8Array(16));
        const legIv = crypto.getRandomValues(new Uint8Array(12));
        const legKek = await deriveRecoveryKek(recKey, legSalt, "pbkdf2-v1");
        const legCt = await crypto.subtle.encrypt({ name: "AES-GCM", iv: legIv }, legKek, fromBase64(pqc.secretKeyBase64));
        const unwrappedLegacy = await unwrapPqcPrivateKeyWithRecoveryKey(
          toBase64(legCt),
          toBase64(legIv),
          toBase64(legSalt),
          recKey
        );
        if (toBase64(unwrappedLegacy) !== pqc.secretKeyBase64) throw new Error("Legacy PBKDF2 PQC unwrap mismatch");
        results.recoveryCompat = true;
      }

      // 6. JWT HS256 + legacy HS512 verification compatibility
      {
        const secret = env.JWT_SECRET;
        const legacyKey512 = await importJwtSecret(secret, "HS512");
        const legacyTok512 = await signJWT({ userId: "u1", exp: Math.floor(Date.now() / 1000) + 60 }, legacyKey512);
        const verified512 = await verifyJWT(legacyTok512, secret);
        if (!verified512 || verified512.userId !== "u1") throw new Error("Legacy HS512 JWT verify failed");

        const key256 = await importJwtSecret(secret);
        const tok256 = await signJWT({ userId: "u2", exp: Math.floor(Date.now() / 1000) + 60 }, key256);
        const verified256 = await verifyJWT(tok256, secret);
        if (!verified256 || verified256.userId !== "u2") throw new Error("HS256 JWT verify failed");
        results.jwtCompat = true;
      }

      // 7. TOTP direct 6-digit + legacy salted SHA-256 compat
      {
        const sec = generateTOTPSecret();
        const step = Math.floor(Date.now() / 1000 / 30);
        const code = await computeHotpForTest(sec, step);
        const directRes = await verifyTOTPWithStep(sec, code);
        if (!directRes.valid) throw new Error("Direct TOTP failed");
        const salt = "totp-salt-123";
        const legacyHash = await rawSha256Hex(code + salt);
        const legacyRes = await verifyTOTPWithStep(sec, legacyHash, salt);
        if (!legacyRes.valid) throw new Error("Legacy salted TOTP failed");
        results.totpCompat = true;
      }

      // 8. Passkey ES256-only registration options + RS256 read-only assertion verify
      {
        const v3User = await env.DB.prepare("SELECT id, username, role FROM users WHERE username = 'v3user01'").first();
        const regOptRes = await handlePasskeysRequest(
          new Request("https://worker.test/api/account/passkeys/register/options", { method: "POST" }),
          env,
          v3User,
          ["api", "account", "passkeys", "register", "options"],
          ctx
        );
        const regOpt = await regOptRes.json();
        if (regOpt.pubKeyCredParams.length !== 1 || regOpt.pubKeyCredParams[0].alg !== -7) {
          throw new Error("Expected ES256-only registration pubKeyCredParams: " + JSON.stringify(regOpt.pubKeyCredParams));
        }

        // Legacy RS256 read-only assertion verification
        const rsaKp = await crypto.subtle.generateKey(
          { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          true,
          ["sign", "verify"]
        );
        const spki = b64u(await crypto.subtle.exportKey("spki", rsaKp.publicKey));
        const challenge = "rs256-test-challenge";
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: "webauthn.get",
          challenge,
          origin: "https://worker.test"
        }));
        const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("worker.test")));
        const authData = new Uint8Array(37);
        authData.set(rpHash, 0);
        authData[32] = 0x05;
        authData[36] = 1;
        const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
        const signed = new Uint8Array(authData.length + clientHash.length);
        signed.set(authData, 0);
        signed.set(clientHash, authData.length);
        const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsaKp.privateKey, signed);
        const rsaVerified = await verifyAuthenticationResponse({
          clientDataJSON: b64u(clientDataBytes),
          authenticatorData: b64u(authData),
          signature: b64u(sig),
          publicKeySpki: spki,
          algorithm: -257,
          expectedChallenge: challenge,
          expectedOrigin: "https://worker.test",
          expectedRpId: "worker.test",
          previousSignCount: 0
        });
        if (rsaVerified.signCount !== 1) throw new Error("Legacy RS256 assertion verification failed");
        results.passkeyCompat = true;
      }

      // 9. Cloudflare D1 real BLOB storage for ML-KEM-1024 kem_ct & 4h DEK TTL
      {
        const nowSec = Math.floor(Date.now() / 1000);
        const ownerRow = await env.DB.prepare("SELECT id FROM users LIMIT 1").first();
        await env.DB.prepare(
          "INSERT INTO profiles (id, profile_key, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).bind("prof_d1_blob", "d1blob", ownerRow.id, "Blob Test", "{}", nowSec, nowSec).run();

        const pqcPair = generatePqcLogKeyPair();
        const lifetimeMs = resolveDekLifetimeMs(undefined);
        if (lifetimeMs !== 14400 * 1000) throw new Error("Expected default 4h DEK TTL in D1 test");

        const dek = await ensureActiveDek(env.DB, "prof_d1_blob", pqcPair.publicKeyBase64, "ML-KEM-1024", lifetimeMs);
        const rawCheck = await env.DB.prepare(
          "SELECT typeof(kem_ct) as t, length(kem_ct) as len, created_at, expires_at FROM kem_keys WHERE id = ?"
        ).bind(dek.kemKeyId).first();
        if (!rawCheck || rawCheck.t !== "blob" || rawCheck.len !== 1568) {
          throw new Error("Expected D1 kem_ct BLOB(1568), got: " + JSON.stringify(rawCheck));
        }
        if (rawCheck.expires_at - rawCheck.created_at !== 14400) {
          throw new Error("Expected 14400s TTL in kem_keys row");
        }
        const modelRow = await new KemKeyModel(env.DB).getById(dek.kemKeyId);
        if (!modelRow || typeof modelRow.kem_ct !== "string" || modelRow.kem_ct.length !== 2092) {
          throw new Error("Expected KemKeyModel.getById to normalize D1 BLOB into 2092-char Base64");
        }
        results.d1KemBlob = true;
      }

      return new Response(JSON.stringify({ ok: true, results }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/api/benchmark") {
      const benchmarks = [];

      // Warm up subtle crypto
      await rawSha256Hex("warmup");

      // A. generateSessionHash: Legacy 100-round PBKDF2 vs Optimized single SHA-256
      {
        const iters = 100;
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          await hashWithPBKDF2("s_abcdef1234567890" + i, new TextEncoder().encode("u_001"), 100, 256);
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          await generateSessionHash("s_abcdef1234567890" + i, "u_001");
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "Session Hash (100x PBKDF2 vs 1x SHA-256)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      // B. Recovery Key KEK Derivation: Legacy 100k PBKDF2 vs Optimized HKDF-SHA256
      {
        const iters = 5;
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const key = "123453-678908-246802-135798-987659";
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          await deriveRecoveryKek(key, salt, "pbkdf2-v1");
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          await deriveRecoveryKek(key, salt, "hkdf-v1");
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "Recovery Key KEK (100k PBKDF2 vs HKDF-SHA256)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      // C. Passwordless Signup Server Cost: Legacy 100k placeholder PBKDF2 vs Sentinel
      {
        const iters = 5;
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          await hashPassword("placeholder-random-64-chars-pass-" + i, 2);
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          const _sentinel = "!PASSWORDLESS";
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "Passwordless Signup Hash (100k PBKDF2 vs Sentinel)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      // D. Server PIN Unlock Challenge: Legacy 10k PBKDF2 vs Optimized HMAC-SHA256
      {
        const iters = 20;
        const pinHash = "a".repeat(64);
        const nonce = "n".repeat(32);
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          await hashChallenge(pinHash, nonce);
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          await hmacSha256("v2:" + pinHash, nonce);
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "Server PIN Challenge (10k PBKDF2 vs HMAC-SHA256)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      // E. JWT Import + Verify: Uncached HS512 import per call vs Cached HS256
      {
        const iters = 200;
        const secret = env.JWT_SECRET;
        const exp = Math.floor(Date.now() / 1000) + 900;
        const k512 = await importJwtSecret(secret, "HS512");
        const t512 = await signJWT({ userId: "u1", role: "user", sessionId: "s_1", exp }, k512);
        const k256 = await importJwtSecret(secret, "HS256");
        const t256 = await signJWT({ userId: "u1", role: "user", sessionId: "s_1", exp }, k256);

        // Simulate uncached SHA-256 + importKey + verify HS512 per request
        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          const salted = new TextEncoder().encode(secret + ":DNS_WORKER_JWT_KEY_SALT_v1");
          const raw = await crypto.subtle.digest("SHA-256", salted);
          const uncachedKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-512" }, false, ["sign", "verify"]);
          await verifyJWT(t512, uncachedKey);
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          await verifyJWT(t256, secret);
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "JWT Per-Request Verify (Uncached HS512 vs Cached HS256)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      // F. TOTP Verify: Salted client SHA-256 + 3x server SHA-256 vs Direct 6-digit
      {
        const iters = 30;
        const sec = generateTOTPSecret();
        const step = Math.floor(Date.now() / 1000 / 30);
        const code = await computeHotpForTest(sec, step);
        const salt = "fixed-test-salt";
        const hashedCode = await rawSha256Hex(code + salt);

        const t0 = performance.now();
        for (let i = 0; i < iters; i++) {
          await verifyTOTPWithStep(sec, hashedCode, salt);
        }
        const legacyMs = performance.now() - t0;

        const t1 = performance.now();
        for (let i = 0; i < iters; i++) {
          await verifyTOTPWithStep(sec, code);
        }
        const optMs = performance.now() - t1;
        benchmarks.push({
          name: "TOTP Verification (Salted SHA-256 vs Direct over TLS)",
          iterations: iters,
          legacyTotalMs: legacyMs,
          optimizedTotalMs: optMs,
          speedup: legacyMs / Math.max(optMs, 0.001)
        });
      }

      return new Response(JSON.stringify({ benchmarks }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    return new Response("Not Found", { status: 404 });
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

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundled.outputFiles[0].text,
      compatibilityDate: "2026-02-28",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "test-crypto-opt-db" },
      bindings: {
        JWT_SECRET: "benchmark_super_secure_jwt_secret_key_64_characters_long_0001"
      }
    } as any)
  );

  try {
    const db = await mf.getD1Database("DB");
    const orderedMigrations = Object.entries(EMBEDDED_MIGRATIONS).sort(([a], [b]) => a.localeCompare(b));
    for (const [, sql] of orderedMigrations) {
      const normalizedSql = sql.replace(/\r\n/g, "\n");
      for (const stmt of unstable_splitSqlQuery(normalizedSql)) {
        const trimmed = stmt.trim();
        if (trimmed) {
          await db.prepare(trimmed).run();
        }
      }
    }

    console.log("1. Running backward-compatibility & functional verification inside workerd + D1...");
    const compatRes = await mf.dispatchFetch("https://worker.test/api/verify-compat");
    const compatBody = await compatRes.text();
    assert.strictEqual(compatRes.status, 200, `Worker compat verification failed: ${compatBody}`);
    const compatJson = JSON.parse(compatBody) as { ok: boolean; results: Record<string, unknown> };
    assert.strictEqual(compatJson.ok, true);
    assert.strictEqual(compatJson.results.v1AndV2Compat, true);
    assert.strictEqual(compatJson.results.passwordless, true);
    assert.strictEqual(compatJson.results.pinCompat, true);
    assert.strictEqual(compatJson.results.recoveryCompat, true);
    assert.strictEqual(compatJson.results.jwtCompat, true);
    assert.strictEqual(compatJson.results.totpCompat, true);
    assert.strictEqual(compatJson.results.passkeyCompat, true);
    assert.strictEqual(compatJson.results.d1KemBlob, true);
    console.log("   ✓ All v1/v2/v3 password, PIN v2/v1, HKDF/PBKDF2 recovery, HS256/HS512 JWT, TOTP, Passkey, and D1 BLOB KEM checks passed!\n");

    console.log("2. Running side-by-side constrained Worker (workerd) crypto benchmark...");
    const benchRes = await mf.dispatchFetch("https://worker.test/api/benchmark");
    const benchText = await benchRes.text();
    assert.strictEqual(benchRes.status, 200, `Worker benchmark failed: ${benchText}`);
    const benchJson = JSON.parse(benchText) as { benchmarks: BenchmarkEntry[] };

    for (const b of benchJson.benchmarks) {
      assert.ok(
        b.optimizedTotalMs <= b.legacyTotalMs + 1,
        `Expected optimization for ${b.name}: legacy=${b.legacyTotalMs}, opt=${b.optimizedTotalMs}`
      );
      console.log(
        `   - ${b.name} (${b.iterations} ops): Legacy=${b.legacyTotalMs.toFixed(2)}ms | Optimized=${b.optimizedTotalMs.toFixed(2)}ms | Speedup=${b.speedup.toFixed(1)}x`
      );
    }

    console.log("\n>>> [PASS] All Miniflare Worker crypto optimization & comparison tests passed!");
  } finally {
    await mf.dispose();
  }
}

runTests().catch((err) => {
  console.error(">>> [FAIL] Crypto Worker test failed:", err);
  process.exit(1);
});
