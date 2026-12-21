import {
  generateMnemonic128,
  validateMnemonic128,
  validateLegacyRecoveryGroup,
  validateLegacy30DigitKey,
  validateRecoveryKeyInput,
  normalizeRecoveryKeyForHash,
  isWordInBip39List,
  splitMnemonicWords,
  suggestBip39Words,
  detectRecoveryKeyFormat,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  LEGACY_RECOVERY_DIGIT_COUNT,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationReason,
  type RecoveryKeyValidationResult,
} from "../../../../src/lib/crypto/bip39";

export {
  generateMnemonic128,
  validateMnemonic128,
  validateLegacyRecoveryGroup,
  validateLegacy30DigitKey,
  validateRecoveryKeyInput,
  normalizeRecoveryKeyForHash,
  isWordInBip39List,
  splitMnemonicWords,
  suggestBip39Words,
  detectRecoveryKeyFormat,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  LEGACY_RECOVERY_DIGIT_COUNT,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationReason,
  type RecoveryKeyValidationResult,
};

/**
 * Validates a single 6-digit recovery key group using the Modulo 11 check algorithm.
 * Returns true if the 6-digit number is divisible by 11 with remainder 0.
 *
 * @param group - 6-digit numeric string
 * @returns boolean indicating validity
 */
export function validateRecoveryGroup(group: string): boolean {
  return validateLegacyRecoveryGroup(group);
}

/**
 * Formats a raw recovery key (either 12-word BIP-39 mnemonic or 30-digit legacy string).
 *
 * @param raw - Raw recovery key string
 * @returns Formatted recovery key
 */
export function formatRecoveryKey(raw: string): string {
  if (/[a-z]/i.test(raw)) {
    return splitMnemonicWords(raw).slice(0, MNEMONIC_WORD_COUNT).join(" ");
  }
  const digits = raw.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_DIGIT_COUNT);
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += 6) {
    groups.push(digits.slice(i, i + 6));
  }
  return groups.join("-");
}
