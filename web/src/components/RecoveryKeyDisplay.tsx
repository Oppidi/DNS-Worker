import React from "react";
import { splitMnemonicWords } from "../utils/auth";

export interface RecoveryKeyDisplayProps {
  /** The recovery key string (12-word BIP-39 mnemonic or legacy 30-digit string). */
  recoveryKey: string;
  /** Whether to mask characters/words visually. */
  isMasked?: boolean;
  /** Optional container class name. */
  className?: string;
}

/**
 * Renders either a 12-word BIP-39 mnemonic as a numbered word grid or
 * a legacy 30-digit recovery key cleanly with optional masking.
 */
export const RecoveryKeyDisplay: React.FC<RecoveryKeyDisplayProps> = ({
  recoveryKey,
  isMasked = false,
  className = "",
}) => {
  const isMnemonic = /[a-z]/i.test(recoveryKey);

  if (isMnemonic) {
    const words = splitMnemonicWords(recoveryKey);
    return (
      <div
        className={`grid grid-cols-3 sm:grid-cols-4 gap-2 p-3 bg-white dark:bg-gray-900 rounded-lg border border-amber-200 dark:border-amber-800/80 ${className}`}
      >
        {words.map((word, idx) => (
          <div
            key={idx}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-gray-50 dark:bg-gray-800/90 border border-gray-200 dark:border-gray-700 font-mono text-xs sm:text-sm"
          >
            <span className="text-[11px] text-gray-400 dark:text-gray-500 select-none w-5 text-right shrink-0">
              {idx + 1}.
            </span>
            <span className="font-semibold text-gray-900 dark:text-gray-100 select-all truncate">
              {isMasked ? "•••••" : word}
            </span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      className={`p-3 bg-white dark:bg-gray-900 rounded border border-amber-200 dark:border-amber-800/80 font-mono text-center text-lg sm:text-xl font-bold tracking-widest select-all text-gray-900 dark:text-gray-100 break-all ${className}`}
    >
      {isMasked ? "••••••-••••••-••••••-••••••-••••••" : recoveryKey}
    </div>
  );
};
