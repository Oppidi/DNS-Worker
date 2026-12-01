import React from "react";
import {
  H4,
  Tag,
  Intent,
  Button,
  Dialog,
  Callout
} from "@blueprintjs/core";
import { Smartphone, ShieldOff, KeyRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { UserInfo } from "../../types";
import { TestTotpDialog } from "./TestTotpDialog";

/**
 * Properties for the TOTPEnabledState component.
 */
export interface TOTPEnabledStateProps {
  /** The current user information object. */
  user: UserInfo;
  /** Flag representing if the disable TOTP warning dialog is open. */
  disableDialogOpen: boolean;
  /** Callback to open/close the disable TOTP warning dialog. */
  setDisableDialogOpen: (open: boolean) => void;
  /** Callback triggered when the user confirms intent to disable TOTP and proceed to step-up verification. */
  onConfirmDisable: () => void;
}

/**
 * TOTPEnabledState component renders the TOTP settings when TOTP is active.
 *
 * @param props - Component props.
 * @returns React element representing enabled TOTP state.
 */
export const TOTPEnabledState: React.FC<TOTPEnabledStateProps> = ({
  user,
  disableDialogOpen,
  setDisableDialogOpen,
  onConfirmDisable
}) => {
  const { t } = useTranslation();
  const [testDialogOpen, setTestDialogOpen] = React.useState(false);

  const cannotRemoveLastMfa =
    user.has_password === false && (!user.passkeys_count || user.passkeys_count === 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2 flex-wrap">
          <Smartphone size={20} className="text-blue-500" />
          <H4 style={{ margin: 0 }}>
            {t("account.totp.title", "Authenticator App (TOTP)")}
          </H4>
          <Tag intent={Intent.SUCCESS} minimal round className="whitespace-nowrap">
            {t("account.totp.enabled", "Enabled")}
          </Tag>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            outlined
            icon={<KeyRound size={14} />}
            text={t("account.totp.testBtn", "Test Code")}
            onClick={() => setTestDialogOpen(true)}
            className="whitespace-nowrap"
          />
          <Button
            intent={Intent.DANGER}
            outlined
            icon={<ShieldOff size={14} />}
            text={t("account.totp.disable", "Disable Authenticator App (TOTP)")}
            onClick={() => setDisableDialogOpen(true)}
            disabled={cannotRemoveLastMfa}
            title={
              cannotRemoveLastMfa
                ? t(
                    "account.mfa.cannotRemoveLastWithoutPassword",
                    "无密码账号至少需要保留一种多因素认证方式（通行密钥或 TOTP），请先增加密码后再操作。"
                  )
                : undefined
            }
            className="whitespace-nowrap"
          />
        </div>
      </div>
      <div className="space-y-4">
        <p className="text-sm text-gray-600 dark:text-gray-400">
          {t(
            "account.totp.activeDesc",
            "Authenticator app (TOTP) is active and generating 6-digit verification codes for your account."
          )}
        </p>
      </div>

      <Dialog
        isOpen={disableDialogOpen}
        onClose={() => setDisableDialogOpen(false)}
        title={t("account.totp.disableTitle", "Disable Authenticator App (TOTP)")}
        icon="shield"
      >
        <div className="p-6 space-y-4">
          <Callout intent={Intent.WARNING}>
            {t(
              "account.totp.disableWarning",
              "After disabling TOTP, if no Passkeys are configured, your account will only be protected by password."
            )}
          </Callout>
          <div className="flex justify-end gap-2">
            <Button
              text={t("account.cancel")}
              onClick={() => setDisableDialogOpen(false)}
            />
            <Button
              intent={Intent.DANGER}
              text={t("account.totp.confirmDisable", "Disable TOTP")}
              onClick={onConfirmDisable}
            />
          </div>
        </div>
      </Dialog>

      <TestTotpDialog
        isOpen={testDialogOpen}
        onClose={() => setTestDialogOpen(false)}
      />
    </div>
  );
};
