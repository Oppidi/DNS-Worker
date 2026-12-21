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
