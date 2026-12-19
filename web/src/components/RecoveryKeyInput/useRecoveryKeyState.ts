import { useRef, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isWordInBip39List,
  validateLegacyRecoveryGroup,
  validateRecoveryKeyInput,
  MNEMONIC_WORD_COUNT,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationResult,
} from "../../utils/auth";
import { parseWordSlots, parseLegacyGroups } from "./helpers";

export interface UseRecoveryKeyStateParams {
  value: string;
  onChange: (value: string) => void;
  onValidityChange?: (valid: boolean, errorMessage?: string) => void;
  autoFocus: boolean;
}

export interface UseRecoveryKeyStateReturn {
  mode: RecoveryKeyFormat;
  setMode: React.Dispatch<React.SetStateAction<RecoveryKeyFormat>>;
  touchedWords: boolean[];
  setTouchedWords: React.Dispatch<React.SetStateAction<boolean[]>>;
  validation: RecoveryKeyValidationResult;
  wordRefs: React.MutableRefObject<(HTMLInputElement | null)[]>;
  legacyRefs: React.MutableRefObject<(HTMLInputElement | null)[]>;
  wordSlots: string[];
  legacyGroups: string[];
  allSlotsFilled: boolean;
  invalidMnemonicWords: number[];
  isMnemonicChecksumError: boolean;
  invalidLegacyIndices: number[];
  handleModeToggle: () => void;
}

export function useRecoveryKeyState({
  value,
  onChange,
  onValidityChange,
  autoFocus,
}: UseRecoveryKeyStateParams): UseRecoveryKeyStateReturn {
  const { t } = useTranslation();
  const wordRefs = useRef<(HTMLInputElement | null)[]>([]);
  const legacyRefs = useRef<(HTMLInputElement | null)[]>([]);
  const validityCallbackRef = useRef(onValidityChange);
  validityCallbackRef.current = onValidityChange;

  const [mode, setMode] = useState<RecoveryKeyFormat>(() => {
    const trimmed = value.trim();
    if (trimmed && /^\d[\d\s-]*$/.test(trimmed)) return "legacy_30digit";
    return "mnemonic";
  });

  const [touchedWords, setTouchedWords] = useState<boolean[]>(() =>
    Array.from({ length: MNEMONIC_WORD_COUNT }, () => false)
  );

  const [validation, setValidation] = useState<RecoveryKeyValidationResult>({
    valid: false,
    format: mode,
    reason: "empty",
    invalidWordIndices: [],
    invalidGroupIndices: [],
    normalized: "",
  });

  // Sync mode automatically if parent clears/injects opposite format
  useEffect(() => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (/[a-z]/i.test(trimmed) && mode !== "mnemonic") {
      setMode("mnemonic");
    } else if (/^\d[\d\s-]*$/.test(trimmed) && trimmed.replace(/\D/g, "").length >= 7 && mode !== "legacy_30digit") {
      setMode("legacy_30digit");
    }
  }, [value, mode]);

  // Run full BIP-39 SHA-256 / Modulo-11 checksum validation whenever value changes
  useEffect(() => {
    let cancelled = false;
    void validateRecoveryKeyInput(value).then((res) => {
      if (cancelled) return;
      setValidation(res);

      let errMsg: string | undefined;
      if (!res.valid && res.reason !== "empty") {
        if (res.reason === "unknown_word" && res.invalidWordIndices.length > 0) {
          const slotsText = res.invalidWordIndices.map((i) => `#${i + 1}`).join(", ");
          errMsg = t("auth.recoveryInvalidWordsDesc", {
            defaultValue: "第 {{slots}} 个助记词不在 BIP-39 词库中，请核对拼写",
            slots: slotsText,
          });
        } else if (res.reason === "checksum_mismatch" && res.format === "mnemonic") {
          errMsg = t("auth.recoveryMnemonicChecksumError", {
            defaultValue: "助记词 SHA-256 校验和验证失败，请核对单词拼写与顺序",
          });
        } else if (res.reason === "checksum_mismatch" && res.invalidGroupIndices.length > 0) {
          const groupsText = res.invalidGroupIndices.map((i) => i + 1).join(", ");
          errMsg = t("auth.recoveryChecksumErrorDesc", {
            defaultValue: "第 {{groups}} 组校验码错误，请核对后重试",
            groups: groupsText,
          });
        } else if (res.reason === "incomplete") {
          errMsg =
            mode === "mnemonic"
              ? t("auth.recoveryMnemonicIncomplete", "请输入完整的 12 个助记词")
              : t("auth.recoveryLegacyIncomplete", "请输入完整的 30 位应急恢复密钥");
        }
      }

      validityCallbackRef.current?.(res.valid, errMsg);
    });
    return () => {
      cancelled = true;
    };
  }, [value, mode, t]);

  useEffect(() => {
    if (!autoFocus) return;
    if (mode === "mnemonic") {
      wordRefs.current[0]?.focus();
    } else {
      legacyRefs.current[0]?.focus();
    }
  }, [autoFocus, mode]);

  const wordSlots = parseWordSlots(value);
  const legacyGroups = parseLegacyGroups(value);

  const handleModeToggle = (): void => {
    const nextMode: RecoveryKeyFormat = mode === "mnemonic" ? "legacy_30digit" : "mnemonic";
    setMode(nextMode);
    setTouchedWords(Array.from({ length: MNEMONIC_WORD_COUNT }, () => false));
    onChange("");
  };

  const allSlotsFilled = wordSlots.every((w) => w.length > 0);
  const invalidMnemonicWords = wordSlots
    .map((word, idx) =>
      word.length > 0 && (touchedWords[idx] || allSlotsFilled) && !isWordInBip39List(word) ? idx : -1
    )
    .filter((idx) => idx !== -1);

  const isMnemonicChecksumError =
    mode === "mnemonic" &&
    allSlotsFilled &&
    invalidMnemonicWords.length === 0 &&
    !validation.valid &&
    validation.reason === "checksum_mismatch";

  const invalidLegacyIndices = legacyGroups
    .map((grp, idx) => (grp.length === 6 && !validateLegacyRecoveryGroup(grp) ? idx : -1))
    .filter((idx) => idx !== -1);

  return {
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
  };
}
