/**
 * @file bip39.ts
 * @description Standard 128-bit entropy BIP-39 12-word mnemonic generation, SHA-256
 * checksum validation, and legacy 30-digit Modulo 11 recovery key compatibility.
 * Pure Web Crypto module shared seamlessly across Cloudflare Workers, Node.js, and Web UI.
 */

import { BIP39_ENGLISH_WORDS } from "./bip39Wordlist";

export const MNEMONIC_ENTROPY_BYTES = 16; // 128 bits -> 12 words (4-bit SHA-256 checksum)
export const MNEMONIC_WORD_COUNT = 12;
export const LEGACY_RECOVERY_GROUP_COUNT = 5;
export const LEGACY_RECOVERY_GROUP_LENGTH = 6;
export const LEGACY_RECOVERY_DIGIT_COUNT =
  LEGACY_RECOVERY_GROUP_COUNT * LEGACY_RECOVERY_GROUP_LENGTH;

export type RecoveryKeyFormat = "mnemonic" | "legacy_30digit";
export type RecoveryKeyValidationReason =
  | "empty"
  | "incomplete"
  | "unknown_word"
  | "checksum_mismatch";

export interface MnemonicValidationResult {
  valid: boolean;
  reason?: RecoveryKeyValidationReason;
  invalidWordIndices: number[];
  words: string[];
  normalized: string;
}

export interface LegacyKeyValidationResult {
  valid: boolean;
  reason?: RecoveryKeyValidationReason;
  invalidGroupIndices: number[];
  groups: string[];
  normalized: string;
}

export interface RecoveryKeyValidationResult {
  valid: boolean;
  format: RecoveryKeyFormat | "unknown";
  reason?: RecoveryKeyValidationReason;
  invalidWordIndices: number[];
  invalidGroupIndices: number[];
  normalized: string;
}

const BIP39_WORD_INDEX = new Map<string, number>(
  BIP39_ENGLISH_WORDS.map((word, index) => [word, index])
);

function scrubBytes(buf: Uint8Array): void {
  buf.fill(0);
}

/**
 * Checks whether a single word is in the canonical 2048-word BIP-39 English list.
 */
export function isWordInBip39List(word: string): boolean {
  return BIP39_WORD_INDEX.has(word.normalize("NFKD").trim().toLowerCase());
}

/**
 * Returns up to `limit` BIP-39 dictionary words matching the given prefix.
 */
export function suggestBip39Words(prefix: string, limit: number = 6): string[] {
  const clean = prefix.normalize("NFKD").trim().toLowerCase();
  if (!clean) return [];
  const matches: string[] = [];
  for (const word of BIP39_ENGLISH_WORDS) {
    if (word.startsWith(clean)) {
      matches.push(word);
      if (matches.length >= limit) break;
    }
  }
  return matches;
}

/**
 * Converts a 16-byte (128-bit) entropy buffer into a 12-word BIP-39 mnemonic
 * with an embedded 4-bit SHA-256 checksum.
 *
 * @param entropy - Exactly 16 bytes of cryptographically random entropy.
 * @returns Space-separated 12-word mnemonic string.
 */
export async function entropy128ToMnemonic(entropy: Uint8Array): Promise<string> {
  if (entropy.length !== MNEMONIC_ENTROPY_BYTES) {
    throw new Error(`Expected ${MNEMONIC_ENTROPY_BYTES} bytes of entropy, got ${entropy.length}`);
  }

  const hashBuffer = await crypto.subtle.digest("SHA-256", entropy as BufferSource);
  const hashBytes = new Uint8Array(hashBuffer);
  const checksumNibble = (hashBytes[0] >> 4) & 0x0f;

  try {
    const words: string[] = [];
    for (let wordIdx = 0; wordIdx < MNEMONIC_WORD_COUNT; wordIdx++) {
      let idxValue = 0;
      const startBit = wordIdx * 11;
      for (let b = 0; b < 11; b++) {
        const bitPos = startBit + b;
        let bit = 0;
        if (bitPos < 128) {
          const byteIndex = bitPos >> 3;
          const bitOffset = 7 - (bitPos & 7);
          bit = (entropy[byteIndex] >> bitOffset) & 1;
        } else {
          const csOffset = 3 - (bitPos - 128);
          bit = (checksumNibble >> csOffset) & 1;
        }
        idxValue = (idxValue << 1) | bit;
      }
      words.push(BIP39_ENGLISH_WORDS[idxValue]);
    }
    return words.join(" ");
  } finally {
    scrubBytes(hashBytes);
  }
}

/**
 * Generates a fresh 128-bit entropy BIP-39 12-word recovery mnemonic via Web Crypto CSPRNG.
 */
export async function generateMnemonic128(): Promise<string> {
  const entropy = new Uint8Array(MNEMONIC_ENTROPY_BYTES);
  crypto.getRandomValues(entropy);
  try {
    return await entropy128ToMnemonic(entropy);
  } finally {
    scrubBytes(entropy);
  }
}

/**
 * Splits a raw mnemonic string into normalized lowercase tokens.
 */
export function splitMnemonicWords(input: string): string[] {
  return input
    .normalize("NFKD")
    .trim()
    .toLowerCase()
    .split(/[\s-]+/)
    .filter((w) => w.length > 0);
}

/**
 * Validates a 12-word BIP-39 mnemonic including dictionary membership and
 * 4-bit SHA-256 checksum verification.
 */
export async function validateMnemonic128(input: string): Promise<MnemonicValidationResult> {
  const words = splitMnemonicWords(input);
  const normalized = words.join(" ");

  if (words.length === 0) {
    return { valid: false, reason: "empty", invalidWordIndices: [], words, normalized };
  }

  const invalidWordIndices: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < words.length; i++) {
    const idx = BIP39_WORD_INDEX.get(words[i]);
    if (idx === undefined) {
      invalidWordIndices.push(i);
      indices.push(0);
    } else {
      indices.push(idx);
    }
  }

  if (invalidWordIndices.length > 0) {
    return {
      valid: false,
      reason: "unknown_word",
      invalidWordIndices,
      words,
      normalized,
    };
  }

  if (words.length !== MNEMONIC_WORD_COUNT) {
    return {
      valid: false,
      reason: "incomplete",
      invalidWordIndices: [],
      words,
      normalized,
    };
  }

  const entropy = new Uint8Array(MNEMONIC_ENTROPY_BYTES);
  let extractedChecksum = 0;

  try {
    for (let wordIdx = 0; wordIdx < MNEMONIC_WORD_COUNT; wordIdx++) {
      const idxValue = indices[wordIdx];
      const startBit = wordIdx * 11;
      for (let b = 0; b < 11; b++) {
        const bit = (idxValue >> (10 - b)) & 1;
        const bitPos = startBit + b;
        if (bitPos < 128) {
          if (bit === 1) {
            const byteIndex = bitPos >> 3;
            const bitOffset = 7 - (bitPos & 7);
            entropy[byteIndex] |= 1 << bitOffset;
          }
        } else {
          extractedChecksum = (extractedChecksum << 1) | bit;
        }
      }
    }

    const hashBuffer = await crypto.subtle.digest("SHA-256", entropy as BufferSource);
    const hashBytes = new Uint8Array(hashBuffer);
    const expectedChecksum = (hashBytes[0] >> 4) & 0x0f;
    scrubBytes(hashBytes);

    if (extractedChecksum !== expectedChecksum) {
      return {
        valid: false,
        reason: "checksum_mismatch",
        invalidWordIndices: [MNEMONIC_WORD_COUNT - 1],
        words,
        normalized,
      };
    }

    return {
      valid: true,
      invalidWordIndices: [],
      words,
      normalized,
    };
  } finally {
    scrubBytes(entropy);
  }
}

/**
 * Validates a single legacy 6-digit recovery key group using Modulo 11 check digit.
 */
export function validateLegacyRecoveryGroup(group: string): boolean {
  const clean = group.trim();
  if (!/^\d{6}$/.test(clean)) return false;
  return parseInt(clean, 10) % 11 === 0;
}

/**
 * Validates a legacy 30-digit (5 groups x 6 digits) recovery key and its per-group Modulo 11 checksums.
 */
export function validateLegacy30DigitKey(input: string): LegacyKeyValidationResult {
  const digits = input.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_DIGIT_COUNT);
  const groups: string[] = [];
  for (let i = 0; i < LEGACY_RECOVERY_GROUP_COUNT; i++) {
    groups.push(digits.slice(i * LEGACY_RECOVERY_GROUP_LENGTH, (i + 1) * LEGACY_RECOVERY_GROUP_LENGTH));
  }

  const invalidGroupIndices = groups
    .map((grp, idx) =>
      grp.length === LEGACY_RECOVERY_GROUP_LENGTH && !validateLegacyRecoveryGroup(grp) ? idx : -1
    )
    .filter((idx) => idx !== -1);

  if (!digits) {
    return { valid: false, reason: "empty", invalidGroupIndices: [], groups, normalized: "" };
  }
  if (invalidGroupIndices.length > 0) {
    return {
      valid: false,
      reason: "checksum_mismatch",
      invalidGroupIndices,
      groups,
      normalized: digits,
    };
  }
  if (digits.length !== LEGACY_RECOVERY_DIGIT_COUNT) {
    return {
      valid: false,
      reason: "incomplete",
      invalidGroupIndices: [],
      groups,
      normalized: digits,
    };
  }

  return {
    valid: true,
    invalidGroupIndices: [],
    groups,
    normalized: digits,
  };
}

/**
 * Normalizes a recovery key (either 12-word BIP-39 mnemonic or legacy 30-digit string)
 * consistently across authentication verification, salted storage hashing, and E2EE KEK derivation.
 */
export function normalizeRecoveryKeyForHash(input: string): string {
  const trimmed = input.normalize("NFKD").trim();
  if (!trimmed) return "";

  if (/[a-z]/i.test(trimmed)) {
    return splitMnemonicWords(trimmed).join(" ");
  }

  return trimmed.replace(/[-\s]/g, "").toUpperCase();
}

/**
 * Detects whether a raw input string matches mnemonic words or legacy numeric recovery key format.
 */
export function detectRecoveryKeyFormat(input: string): RecoveryKeyFormat | "unknown" {
  const trimmed = input.trim();
  if (!trimmed) return "unknown";
  if (/[a-z]/i.test(trimmed)) return "mnemonic";
  if (/^\d[\d\s-]*$/.test(trimmed)) return "legacy_30digit";
  return "unknown";
}

/**
 * Validates either a 12-word BIP-39 mnemonic (dictionary + SHA-256 checksum)
 * or a legacy 30-digit Modulo 11 recovery key.
 */
export async function validateRecoveryKeyInput(input: string): Promise<RecoveryKeyValidationResult> {
  const trimmed = input.trim();
  if (!trimmed) {
    return {
      valid: false,
      format: "unknown",
      reason: "empty",
      invalidWordIndices: [],
      invalidGroupIndices: [],
      normalized: "",
    };
  }

  const format = detectRecoveryKeyFormat(trimmed);
  if (format === "mnemonic") {
    const res = await validateMnemonic128(trimmed);
    return {
      valid: res.valid,
      format: "mnemonic",
      reason: res.reason,
      invalidWordIndices: res.invalidWordIndices,
      invalidGroupIndices: [],
      normalized: res.normalized,
    };
  }

  if (format === "legacy_30digit") {
    const res = validateLegacy30DigitKey(trimmed);
    return {
      valid: res.valid,
      format: "legacy_30digit",
      reason: res.reason,
      invalidWordIndices: [],
      invalidGroupIndices: res.invalidGroupIndices,
      normalized: res.normalized,
    };
  }

  return {
    valid: false,
    format: "unknown",
    reason: "unknown_word",
    invalidWordIndices: [],
    invalidGroupIndices: [],
    normalized: normalizeRecoveryKeyForHash(trimmed),
  };
}
