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

export interface InitRecoveryDialogProps {
  isOpen: boolean;
  onClose: () => void;
  initRecoveryKeyInput: string;
  setInitRecoveryKeyInput: (val: string) => void;
  initRecoveryError: string;
  processing: boolean;
  onSubmit: (e: React.FormEvent) => Promise<void>;
}

export const InitRecoveryDialog: React.FC<InitRecoveryDialogProps> = ({
  isOpen,
  onClose,
  initRecoveryKeyInput,
  setInitRecoveryKeyInput,
  initRecoveryError,
  processing,
  onSubmit
}) => {
  const { t } = useTranslation();
  const [isValid, setIsValid] = useState<boolean>(false);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t("account.e2ee.initWithRecoveryTitle")}
      icon="key"
      className="dark:bg-gray-900 max-w-lg w-full"
    >
      <form onSubmit={onSubmit} autoComplete="off">
        <div className={Classes.DIALOG_BODY}>
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
            {t("account.e2ee.initWithRecoveryDesc")}
          </p>
          {initRecoveryError && (
            <Callout intent={Intent.DANGER} className="mb-3 text-xs">
              {initRecoveryError}
            </Callout>
          )}
          <FormGroup label={t("account.e2ee.recoveryKeyInputLabel")}>
            <RecoveryKeyInput
              value={initRecoveryKeyInput}
              onChange={setInitRecoveryKeyInput}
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
              text={t("account.e2ee.generateKeypairBtn")}
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
};
