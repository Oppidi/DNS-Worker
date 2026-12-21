import React from "react";
import {
  isWordInBip39List,
  MNEMONIC_WORD_COUNT,
  type RecoveryKeyFormat,
} from "../../utils/auth";
import { serializeWordSlots } from "./helpers";

export interface MnemonicWordGridProps {
  wordSlots: string[];
  touchedWords: boolean[];
  setTouchedWords: React.Dispatch<React.SetStateAction<boolean[]>>;
  allSlotsFilled: boolean;
  isMnemonicChecksumError: boolean;
  isValid: boolean;
  disabled: boolean;
  wordRefs: React.MutableRefObject<(HTMLInputElement | null)[]>;
  onChange: (value: string) => void;
  setMode: React.Dispatch<React.SetStateAction<RecoveryKeyFormat>>;
}

export const MnemonicWordGrid: React.FC<MnemonicWordGridProps> = ({
  wordSlots,
  touchedWords,
  setTouchedWords,
  allSlotsFilled,
  isMnemonicChecksumError,
  isValid,
  disabled,
  wordRefs,
  onChange,
  setMode,
}) => {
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

  return (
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
        } else if (isValid && inList) {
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
  );
};
