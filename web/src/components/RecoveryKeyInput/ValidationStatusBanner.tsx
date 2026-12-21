import React from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, AlertCircle } from "lucide-react";
import type { RecoveryKeyFormat, RecoveryKeyValidationResult } from "../../utils/auth";

export interface ValidationStatusBannerProps {
  mode: RecoveryKeyFormat;
  validation: RecoveryKeyValidationResult;
  invalidMnemonicWords: number[];
  isMnemonicChecksumError: boolean;
  invalidLegacyIndices: number[];
}

export const ValidationStatusBanner: React.FC<ValidationStatusBannerProps> = ({
  mode,
  validation,
  invalidMnemonicWords,
  isMnemonicChecksumError,
  invalidLegacyIndices,
}) => {
  const { t } = useTranslation();

  return (
    <>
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
    </>
  );
};
