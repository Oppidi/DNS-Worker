import React from "react";
import { useTranslation } from "react-i18next";
import type { RecoveryKeyInputProps } from "./types";
import { useRecoveryKeyState } from "./useRecoveryKeyState";
import { MnemonicWordGrid } from "./MnemonicWordGrid";
import { LegacyDigitGroups } from "./LegacyDigitGroups";
import { ValidationStatusBanner } from "./ValidationStatusBanner";

export type { RecoveryKeyInputProps } from "./types";

/**
 * Dual-mode RecoveryKeyInput supporting:
 * 1. 128-bit entropy BIP-39 12-word mnemonic (default) with per-word dictionary + SHA-256 4-bit checksum validation.
 * 2. Legacy 30-digit (5 x 6-digit) key with Modulo 11 per-group checksum validation.
 * Reports strict `onValidityChange` so parent forms enforce checksum verification before submission.
 */
export const RecoveryKeyInput: React.FC<RecoveryKeyInputProps> = ({
  value,
  onChange,
  onValidityChange,
  disabled = false,
  autoFocus = true,
  className = "",
}) => {
  const { t } = useTranslation();
  const {
    mode,
    setMode,
    touchedWords,
    setTouchedWords,
    validation,
    wordRefs,
    legacyRefs,
    wordSlots,
    legacyGroups,
    allSlotsFilled,
    invalidMnemonicWords,
    isMnemonicChecksumError,
    invalidLegacyIndices,
    handleModeToggle,
  } = useRecoveryKeyState({
    value,
    onChange,
    onValidityChange,
    autoFocus,
  });

  return (
    <div className={`space-y-2.5 ${className}`}>
      {mode === "mnemonic" ? (
        <MnemonicWordGrid
          wordSlots={wordSlots}
          touchedWords={touchedWords}
          setTouchedWords={setTouchedWords}
          allSlotsFilled={allSlotsFilled}
          isMnemonicChecksumError={isMnemonicChecksumError}
          isValid={validation.valid}
          disabled={disabled}
          wordRefs={wordRefs}
          onChange={onChange}
          setMode={setMode}
        />
      ) : (
        <LegacyDigitGroups
          legacyGroups={legacyGroups}
          disabled={disabled}
          legacyRefs={legacyRefs}
          onChange={onChange}
          setMode={setMode}
        />
      )}

      <ValidationStatusBanner
        mode={mode}
        validation={validation}
        invalidMnemonicWords={invalidMnemonicWords}
        isMnemonicChecksumError={isMnemonicChecksumError}
        invalidLegacyIndices={invalidLegacyIndices}
      />

      <div className="flex justify-center">
        <button
          type="button"
          onClick={handleModeToggle}
          disabled={disabled}
          className="text-[11px] text-gray-500 hover:text-blue-600 dark:hover:text-blue-400 hover:underline bg-transparent border-none cursor-pointer p-0 font-normal"
        >
          {mode === "mnemonic"
            ? t("auth.switchToLegacyRecoveryKey", "使用旧版 30 位数字恢复密钥")
            : t("auth.switchToMnemonicRecoveryKey", "使用 12 词助记词恢复密钥")}
        </button>
      </div>
    </div>
  );
};
