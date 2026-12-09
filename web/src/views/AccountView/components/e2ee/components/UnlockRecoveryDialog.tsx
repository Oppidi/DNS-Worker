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
import { RecoveryKeyInput } from "../../../../../components/RecoveryKeyInput";

export interface UnlockRecoveryDialogProps {
  isOpen: boolean;
  onClose: () => void;
  recoveryKeyInput: string;
  setRecoveryKeyInput: (val: string) => void;
  recoveryUnlockError: string;
  processing: boolean;
  onSubmit: (e: React.FormEvent) => Promise<void>;
}

export const UnlockRecoveryDialog: React.FC<UnlockRecoveryDialogProps> = ({
  isOpen,
  onClose,
  recoveryKeyInput,
  setRecoveryKeyInput,
  recoveryUnlockError,
  processing,
  onSubmit
}) => {
  const { t } = useTranslation();
  const [isValid, setIsValid] = useState<boolean>(false);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t("account.e2ee.unlockWithRecoveryTitle")}
      icon="key"
      className="dark:bg-gray-900 max-w-lg w-full"
    >
      <form onSubmit={onSubmit} autoComplete="off">
        <div className={Classes.DIALOG_BODY}>
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
            {t("account.e2ee.unlockWithRecoveryDesc")}
          </p>
          {recoveryUnlockError && (
            <Callout intent={Intent.DANGER} className="mb-3 text-xs">
              {recoveryUnlockError}
            </Callout>
          )}
          <FormGroup label={t("account.e2ee.recoveryKeyInputLabel")}>
            <RecoveryKeyInput
              value={recoveryKeyInput}
              onChange={setRecoveryKeyInput}
              onValidityChange={(valid) => setIsValid(valid)}
              disabled={processing}
              autoFocus
            />
          </FormGroup>
        </div>
        <div className={Classes.DIALOG_FOOTER}>
          <div className={Classes.DIALOG_FOOTER_ACTIONS}>
            <Button onClick={onClose} text={t("common.cancel")} />
            <Button
              type="submit"
              intent={Intent.PRIMARY}
              loading={processing}
              disabled={!isValid}
              text={t("account.e2ee.unlockConfirm")}
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
};
