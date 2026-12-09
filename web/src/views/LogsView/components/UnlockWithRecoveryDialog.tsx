import React, { useState } from "react";
import {
  Dialog,
  Classes,
  Callout,
  FormGroup,
  Button,
  Intent
} from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { RecoveryKeyInput } from "../../../components/RecoveryKeyInput";

export interface UnlockWithRecoveryDialogProps {
  isOpen: boolean;
  onClose: () => void;
  recoveryKeyInput: string;
  setRecoveryKeyInput: React.Dispatch<React.SetStateAction<string>>;
  recoveryError: string;
  unlocking: boolean;
  onSubmit: (e: React.FormEvent) => Promise<void>;
}

/**
 * Dialog enabling users to unlock encrypted logs using their 12-word BIP-39 mnemonic or legacy 30-digit recovery key.
 */
export const UnlockWithRecoveryDialog: React.FC<UnlockWithRecoveryDialogProps> = ({
  isOpen,
  onClose,
  recoveryKeyInput,
  setRecoveryKeyInput,
  recoveryError,
  unlocking,
  onSubmit
}) => {
  const { t } = useTranslation();
  const [isValid, setIsValid] = useState<boolean>(false);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t("account.e2ee.unlockWithRecoveryTitle", "使用恢复密钥解锁")}
      icon="key"
      className="dark:bg-gray-900 max-w-lg w-full"
    >
      <form onSubmit={onSubmit} autoComplete="off">
        <div className={Classes.DIALOG_BODY}>
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
            {t(
              "account.e2ee.unlockWithRecoveryDesc",
              "请输入 12 词 BIP-39 紧急恢复助记词（或旧版 30 位数字恢复密钥）。注意：根据单次使用规则，恢复密钥验证成功后将立即自动轮换。"
            )}
          </p>
          {recoveryError && (
            <Callout intent={Intent.DANGER} className="mb-3 text-xs">
              {recoveryError}
            </Callout>
          )}
          <FormGroup label={t("account.e2ee.recoveryKeyInputLabel", "恢复密钥")}>
            <RecoveryKeyInput
              value={recoveryKeyInput}
              onChange={setRecoveryKeyInput}
              onValidityChange={(valid) => setIsValid(valid)}
              disabled={unlocking}
              autoFocus
            />
          </FormGroup>
        </div>
        <div className={Classes.DIALOG_FOOTER}>
          <div className={Classes.DIALOG_FOOTER_ACTIONS}>
            <Button onClick={onClose} text={t("common.cancel", "取消")} />
            <Button
              type="submit"
              intent={Intent.PRIMARY}
              loading={unlocking}
              disabled={!isValid}
              text={t("account.e2ee.unlockConfirm", "解锁日志")}
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
};
