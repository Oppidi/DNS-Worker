import React from "react";
import { Divider, Switch, Tag, Button, Intent, Callout } from "@blueprintjs/core";
import { KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ProfileE2eeStatus } from "../../../../../services";

export interface E2eeStatusSectionProps {
  status: ProfileE2eeStatus | null;
  isLogsE2eeEnabled: boolean;
  isUnlocked: boolean;
  isPqc: boolean;
  keyAlg: "ML-KEM-1024" | "P256-MLKEM768" | "ECDH-P256";
  isCnsa2: boolean;
  hasPasskey: boolean;
  processing: boolean;
  loading: boolean;
  onToggleLogs: (checked: boolean) => Promise<void>;
  onUpgradeToPqc: () => Promise<void>;
  onLockDevice: () => void;
  onUnlockPasskey: () => Promise<void>;
  onOpenRecoveryUnlockDialog: () => void;
  onEnrollPasskey?: () => Promise<void>;
  onOpenResetAlert?: () => void;
}

export const E2eeStatusSection: React.FC<E2eeStatusSectionProps> = ({
  status,
  isLogsE2eeEnabled,
  isUnlocked,
  isPqc,
  keyAlg,
  isCnsa2,
  hasPasskey,
  processing,
  loading,
  onToggleLogs,
  onUpgradeToPqc,
  onLockDevice,
  onUnlockPasskey,
  onOpenRecoveryUnlockDialog,
  onEnrollPasskey,
  onOpenResetAlert
}) => {
  const { t } = useTranslation();

  return (
    <div className="space-y-4">
      <Divider className="my-2" />

      {/* Direct Master Switch Card */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-lg border border-gray-200 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-900/50">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm text-gray-900 dark:text-gray-100">
              {t("account.e2ee.enableSwitch")}
            </span>
            <Tag
              intent={isLogsE2eeEnabled ? Intent.SUCCESS : Intent.NONE}
              minimal
              round
            >
              {isLogsE2eeEnabled
                ? t("account.e2ee.enabled")
                : t("account.e2ee.disabled")}
            </Tag>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400 m-0">
            {t("account.e2ee.enableSwitchDesc")}
          </p>
        </div>
        <div className="shrink-0 flex items-center">
          <Switch
            checked={isLogsE2eeEnabled}
            disabled={processing || loading}
            onChange={(e) => onToggleLogs(e.currentTarget.checked)}
            large
            className="mb-0"
          />
        </div>
      </div>

      {/* Hardware Key & Device Status (shown when keypair exists) */}
      <div className="pt-2 border-t border-gray-100 dark:border-gray-800/80 space-y-3 text-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
          <span className="opacity-70 flex items-center gap-1.5 shrink-0">
            <KeyRound size={13} />
            {t("account.e2ee.keyType")}:
          </span>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-mono break-all sm:break-normal">
              {keyAlg === "ML-KEM-1024"
                ? "ML-KEM-1024 + AES-256-GCM"
                : keyAlg === "P256-MLKEM768"
                  ? "P256-MLKEM768 + AES-256-GCM"
                  : "ECDH P-256 + AES-256-GCM"}
            </span>
            {isCnsa2 ? (
              <Tag minimal intent={Intent.PRIMARY} className="text-[10px] whitespace-nowrap">
                {t("account.e2ee.cnsa2Tag", "CNSA 2.0 / FIPS 203")}
              </Tag>
            ) : (
              <>
                {isPqc && (
                  <Tag minimal intent={Intent.WARNING} className="text-[10px] whitespace-nowrap">
                    {t("account.e2ee.pqcTag", "PQC / NIST FIPS 203")}
                  </Tag>
                )}
                <Button
                  small
                  intent={Intent.PRIMARY}
                  minimal
                  icon={<RefreshCw size={12} />}
                  text={
                    isPqc
                      ? t("account.e2ee.upgradeCnsa2Btn", "升级到 CNSA 2.0 (ML-KEM-1024)")
                      : t("account.e2ee.upgradePqcBtn", "升级到后量子 (ML-KEM-1024)")
                  }
                  loading={processing}
                  onClick={onUpgradeToPqc}
                  className="whitespace-nowrap"
                />
              </>
            )}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
          <span className="opacity-70 flex items-center gap-1.5 shrink-0">
            <ShieldCheck size={13} />
            {t("account.e2ee.deviceState")}:
          </span>
          {isUnlocked ? (
            <div className="flex items-center gap-2 flex-wrap sm:justify-end">
              <Tag minimal intent={Intent.SUCCESS} className="text-[10px] whitespace-nowrap">
                {t("account.e2ee.unlocked")}
              </Tag>
              {hasPasskey &&
                (status?.wrappedPasskeys?.length || 0) < (status?.userPasskeyCount || 1) &&
                onEnrollPasskey && (
                <Button
                  small
                  intent={Intent.PRIMARY}
                  icon={<KeyRound size={12} />}
                  text={
                    (status?.wrappedPasskeys?.length || 0) === 0
                      ? t("account.e2ee.enrollPasskeyBtn")
                      : t("account.e2ee.enrollMorePasskeyBtn")
                  }
                  loading={processing}
                  onClick={onEnrollPasskey}
                  className="whitespace-nowrap"
                />
              )}
              <Button
                small
                minimal
                intent={Intent.NONE}
                icon="lock"
                text={t("account.e2ee.lockDevice", "锁定此设备")}
                onClick={onLockDevice}
                className="whitespace-nowrap"
              />
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap sm:justify-end">
              {hasPasskey && (status?.wrappedPasskeys?.length || 0) > 0 && (
                <Button
                  small
                  minimal
                  intent={Intent.PRIMARY}
                  icon={<RefreshCw size={12} />}
                  text={t("account.e2ee.unlockButton")}
                  loading={processing}
                  onClick={onUnlockPasskey}
                  className="whitespace-nowrap"
                />
              )}
              <Button
                small
                minimal
                intent={Intent.NONE}
                icon={<KeyRound size={12} />}
                text={t("account.e2ee.unlockRecoveryButton")}
                onClick={onOpenRecoveryUnlockDialog}
                className="whitespace-nowrap"
              />
              {onOpenResetAlert && (
                <Button
                  small
                  minimal
                  intent={Intent.DANGER}
                  icon="reset"
                  text={t("account.e2ee.resetKeypairBtn", "重置密钥对")}
                  onClick={onOpenResetAlert}
                  className="whitespace-nowrap"
                />
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between">
          <span className="opacity-70">
            {t("account.e2ee.protectedPasskeys")}:
          </span>
          <span className="font-mono">
            {status?.wrappedPasskeys?.length || 0}{" "}
            {t("account.e2ee.devicesUnit")}
          </span>
        </div>

        {isUnlocked &&
          hasPasskey &&
          (status?.userPasskeyCount || 0) > (status?.wrappedPasskeys?.length || 0) &&
          onEnrollPasskey && (
          <Callout intent={Intent.PRIMARY} icon={<KeyRound size={15} />} className="mt-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-xs">
                {t("account.e2ee.unenrolledPasskeysHint", {
                  count: (status?.userPasskeyCount || 0) - (status?.wrappedPasskeys?.length || 0),
                  defaultValue: `You have ${(status?.userPasskeyCount || 0) - (status?.wrappedPasskeys?.length || 0)} Passkey(s) not yet bound to E2EE log decryption.`
                })}
              </span>
              <Button
                small
                intent={Intent.PRIMARY}
                icon={<KeyRound size={12} />}
                text={
                  (status?.wrappedPasskeys?.length || 0) === 0
                    ? t("account.e2ee.enrollPasskeyBtn")
                    : t("account.e2ee.enrollMorePasskeyBtn")
                }
                loading={processing}
                onClick={onEnrollPasskey}
                className="whitespace-nowrap shrink-0"
              />
            </div>
          </Callout>
        )}
      </div>
    </div>
  );
};
