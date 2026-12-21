import React from "react";
import {
  validateLegacyRecoveryGroup,
  MNEMONIC_WORD_COUNT,
  LEGACY_RECOVERY_GROUP_COUNT,
  LEGACY_RECOVERY_GROUP_LENGTH,
  type RecoveryKeyFormat,
} from "../../utils/auth";

export interface LegacyDigitGroupsProps {
  legacyGroups: string[];
  disabled: boolean;
  legacyRefs: React.MutableRefObject<(HTMLInputElement | null)[]>;
  onChange: (value: string) => void;
  setMode: React.Dispatch<React.SetStateAction<RecoveryKeyFormat>>;
}

export const LegacyDigitGroups: React.FC<LegacyDigitGroupsProps> = ({
  legacyGroups,
  disabled,
  legacyRefs,
  onChange,
  setMode,
}) => {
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

  return (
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
  );
};
