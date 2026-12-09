/**
 * @file test_recovery_bip39_and_salts.ts
 * @description Verification tests for:
 * 1. Canonical BIP-39 128-bit entropy mnemonic generation, test vectors, and 4-bit SHA-256 checksum validation
 * 2. Legacy 30-digit Modulo 11 recovery key compatibility & checksum rejection
 * 3. Salted recovery key storage hashes (v2:<salt>:<digest>), isolate-salted DNS cache keys, and salted session hashes
 * 4. UI recovery key / TOTP / PIN input validation enforcement across all entry points
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BIP39_ENGLISH_WORDS,
} from "../src/lib/crypto/bip39Wordlist";
import {
  entropy128ToMnemonic,
  generateMnemonic128,
  validateMnemonic128,
  validateRecoveryKeyInput,
  normalizeRecoveryKeyForHash,
} from "../src/lib/crypto/bip39";
import {
  generateRecoveryKey,
  generateRecoveryGroup,
  hashRecoveryKey,
  findMatchingRecoveryKey,
} from "../src/lib/totp";
import {
  computeDnsCacheKey,
  computeDnsCacheKeySync,
} from "../src/pipeline/cache";
import { generateSessionHash } from "../src/utils/crypto";

async function testBip39VectorsAndChecksum(): Promise<void> {
  console.log("1. Testing canonical BIP-39 128-bit wordlist, test vectors, and checksum...");

  assert.equal(BIP39_ENGLISH_WORDS.length, 2048, "BIP-39 wordlist must contain exactly 2048 words");

  // Official BIP-39 128-bit test vector: all zeros
  const zeroEntropy = new Uint8Array(16).fill(0x00);
  const zeroMnemonic = await entropy128ToMnemonic(zeroEntropy);
  assert.equal(
    zeroMnemonic,
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
  );

  // Official BIP-39 128-bit test vector: all 0xff
  const onesEntropy = new Uint8Array(16).fill(0xff);
  const onesMnemonic = await entropy128ToMnemonic(onesEntropy);
  assert.equal(
    onesMnemonic,
    "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong"
  );

  // Generated mnemonic via generateRecoveryKey()
  const generated = await generateRecoveryKey();
  assert.equal(generated.split(" ").length, 12, "generateRecoveryKey() must emit 12 BIP-39 words");

  const validRes = await validateMnemonic128(generated);
  assert.equal(validRes.valid, true, "Freshly generated mnemonic must pass SHA-256 checksum");

  // Tampering last checksum word ("about" -> "above") must fail checksum verification
  const tamperedChecksum =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon above";
  const badChecksumRes = await validateRecoveryKeyInput(tamperedChecksum);
  assert.equal(badChecksumRes.valid, false);
  assert.equal(badChecksumRes.reason, "checksum_mismatch");

  // Non-dictionary word must fail with unknown_word & highlight word index
  const badWordRes = await validateRecoveryKeyInput(
    "abandon notabip39word abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
  );
  assert.equal(badWordRes.valid, false);
  assert.equal(badWordRes.reason, "unknown_word");
  assert.deepEqual(badWordRes.invalidWordIndices, [1]);

  // Incomplete mnemonic must fail with incomplete
  const shortRes = await validateRecoveryKeyInput("abandon abandon about");
  assert.equal(shortRes.valid, false);
  assert.equal(shortRes.reason, "incomplete");

  // Legacy 30-digit Mod-11 compatibility
  const legacyGroups: string[] = [];
  for (let i = 0; i < 5; i++) legacyGroups.push(generateRecoveryGroup());
  const legacyKey = legacyGroups.join("-");
  const legacyValid = await validateRecoveryKeyInput(legacyKey);
  assert.equal(legacyValid.valid, true, "Valid legacy 30-digit Mod-11 key must pass");
  assert.equal(legacyValid.format, "legacy_30digit");

  // Altering a digit in legacy key group 2 must fail Modulo 11 checksum
  const lastDigit = legacyGroups[1][5];
  const brokenDigit = lastDigit === "9" ? "8" : String(Number(lastDigit) + 1);
  const brokenGroups = [...legacyGroups];
  brokenGroups[1] = `${legacyGroups[1].slice(0, 5)}${brokenDigit}`;
  const legacyBroken = await validateRecoveryKeyInput(brokenGroups.join("-"));
  assert.equal(legacyBroken.valid, false);
  assert.equal(legacyBroken.reason, "checksum_mismatch");
  assert.deepEqual(legacyBroken.invalidGroupIndices, [1]);

  console.log("   ✓ BIP-39 vectors, 4-bit SHA-256 checksum, and Mod-11 compatibility verified.");
}

async function testSaltedDigests(): Promise<void> {
  console.log("2. Testing salted digests (Recovery Keys, DNS Cache Keys, Session Hashes)...");

  const mnemonic = await generateMnemonic128();
  const h1 = await hashRecoveryKey(mnemonic);
  const h2 = await hashRecoveryKey(mnemonic);

  assert.match(h1, /^v2:[a-f0-9]{32}:[a-f0-9]{64}$/, "Recovery key hash must use salted v2 format");
  assert.match(h2, /^v2:[a-f0-9]{32}:[a-f0-9]{64}$/);
  assert.notEqual(h1, h2, "Per-key random salt must ensure distinct digests for identical input");

  // Match succeeds even with uppercase/hyphens/extra spaces
  const formattedVariant = mnemonic.toUpperCase().replace(/\s+/g, "  -  ");
  assert.equal(
    await findMatchingRecoveryKey(formattedVariant, [{ hash: h1 }]),
    0,
    "findMatchingRecoveryKey must match salted v2 hash regardless of casing or separator style"
  );

  // Submitting stored hash directly must fail
  assert.equal(
    await findMatchingRecoveryKey(h1, [{ hash: h1 }]),
    -1,
    "Stored hash string must never verify as plaintext key"
  );

  // Legacy unsalted SHA-256 compatibility check
  const legacyKey = "123453-678908-246802-135798-987659";
  const unsaltedLegacy = crypto
    .createHash("sha256")
    .update(normalizeRecoveryKeyForHash(legacyKey))
    .digest("hex");
  assert.equal(
    await findMatchingRecoveryKey(legacyKey, [{ hash: unsaltedLegacy }]),
    0,
    "Legacy unsalted SHA-256 recovery hashes must stay readable until rotated"
  );

  // DNS cache key must not equal unsalted raw digest
  const unsaltedCache = crypto
    .createHash("sha256")
    .update("prof_1\0example.com\0A\0cd0:ar0:")
    .digest("hex");
  const saltedCacheSync = computeDnsCacheKeySync("prof_1", "example.com", "A", "cd0:ar0:");
  const saltedCacheAsync = await computeDnsCacheKey("prof_1", "example.com", "A", "cd0:ar0:");
  if (saltedCacheSync !== null) {
    assert.notEqual(saltedCacheSync, unsaltedCache, "DNS cache sync key must be isolate-salted");
    assert.equal(saltedCacheSync, saltedCacheAsync, "Sync and async DNS cache keys must match within isolate");
  }
  assert.notEqual(saltedCacheAsync, unsaltedCache, "DNS cache key must be isolate-salted");

  // Session hash must be domain-salted
  const legacyUnsaltedSession = crypto
    .createHash("sha256")
    .update("u_123:sess_456")
    .digest("hex");
  const saltedSession = await generateSessionHash("sess_456", "u_123");
  assert.notEqual(saltedSession, legacyUnsaltedSession, "Session hash must include versioned domain salt");

  console.log("   ✓ All recovery key, DNS cache, and session digests verified as properly salted.");
}

function testUiValidationEnforcement(): void {
  console.log("3. Verifying UI components enforce checksum & format validation...");

  const repoRoot = path.resolve(__dirname, "..");
  const recoveryDialogs = [
    "web/src/components/login/LoginMfaStep.tsx",
    "web/src/components/login/ForgotPasswordMfaStep.tsx",
    "web/src/views/AccountView/components/verify/forms/RecoveryKeyVerifyForm.tsx",
    "web/src/views/AccountView/components/e2ee/components/InitRecoveryDialog.tsx",
    "web/src/views/AccountView/components/e2ee/components/UnlockRecoveryDialog.tsx",
    "web/src/views/LogsView/components/UnlockWithRecoveryDialog.tsx",
  ];

  for (const relPath of recoveryDialogs) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
    assert.ok(
      content.includes("RecoveryKeyInput"),
      `${relPath} must render RecoveryKeyInput instead of plain unvalidated InputGroup`
    );
    assert.ok(
      content.includes("onValidityChange"),
      `${relPath} must wire onValidityChange to gate form submission`
    );
  }

  const submitHooks = [
    "web/src/components/login/hooks/useMfaStep.ts",
    "web/src/components/login/useForgotPasswordForm.ts",
    "web/src/views/AccountView/components/VerifyIdentityDialog.tsx",
    "web/src/views/AccountView/components/e2ee/hooks/useE2eeRecoveryDialogs.ts",
    "web/src/views/LogsView/hooks/useLogsE2ee.ts",
  ];

  for (const relPath of submitHooks) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
    assert.ok(
      content.includes("validateRecoveryKeyInput"),
      `${relPath} must validate recovery key checksum inside submit handler`
    );
  }

  const setupPin = fs.readFileSync(
    path.join(repoRoot, "web/src/views/AccountView/components/SetupPinDialog.tsx"),
    "utf8"
  );
  assert.ok(setupPin.includes("!PIN_REGEX.test(newPin)") && setupPin.includes("newPin !== confirmPin"));

  const disablePin = fs.readFileSync(
    path.join(repoRoot, "web/src/views/AccountView/components/DisablePinDialog.tsx"),
    "utf8"
  );
  assert.ok(disablePin.includes("verifyTotp.replace(/\\D/g, \"\").length !== 6"));

  console.log("   ✓ All Recovery Key, PIN, and TOTP forms enforce validation at UI & submit layers.");
}

async function main(): Promise<void> {
  await testBip39VectorsAndChecksum();
  await testSaltedDigests();
  testUiValidationEnforcement();
  console.log("\nAll BIP-39 mnemonic, salted digest, and UI validation enforcement tests passed.");
}

main().catch((err: unknown) => {
  console.error("Test failed:", err);
  process.exit(1);
});
