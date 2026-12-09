import React from "react";
import { Dialog, Classes, Callout, Button, Intent } from "@blueprintjs/core";
import { Copy, Check, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { RecoveryKeyDisplay } from "../../../components/RecoveryKeyDisplay";

export interface RotatedKeyNotificationDialogProps {
  rotatedKey: string | null;
  onClose: () => void;
  copiedKey: boolean;
  onCopyKey: (key: string) => void;
}

/**
 * Modal dialog that forces user awareness of a newly auto-rotated recovery key,
 * ensuring they copy the new key before continuing.
 */
export const RotatedKeyNotificationDialog: React.FC<RotatedKeyNotificationDialogProps> = ({
  rotatedKey,
  onClose,
  copiedKey,
  onCopyKey
}) => {
  const { t } = useTranslation();

  return (
    <Dialog
      isOpen={!!rotatedKey}
      onClose={onClose}
      title={t("account.recoveryKey.autoRotatedTitle", "恢复密钥已自动轮换")}
      icon="warning-sign"
      isCloseButtonShown={false}
      canOutsideClickClose={false}
      className="dark:bg-gray-900 max-w-lg w-full"
    >
      <div className={Classes.DIALOG_BODY}>
        <Callout
          intent={Intent.WARNING}
          icon={null}
          className="mb-4 text-xs"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              {t(
                "account.recoveryKey.autoRotatedNotice",
                "根据恢复密钥单次使用规则，您的原恢复密钥已失效，系统已为您生成全新 12 词 BIP-39 紧急恢复助记词。请务必立即复制并妥善离线保存，关闭后将无法再次查看！"
              )}
            </span>
          </div>
        </Callout>

        {rotatedKey && (
          <div className="space-y-3">
            <RecoveryKeyDisplay recoveryKey={rotatedKey} />
            <div className="flex justify-center">
              <Button
                intent={Intent.PRIMARY}
                icon={
                  copiedKey ? (
                    <Check size={14} className="text-green-400" />
                  ) : (
                    <Copy size={14} />
                  )
                }
                text={
                  copiedKey
                    ? t("common.copied", "已复制")
                    : t("common.copyKey", "复制新恢复密钥")
                }
                onClick={() => onCopyKey(rotatedKey)}
              />
            </div>
          </div>
        )}
      </div>
      <div className={Classes.DIALOG_FOOTER}>
        <div className={Classes.DIALOG_FOOTER_ACTIONS}>
          <Button
            intent={Intent.SUCCESS}
            onClick={onClose}
            text={t("account.recoveryKey.savedAndClose", "我已妥善保存并继续")}
          />
        </div>
      </div>
    </Dialog>
  );
};
