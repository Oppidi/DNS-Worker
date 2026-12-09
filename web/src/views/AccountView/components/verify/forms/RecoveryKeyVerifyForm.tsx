import React, { useState } from "react";
import { Button, FormGroup, Intent } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { RecoveryKeyInput } from "../../../../../components/RecoveryKeyInput";

export interface RecoveryKeyVerifyFormProps {
  recoveryKey: string;
  setRecoveryKey: React.Dispatch<React.SetStateAction<string>>;
  loading: boolean;
  onSubmit: (e?: React.FormEvent) => Promise<void>;
}

/**
 * Form for verifying identity using the 12-word BIP-39 mnemonic or legacy 30-digit recovery key.
 */
export const RecoveryKeyVerifyForm: React.FC<RecoveryKeyVerifyFormProps> = ({
  recoveryKey,
  setRecoveryKey,
  loading,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const [isValid, setIsValid] = useState<boolean>(false);

  return (
    <form onSubmit={onSubmit} autoComplete="off" className="py-2 space-y-4">
      <FormGroup label={t("account.recoveryKey.verifyPromptLabel", "原恢复密钥 (Original Recovery Key)")}>
        <RecoveryKeyInput
          value={recoveryKey}
          onChange={setRecoveryKey}
          onValidityChange={(valid) => setIsValid(valid)}
          disabled={loading}
          autoFocus
        />
      </FormGroup>
      <Button
        fill
        intent={Intent.PRIMARY}
        type="submit"
        loading={loading}
        disabled={!isValid}
        text={t("common.confirm", "Confirm")}
      />
    </form>
  );
};
