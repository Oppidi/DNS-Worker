/**
 * @file useE2eeStatus.ts
 * @description Hook managing core E2EE profile status, unlock flag, and enable/disable toggling.
 */

import { useState, useEffect, useCallback, useMemo } from "react";
import { Intent, OverlayToaster } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import type { UserInfo } from "../../../types";
import { e2ee, localDb } from "../../../../../services";
import type { ProfileE2eeStatus } from "../../../../../services";
import { useDeploymentMode } from "../../../../../hooks/useDeploymentMode";
import { isDemoE2eeDeviceUnlocked, setDemoE2eeDeviceLocked } from "../../../../../utils/demoE2ee";

export interface UseE2eeStatusProps {
  user: UserInfo;
  onRefresh?: () => void;
  toasterRef: React.RefObject<OverlayToaster | null>;
  setProcessing: (val: boolean) => void;
}

export function useE2eeStatus({
  user,
  onRefresh,
  toasterRef,
  setProcessing
}: UseE2eeStatusProps) {
  const { t } = useTranslation();
  const { isDemoMode } = useDeploymentMode();

  const [status, setStatus] = useState<ProfileE2eeStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [isUnlocked, setIsUnlocked] = useState<boolean>(false);
  const [isDisableAlertOpen, setIsDisableAlertOpen] = useState<boolean>(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const data = await e2ee.getUserStatus();
      setStatus(data);
      setIsUnlocked(e2ee.isUnlocked() || (isDemoMode && isDemoE2eeDeviceUnlocked()));
    } catch (err) {
      console.error("[useE2eeStatus] Failed to fetch E2EE status:", err);
    } finally {
      setLoading(false);
    }
  }, [isDemoMode]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus, user.passkeys_count]);

  useEffect(() => {
    const handleE2eeUpdated = () => {
      void loadStatus();
    };
    window.addEventListener("dns-worker:e2ee-updated", handleE2eeUpdated);
    return () => window.removeEventListener("dns-worker:e2ee-updated", handleE2eeUpdated);
  }, [loadStatus]);

  const hasPasskey =
    (user.passkeys_count && user.passkeys_count > 0) ||
    (status?.userPasskeyCount || 0) > 0;
  const isLogsE2eeEnabled = Boolean(status?.enabled);

  const keyAlg = useMemo<"ML-KEM-1024" | "P256-MLKEM768" | "ECDH-P256">(() => {
    if (!status?.publicKey) return "ECDH-P256";
    try {
      const parsed = JSON.parse(status.publicKey) as { alg?: string; pqc_pk?: string };
      if (parsed.alg === "ML-KEM-1024") return "ML-KEM-1024";
      if (parsed.alg === "P256-MLKEM768" || Boolean(parsed.pqc_pk)) return "P256-MLKEM768";
      return "ECDH-P256";
    } catch {
      return "ECDH-P256";
    }
  }, [status?.publicKey]);

  const isCnsa2 = keyAlg === "ML-KEM-1024";
  const isPqc = isCnsa2 || keyAlg === "P256-MLKEM768";

  const handleToggleLogs = async (checked: boolean) => {
    if (checked) {
      setProcessing(true);
      try {
        await e2ee.enableUserE2ee();
        await localDb.setCiphertextAtRestMode(true);
        toasterRef.current?.show({
          message: t("account.e2ee.enableSuccess"),
          intent: Intent.SUCCESS,
          icon: "lock"
        });
        await loadStatus();
        onRefresh?.();
      } catch (err: unknown) {
        console.error("[useE2eeStatus] Failed to enable E2EE:", err);
        toasterRef.current?.show({
          message: (err as Error).message || t("account.e2ee.enableError"),
          intent: Intent.DANGER,
          icon: "error"
        });
      } finally {
        setProcessing(false);
      }
    } else {
      setIsDisableAlertOpen(true);
    }
  };

  const handleConfirmDisable = async () => {
    setProcessing(true);
    try {
      await e2ee.disableUserE2ee();
      await localDb.setCiphertextAtRestMode(false);
      toasterRef.current?.show({
        message: t("account.e2ee.disableSuccess"),
        intent: Intent.WARNING,
        icon: "unlock"
      });
      await loadStatus();
      onRefresh?.();
    } catch (err: unknown) {
      console.error("[useE2eeStatus] Failed to disable E2EE:", err);
      toasterRef.current?.show({
        message: (err as Error).message || t("account.e2ee.disableError"),
        intent: Intent.DANGER,
        icon: "error"
      });
    } finally {
      setProcessing(false);
      setIsDisableAlertOpen(false);
    }
  };

  const handleLockDevice = () => {
    e2ee.clearStorage();
    void localDb.clearEphemeralPlaintext();
    if (typeof window !== "undefined" && "caches" in window) {
      void caches.delete("dns-worker-logs-v1").catch(() => {});
      void caches.delete("dns-worker-icons-v2").catch(() => {});
    }
    if (isDemoMode) {
      setDemoE2eeDeviceLocked(true);
    }
    setIsUnlocked(false);
    toasterRef.current?.show({
      message: t("account.e2ee.lockSuccess", "已锁定，私钥已从本地清除"),
      intent: Intent.NONE
    });
  };

  return {
    status,
    loading,
    isUnlocked,
    setIsUnlocked,
    isPqc,
    keyAlg,
    isCnsa2,
    isLogsE2eeEnabled,
    hasPasskey,
    loadStatus,
    isDisableAlertOpen,
    setIsDisableAlertOpen,
    handleToggleLogs,
    handleConfirmDisable,
    handleLockDevice
  };
}
