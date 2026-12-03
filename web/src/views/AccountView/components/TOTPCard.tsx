import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { setupTotp, confirmTotp, disableTotp, ApiError } from "../../../services";
import type { UserInfo, VerifyIdentityPayload } from "../../../services";
import { TOTPRecoveryKeys } from "./totp/TOTPRecoveryKeys";
import { TOTPEnabledState } from "./totp/TOTPEnabledState";
import { TOTPSetupForm } from "./totp/TOTPSetupForm";
import { VerifyIdentityDialog } from "./VerifyIdentityDialog";
import { formatApiErrorMessage } from "../../../utils/auth";

export interface TOTPCardProps {
  user: UserInfo;
  onRefresh: () => void;
  clientIp?: string;
}

type TotpVerifyAction = "confirm" | "disable" | null;

/**
 * TOTPCard serves as the coordinator for TOTP Authenticator App settings.
 * It manages the setup, disable, recovery, and step-up re-authentication flows, while delegating
 * rendering to specialized state components (TOTPRecoveryKeys, TOTPEnabledState, TOTPSetupForm).
 *
 * @param props - Component props containing user details and refresh callback.
 * @returns React elements representing the current state of TOTP.
 */
export const TOTPCard: React.FC<TOTPCardProps> = ({ user, onRefresh }) => {
  const { t } = useTranslation();

  // Setup flow state
  const [setupData, setSetupData] = useState<{
    secret: string;
    uri: string;
  } | null>(null);
  const [setupToken, setSetupToken] = useState("");
  const [recoveryKeys, setRecoveryKeys] = useState<string[] | null>(null);
  const [setupLoading, setSetupLoading] = useState(false);
  const [setupError, setSetupError] = useState("");
  const [copied, setCopied] = useState(false);

  // Disable confirmation dialog state
  const [disableDialogOpen, setDisableDialogOpen] = useState(false);
  const [verifyAction, setVerifyAction] = useState<TotpVerifyAction>(null);

  const handleStartSetup = async (): Promise<void> => {
    setSetupLoading(true);
    setSetupError("");
    try {
      const data = await setupTotp();
      setSetupData(data);
    } catch (err: unknown) {
      setSetupError(formatApiErrorMessage(err, t));
    } finally {
      setSetupLoading(false);
    }
  };

  /**
   * Submits the 6-digit TOTP confirmation token alongside optional step-up verification credentials.
   */
  const executeConfirmSetup = async (
    rawToken: string,
    reauthPayload?: VerifyIdentityPayload
  ): Promise<void> => {
    if (!setupData) return;
    const {
      totpToken: reauthTotpToken,
      totpTokenHash: reauthTotpTokenHash,
      totpSalt: reauthTotpSalt,
      ...restReauth
    } = reauthPayload || {};

    const data = await confirmTotp({
      secret: setupData.secret,
      totpToken: rawToken,
      ...restReauth,
      ...(reauthTotpToken ? { reauthTotpToken } : {}),
      ...(reauthTotpTokenHash ? { reauthTotpTokenHash, reauthTotpSalt } : {}),
    });
    setRecoveryKeys(data.recovery_keys);
    setSetupData(null);
    setSetupToken("");
    onRefresh();
  };

  const handleConfirmSetup = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!setupData) return;

    const rawToken = setupToken.replace(/\s/g, "");
    if (!/^\d{6}$/.test(rawToken)) {
      setSetupError(t("account.totp.invalidCode", "Please enter a 6-digit code"));
      return;
    }

    // Backend enforces step-up re-authentication whenever password, passkey, or prior TOTP exists.
    const requiresReauth = Boolean(
      user.totp_enabled ||
        (user.passkeys_count && user.passkeys_count > 0) ||
        user.has_password !== false
    );
    if (requiresReauth) {
      setSetupError("");
      setVerifyAction("confirm");
      return;
    }

    setSetupLoading(true);
    setSetupError("");
    try {
      await executeConfirmSetup(rawToken);
    } catch (err: unknown) {
      setSetupError(formatApiErrorMessage(err, t));
    } finally {
      setSetupLoading(false);
    }
  };

  const handleCopyRecoveryKeys = (): void => {
    if (!recoveryKeys) return;
    navigator.clipboard.writeText(recoveryKeys.join("\n")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleConfirmDisableIntent = (): void => {
    setDisableDialogOpen(false);
    setVerifyAction("disable");
  };

  const handleVerifySubmit = async (reauthPayload: VerifyIdentityPayload): Promise<void> => {
    if (verifyAction === "confirm") {
      const rawToken = setupToken.replace(/\s/g, "");
      try {
        await executeConfirmSetup(rawToken, reauthPayload);
        setVerifyAction(null);
      } catch (err: unknown) {
        // HTTP 400 indicates step-up reauth succeeded while the 6-digit TOTP token failed/expired.
        // Return the user to the TOTP code form with the error instead of looping on re-authentication.
        if (err instanceof ApiError && err.status === 400) {
          setSetupError(formatApiErrorMessage(err, t));
          setVerifyAction(null);
          return;
        }
        throw err;
      }
      return;
    }

    if (verifyAction === "disable") {
      await disableTotp(reauthPayload);
      setVerifyAction(null);
      onRefresh();
    }
  };

  // Show recovery keys immediately after TOTP activation
  if (recoveryKeys) {
    return (
      <TOTPRecoveryKeys
        recoveryKeys={recoveryKeys}
        copied={copied}
        onCopy={handleCopyRecoveryKeys}
        onDone={() => setRecoveryKeys(null)}
      />
    );
  }

  return (
    <>
      {user.totp_enabled ? (
        <TOTPEnabledState
          user={user}
          disableDialogOpen={disableDialogOpen}
          setDisableDialogOpen={setDisableDialogOpen}
          onConfirmDisable={handleConfirmDisableIntent}
        />
      ) : (
        <TOTPSetupForm
          setupData={setupData}
          setupToken={setupToken}
          setSetupToken={setSetupToken}
          setupError={setupError}
          setupLoading={setupLoading}
          onStartSetup={handleStartSetup}
          onConfirmSetup={handleConfirmSetup}
          onCancel={() => {
            setSetupData(null);
            setSetupToken("");
            setSetupError("");
          }}
        />
      )}

      <VerifyIdentityDialog
        isOpen={verifyAction !== null}
        onClose={() => setVerifyAction(null)}
        user={user}
        allowedMethods={
          verifyAction === "disable"
            ? ["passkey", "totp", "recovery_key"]
            : ["passkey", "password", "recovery_key"]
        }
        title={
          verifyAction === "disable"
            ? t("account.totp.disableTitle", "Disable Authenticator App (TOTP)")
            : t("account.totp.verifyToEnableTitle", "Verify Identity to Enable TOTP")
        }
        onVerify={handleVerifySubmit}
      />
    </>
  );
};
