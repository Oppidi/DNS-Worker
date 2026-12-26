import React, { useRef } from "react";
import {
  H5,
  Tag,
  PopoverNext,
  Button,
  Intent,
  OverlayToaster
} from "@blueprintjs/core";
import { Lock } from "lucide-react";
import { E2eeCardSkeleton } from "../../../components/skeletons";
import { StickyCard } from "../../../components/StickyCard";
import { useTranslation } from "react-i18next";
import type { UserInfo } from "../types";
import { useE2eeCardState } from "./e2ee/hooks/useE2eeCardState";
import { InitKeyCallout } from "./e2ee/components/InitKeyCallout";
import { E2eeStatusSection } from "./e2ee/components/E2eeStatusSection";
import { DisableE2eeAlert } from "./e2ee/components/DisableE2eeAlert";
import { UnlockRecoveryDialog } from "./e2ee/components/UnlockRecoveryDialog";
import { InitRecoveryDialog } from "./e2ee/components/InitRecoveryDialog";
import { RotatedKeyAlert } from "./e2ee/components/RotatedKeyAlert";
import { ResetKeypairAlert } from "./e2ee/components/ResetKeypairAlert";

export interface E2eeCardProps {
  /** The current user profile and security state. */
  user: UserInfo;
  /** Callback triggered to re-fetch the latest user data. */
  onRefresh?: () => void;
}

/**
 * E2eeCard manages Account-Level End-to-End Encryption (E2EE).
 * Provides hardware Passkey envelope encryption for DNS query logs.
 * Directly toggles query logs encryption without scope selection.
 */
export const E2eeCard: React.FC<E2eeCardProps> = ({ user, onRefresh }) => {
  const { t } = useTranslation();
  const toasterRef = useRef<OverlayToaster | null>(null);

  const {
    status,
    loading,
    processing,
    isUnlocked,
    isPqc,
    keyAlg,
    isCnsa2,
    isLogsE2eeEnabled,
    hasPasskey,
    isDisableAlertOpen,
    setIsDisableAlertOpen,
    isRecoveryDialogOpen,
    setIsRecoveryDialogOpen,
    recoveryKeyInput,
    setRecoveryKeyInput,
    recoveryUnlockError,
    initRecoveryDialogOpen,
    setInitRecoveryDialogOpen,
    initRecoveryKeyInput,
    setInitRecoveryKeyInput,
    initRecoveryError,
    setInitRecoveryError,
    rotatedKey,
    setRotatedKey,
    copiedKey,
    handleToggleLogs,
    handleConfirmDisable,
    handleUnlock,
    handleUnlockWithRecoveryKey,
    handleGenerateKeyWithPasskey,
    handleUpgradeToPqc,
    handleInitWithRecoveryKey,
    handleLockDevice,
    handleCopyRotatedKey,
    isResetAlertOpen,
    setIsResetAlertOpen,
    handleResetAndReinit,
    handleEnrollPasskey
  } = useE2eeCardState({ user, onRefresh, toasterRef });

  return (
    <StickyCard
      icon={
        <Lock
          size={20}
          className={isLogsE2eeEnabled ? "text-emerald-500" : "text-gray-400"}
        />
      }
      title={
        <span className="inline-flex items-center gap-2">
          <span>{t("account.e2ee.title", "E2EE")}</span>
          <Tag
            intent={isLogsE2eeEnabled ? Intent.SUCCESS : Intent.NONE}
            minimal
            round
            className="whitespace-nowrap"
          >
            {isLogsE2eeEnabled
              ? t("account.e2ee.enabled")
              : t("account.e2ee.disabled")}
          </Tag>
        </span>
      }
      actions={
        <PopoverNext
          placement="bottom-end"
          usePortal={true}
          content={
            <div className="p-4 max-w-sm">
              <H5>{t("account.e2ee.trustBoundaryTitle")}</H5>
              <p className="text-sm text-gray-700 dark:text-gray-300 m-0">
                {t(
                  "account.e2ee.trustBoundaryDesc",
                  "All DNS query traffic inevitably passes through the hosting server (Cloudflare Workers edge nodes or self-hosted server runtime) during resolution, where queries are processed in memory before being encrypted and saved. This feature strictly protects data at rest in the cloud database (D1 / persistent storage) from data leaks or offline analysis; it does not conceal active network traffic from the hosting server processing the request."
                )}
              </p>
            </div>
          }
        >
          <Button icon="help" variant="minimal" intent={Intent.NONE} />
        </PopoverNext>
      }
      bodyClassName="space-y-6"
    >
      <OverlayToaster ref={toasterRef} />

      <div>
        {/* Global Description */}
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">
          {t("account.e2ee.desc")}
        </p>

        {loading ? (
          <E2eeCardSkeleton />
        ) : !status?.hasKeys ? (
          /* Prompt for existing users without keypairs */
          <InitKeyCallout
            hasPasskey={hasPasskey}
            processing={processing}
            onGenerateKeyWithPasskey={handleGenerateKeyWithPasskey}
            onOpenInitRecoveryDialog={() => {
              setInitRecoveryError("");
              setInitRecoveryKeyInput("");
              setInitRecoveryDialogOpen(true);
            }}
          />
        ) : (
          <E2eeStatusSection
            status={status}
            isLogsE2eeEnabled={isLogsE2eeEnabled}
            isUnlocked={isUnlocked}
            isPqc={isPqc}
            keyAlg={keyAlg}
            isCnsa2={isCnsa2}
            hasPasskey={hasPasskey}
            processing={processing}
            loading={loading}
            onToggleLogs={handleToggleLogs}
            onUpgradeToPqc={handleUpgradeToPqc}
            onLockDevice={handleLockDevice}
            onUnlockPasskey={handleUnlock}
            onOpenRecoveryUnlockDialog={() => {
              setRecoveryKeyInput("");
              setIsRecoveryDialogOpen(true);
            }}
            onEnrollPasskey={handleEnrollPasskey}
            onOpenResetAlert={() => setIsResetAlertOpen(true)}
          />
        )}
      </div>

      {/* Confirmation Alert for Disabling E2EE */}
      <DisableE2eeAlert
        isOpen={isDisableAlertOpen}
        processing={processing}
        onConfirm={handleConfirmDisable}
        onCancel={() => setIsDisableAlertOpen(false)}
      />

      {/* Confirmation Alert for Resetting E2EE Keypair */}
      <ResetKeypairAlert
        isOpen={isResetAlertOpen}
        processing={processing}
        hasPasskey={hasPasskey}
        onConfirm={handleResetAndReinit}
        onCancel={() => setIsResetAlertOpen(false)}
      />

      {/* Recovery Key Unlock Dialog */}
      <UnlockRecoveryDialog
        isOpen={isRecoveryDialogOpen}
        onClose={() => setIsRecoveryDialogOpen(false)}
        recoveryKeyInput={recoveryKeyInput}
        setRecoveryKeyInput={setRecoveryKeyInput}
        recoveryUnlockError={recoveryUnlockError}
        processing={processing}
        onSubmit={handleUnlockWithRecoveryKey}
      />

      {/* Init Keypair with Recovery Key Dialog */}
      <InitRecoveryDialog
        isOpen={initRecoveryDialogOpen}
        onClose={() => setInitRecoveryDialogOpen(false)}
        initRecoveryKeyInput={initRecoveryKeyInput}
        setInitRecoveryKeyInput={setInitRecoveryKeyInput}
        initRecoveryError={initRecoveryError}
        processing={processing}
        onSubmit={handleInitWithRecoveryKey}
      />

      {/* Rotated Recovery Key Notification Modal */}
      <RotatedKeyAlert
        rotatedKey={rotatedKey}
        onClose={() => setRotatedKey(null)}
        copiedKey={copiedKey}
        onCopyKey={handleCopyRotatedKey}
      />
    </StickyCard>
  );
};
