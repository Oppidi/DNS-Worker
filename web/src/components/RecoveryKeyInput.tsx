import React, { useRef, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, AlertCircle } from "lucide-react";
import {
  isWordInBip39List,
  validateLegacyRecoveryGroup,
  validateRecoveryKeyInput,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  type RecoveryKeyFormat,
  type RecoveryKeyValidationResult,
} from "../utils/auth";

export interface RecoveryKeyInputProps {
  /** The full recovery key value (12-word mnemonic or formatted/raw legacy digits). */
  value: string;
  /** Callback triggered when value changes. */
  onChange: (value: string) => void;
  /** Callback reporting real-time checksum/format validity. */
  onValidityChange?: (valid: boolean, errorMessage?: string) => void;
  /** Whether inputs are disabled. */
  disabled?: boolean;
  /** Whether to auto-focus the first input slot on mount. */
  autoFocus?: boolean;
  /** Optional custom class name for container. */
  className?: string;
}

function parseWordSlots(val: string): string[] {
  const normalized = val.replace(/\r?\n/g, " ").toLowerCase();
  const rawTokens = normalized ? normalized.split(/[\s-]+/) : [];
  const slots: string[] = [];
  for (let i = 0; i < MNEMONIC_WORD_COUNT; i++) {
    slots.push((rawTokens[i] || "").replace(/[^a-z]/g, ""));
  }
  return slots;
}

function parseLegacyGroups(val: string): string[] {
  const digits = val.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_GROUP_COUNT * LEGACY_RECOVERY_GROUP_LENGTH);
  const groups: string[] = [];
  for (let i = 0; i < LEGACY_RECOVERY_GROUP_COUNT; i++) {
    groups.push(digits.slice(i * LEGACY_RECOVERY_GROUP_LENGTH, (i + 1) * LEGACY_RECOVERY_GROUP_LENGTH));
  }
  return groups;
}

function serializeWordSlots(slots: string[]): string {
  const trimmed = [...slots];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") {
    trimmed.pop();
  }
  return trimmed.join(" ");
}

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

  // ── Mnemonic 12-Word Handlers ──

  const handleWordChange = (index: number, rawInput: string): void => {
    // Auto-detect full 30-digit paste inside a word box
    const digitsOnly = rawInput.replace(/\D/g, "");
    if (digitsOnly.length >= 12 && !/[a-z]/i.test(rawInput)) {
      setMode("legacy_30digit");
      onChange(digitsOnly.slice(0, 30).replace(/(\d{6})(?=\d)/g, "$1-"));
      return;
    }

    // Check if multiple words pasted via space/newline
    if (/[\s-]/.test(rawInput.trim())) {
      const tokens = rawInput
        .normalize("NFKD")
        .toLowerCase()
        .split(/[\s-]+/)
        .map((w) => w.replace(/[^a-z]/g, ""))
        .filter(Boolean);
      if (tokens.length > 1) {
        const updated = [...wordSlots];
        const nextTouched = [...touchedWords];
        for (let k = 0; k < tokens.length && index + k < MNEMONIC_WORD_COUNT; k++) {
          updated[index + k] = tokens[k];
          nextTouched[index + k] = true;
        }
        setTouchedWords(nextTouched);
        onChange(serializeWordSlots(updated));
        const targetIdx = Math.min(MNEMONIC_WORD_COUNT - 1, index + tokens.length);
        wordRefs.current[targetIdx]?.focus();
        return;
      }
    }

    // Trailing space advances cleanly to next word slot
    const endsWithSpace = /\s$/.test(rawInput);
    const cleanedWord = rawInput.toLowerCase().replace(/[^a-z]/g, "");
    const updated = [...wordSlots];
    updated[index] = cleanedWord;
    onChange(serializeWordSlots(updated));

    if (endsWithSpace && cleanedWord.length > 0 && index < MNEMONIC_WORD_COUNT - 1) {
      setTouchedWords((prev) => {
        const next = [...prev];
        next[index] = true;
        return next;
      });
      wordRefs.current[index + 1]?.focus();
    }
  };

  const handleWordKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>): void => {
    if ((e.key === " " || e.key === "Enter") && wordSlots[index].length > 0 && index < MNEMONIC_WORD_COUNT - 1) {
      e.preventDefault();
      setTouchedWords((prev) => {
        const next = [...prev];
        next[index] = true;
        return next;
      });
      wordRefs.current[index + 1]?.focus();
    } else if (e.key === "Backspace" && wordSlots[index].length === 0 && index > 0) {
      e.preventDefault();
      wordRefs.current[index - 1]?.focus();
    }
  };

  const handleWordPaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>): void => {
    const pasted = e.clipboardData.getData("text");
    const digitsOnly = pasted.replace(/\D/g, "");
    if (!/[a-z]/i.test(pasted) && digitsOnly.length >= 12) {
      e.preventDefault();
      setMode("legacy_30digit");
      onChange(digitsOnly.slice(0, 30).replace(/(\d{6})(?=\d)/g, "$1-"));
      return;
    }

    const tokens = pasted
      .normalize("NFKD")
      .toLowerCase()
      .split(/[\s-]+/)
      .map((w) => w.replace(/[^a-z]/g, ""))
      .filter(Boolean);

    if (tokens.length > 1) {
      e.preventDefault();
      const updated = [...wordSlots];
      const nextTouched = [...touchedWords];
      for (let k = 0; k < tokens.length && index + k < MNEMONIC_WORD_COUNT; k++) {
        updated[index + k] = tokens[k];
        nextTouched[index + k] = true;
      }
      setTouchedWords(nextTouched);
      onChange(serializeWordSlots(updated));
      const nextIdx = Math.min(MNEMONIC_WORD_COUNT - 1, index + tokens.length - 1);
      wordRefs.current[nextIdx]?.focus();
    }
  };

  // ── Legacy 30-Digit Handlers ──

  const handleLegacyChange = (index: number, newText: string): void => {
    if (/[a-z]/i.test(newText)) {
      const tokens = newText
        .toLowerCase()
        .split(/[\s-]+/)
        .map((w) => w.replace(/[^a-z]/g, ""))
        .filter(Boolean);
      if (tokens.length > 0) {
        setMode("mnemonic");
        onChange(tokens.slice(0, MNEMONIC_WORD_COUNT).join(" "));
        return;
      }
    }

    const cleanDigits = newText.replace(/\D/g, "").slice(0, LEGACY_RECOVERY_GROUP_LENGTH);
    const updatedGroups = [...legacyGroups];
    updatedGroups[index] = cleanDigits;
    onChange(updatedGroups.join("-"));

    if (cleanDigits.length === LEGACY_RECOVERY_GROUP_LENGTH && index < LEGACY_RECOVERY_GROUP_COUNT - 1) {
      legacyRefs.current[index + 1]?.focus();
    }
  };

  const handleLegacyKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Backspace" && legacyGroups[index].length === 0 && index > 0) {
      e.preventDefault();
      legacyRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowLeft" && (e.currentTarget.selectionStart ?? 0) === 0 && index > 0) {
      e.preventDefault();
      legacyRefs.current[index - 1]?.focus();
    } else if (
      e.key === "ArrowRight" &&
      (e.currentTarget.selectionStart ?? 0) === legacyGroups[index].length &&
      index < LEGACY_RECOVERY_GROUP_COUNT - 1
    ) {
      e.preventDefault();
      legacyRefs.current[index + 1]?.focus();
    }
  };

  const handleLegacyPaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>): void => {
    const pasted = e.clipboardData.getData("text");
    if (/[a-z]/i.test(pasted)) {
      e.preventDefault();
      const tokens = pasted
        .toLowerCase()
        .split(/[\s-]+/)
        .map((w) => w.replace(/[^a-z]/g, ""))
        .filter(Boolean);
      setMode("mnemonic");
      onChange(tokens.slice(0, MNEMONIC_WORD_COUNT).join(" "));
      return;
    }

    const digits = pasted.replace(/\D/g, "");
    if (digits.length > 6) {
      e.preventDefault();
      const updatedGroups = [...legacyGroups];
      let offset = 0;
      for (let i = index; i < LEGACY_RECOVERY_GROUP_COUNT && offset < digits.length; i++) {
        const chunk = digits.slice(offset, offset + LEGACY_RECOVERY_GROUP_LENGTH);
        updatedGroups[i] = chunk;
        offset += chunk.length;
      }
      onChange(updatedGroups.join("-"));
      const nextIndex = Math.min(LEGACY_RECOVERY_GROUP_COUNT - 1, index + Math.ceil(digits.length / 6) - 1);
      legacyRefs.current[nextIndex]?.focus();
    }
  };

  const allSlotsFilled = wordSlots.every((w) => w.length > 0);
  const invalidMnemonicWords = wordSlots
    .map((word, idx) =>
      word.length > 0 && (touchedWords[idx] || allSlotsFilled) && !isWordInBip39List(word) ? idx : -1
    )
    .filter((idx) => idx !== -1);

  const isMnemonicChecksumError =
    mode === "mnemonic" && allSlotsFilled && invalidMnemonicWords.length === 0 && !validation.valid && validation.reason === "checksum_mismatch";

  const invalidLegacyIndices = legacyGroups
    .map((grp, idx) => (grp.length === 6 && !validateLegacyRecoveryGroup(grp) ? idx : -1))
    .filter((idx) => idx !== -1);

  return (
    <div className={`space-y-2.5 ${className}`}>
      {mode === "mnemonic" ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {wordSlots.map((word, idx) => {
            const isTouchedOrAllFilled = touchedWords[idx] || allSlotsFilled;
            const inList = word.length > 0 && isWordInBip39List(word);
            const isWordError = word.length > 0 && isTouchedOrAllFilled && !inList;
            const isChecksumSlotError = isMnemonicChecksumError && idx === MNEMONIC_WORD_COUNT - 1;

            let borderClass =
              "border-gray-300 dark:border-gray-600 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20";
            if (isWordError || isChecksumSlotError) {
              borderClass =
                "border-red-500 ring-2 ring-red-500/25 bg-red-50/40 dark:bg-red-950/20 text-red-600 dark:text-red-400";
            } else if (validation.valid && inList) {
              borderClass =
                "border-green-500/80 dark:border-green-500/60 bg-green-50/20 dark:bg-green-950/10";
            } else if (inList) {
              borderClass =
                "border-blue-400/70 dark:border-blue-500/50 bg-blue-50/10 dark:bg-blue-950/10";
            }

            return (
              <div
                key={idx}
                className={`flex items-center gap-1 rounded-lg border px-2 py-1.5 transition-all duration-150 ${borderClass}`}
              >
                <span className="text-[11px] font-mono text-gray-400 dark:text-gray-500 select-none w-5 shrink-0">
                  {idx + 1}.
                </span>
                <input
                  ref={(el) => {
                    wordRefs.current[idx] = el;
                  }}
                  type="text"
                  value={word}
                  disabled={disabled}
                  placeholder="word"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  onChange={(e) => handleWordChange(idx, e.target.value)}
                  onBlur={() => {
                    if (word.length > 0) {
                      setTouchedWords((prev) => {
                        const next = [...prev];
                        next[idx] = true;
                        return next;
                      });
                    }
                  }}
                  onKeyDown={(e) => handleWordKeyDown(idx, e)}
                  onPaste={(e) => handleWordPaste(idx, e)}
                  className="w-full min-w-0 bg-transparent border-none outline-none font-mono text-xs sm:text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-300 dark:placeholder:text-gray-600"
                />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-1 sm:gap-2">
          {legacyGroups.map((group, idx) => {
            const isComplete = group.length === 6;
            const isInvalid = isComplete && !validateLegacyRecoveryGroup(group);
            const isValid = isComplete && !isInvalid;

            let borderClass =
              "border-gray-300 dark:border-gray-600 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20";
            if (isInvalid) {
              borderClass =
                "border-red-500 ring-2 ring-red-500/30 bg-red-50/40 dark:bg-red-950/20 text-red-600 dark:text-red-400";
            } else if (isValid) {
              borderClass =
                "border-green-500/80 dark:border-green-500/60 bg-green-50/20 dark:bg-green-950/10 text-gray-900 dark:text-gray-100";
            }

            return (
              <React.Fragment key={idx}>
                <input
                  ref={(el) => {
                    legacyRefs.current[idx] = el;
                  }}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={group}
                  disabled={disabled}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  onChange={(e) => handleLegacyChange(idx, e.target.value)}
                  onKeyDown={(e) => handleLegacyKeyDown(idx, e)}
                  onPaste={(e) => handleLegacyPaste(idx, e)}
                  className={`w-full min-w-0 text-center font-mono text-xs sm:text-sm tracking-wider py-2 sm:py-2.5 px-1 rounded-lg border transition-all duration-150 outline-none ${borderClass}`}
                />
                {idx < 4 && (
                  <span className="text-gray-400 dark:text-gray-500 font-bold select-none text-xs">
                    -
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {/* Real-time Validation Status Banner */}
      {invalidMnemonicWords.length > 0 && (
        <p className="text-xs text-red-500 dark:text-red-400 flex items-center justify-center gap-1 font-medium">
          <AlertCircle size={13} className="shrink-0" />
          <span>
            {t("auth.recoveryInvalidWordsDesc", {
              defaultValue: "第 {{slots}} 个助记词不在 BIP-39 词库中，请核对拼写",
              slots: invalidMnemonicWords.map((i) => `#${i + 1}`).join(", "),
            })}
          </span>
        </p>
      )}

      {isMnemonicChecksumError && (
        <p className="text-xs text-red-500 dark:text-red-400 flex items-center justify-center gap-1 font-medium">
          <AlertCircle size={13} className="shrink-0" />
          <span>
            {t(
              "auth.recoveryMnemonicChecksumError",
              "助记词 SHA-256 校验和验证失败，请核对单词拼写与顺序"
            )}
          </span>
        </p>
      )}

      {mode === "legacy_30digit" && invalidLegacyIndices.length > 0 && (
        <p className="text-xs text-red-500 dark:text-red-400 flex items-center justify-center gap-1 font-medium">
          <AlertCircle size={13} className="shrink-0" />
          <span>
            {t("auth.recoveryChecksumErrorDesc", {
              defaultValue: "第 {{groups}} 组校验码错误，请核对后重试",
              groups: invalidLegacyIndices.map((i) => i + 1).join(", "),
            })}
          </span>
        </p>
      )}

      {validation.valid && (
        <p className="text-xs text-green-600 dark:text-green-400 flex items-center justify-center gap-1 font-medium">
          <CheckCircle2 size={13} className="shrink-0" />
          <span>
            {validation.format === "mnemonic"
              ? t("auth.recoveryMnemonicValid", "12 词助记词校验和通过")
              : t("auth.recoveryLegacyValid", "30 位恢复密钥校验码通过")}
          </span>
        </p>
      )}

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
