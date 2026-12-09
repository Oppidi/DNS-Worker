import React, { useState, useEffect } from "react";
import {
  Dialog,
  Intent,
  Callout,
  Classes
} from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { hashPasswordClient, formatApiErrorMessage, validateRecoveryKeyInput } from "../../../utils/auth";
import { getPasskeyAuthOptions, type VerifyIdentityPayload } from "../../../services/account";
import { startPasskeyAuthentication } from "../../../utils/webauthn";
import type { UserInfo } from "../types";
import { MethodSelector, type AuthMethod } from "./verify/MethodSelector";
import { PasskeyVerifyForm } from "./verify/forms/PasskeyVerifyForm";
import { TotpVerifyForm } from "./verify/forms/TotpVerifyForm";
import { PasswordVerifyForm } from "./verify/forms/PasswordVerifyForm";
import { RecoveryKeyVerifyForm } from "./verify/forms/RecoveryKeyVerifyForm";

export type { AuthMethod };

export interface VerifyIdentityDialogProps {
  isOpen: boolean;
  onClose: () => void;
  user: UserInfo | null;
  title?: string;
  onVerify: (payload: VerifyIdentityPayload) => Promise<void>;
  allowedMethods?: AuthMethod[];
}

/**
 * Computes default verification method prioritized by Passkey -> TOTP -> Password -> Recovery Key.
 * Keeps single-use recovery keys as emergency fallback and avoids password-only selection when MFA is active.
 */
const getInitialMethod = (user: UserInfo | null, allowedMethods?: AuthMethod[]): AuthMethod => {
  const allowed = allowedMethods || ["passkey", "totp", "password"];
  const hasAnyMfa = !!(user?.totp_enabled || (user?.passkeys_count && user.passkeys_count > 0));
  const hasRecovery = !!(user?.has_recovery_keys || user?.recovery_keys_encrypted);

  if (allowed.includes("passkey") && user?.passkeys_count && user.passkeys_count > 0) return "passkey";
  if (allowed.includes("totp") && user?.totp_enabled) return "totp";
  if (allowed.includes("password") && user?.has_password !== false && !hasAnyMfa) return "password";
  if (allowed.includes("recovery_key") && hasRecovery) return "recovery_key";
  return (
    allowed.find(
      (m) =>
        (m !== "password" || (user?.has_password !== false && !hasAnyMfa)) &&
        (m !== "recovery_key" || hasRecovery)
    ) ||
    allowed[0] ||
    "passkey"
  );
};

export const VerifyIdentityDialog: React.FC<VerifyIdentityDialogProps> = ({
  isOpen,
  onClose,
  user,
  title,
  onVerify,
  allowedMethods
}) => {
  const { t } = useTranslation();

  const allowed = allowedMethods || ["passkey", "totp", "password"];
  const hasAnyMfa = !!(user?.totp_enabled || (user?.passkeys_count && user.passkeys_count > 0));
  const hasPasskey = !!(user?.passkeys_count && user.passkeys_count > 0) && allowed.includes("passkey");
  const hasTotp = !!user?.totp_enabled && allowed.includes("totp");
  const hasPassword = allowed.includes("password") && user?.has_password !== false && !hasAnyMfa;
  const hasRecoveryKey =
    allowed.includes("recovery_key") && !!(user?.has_recovery_keys || user?.recovery_keys_encrypted);

  const defaultMethod = getInitialMethod(user, allowedMethods);

  const [method, setMethod] = useState<AuthMethod>(defaultMethod);
  const [password, setPassword] = useState<string>("");
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [totpCode, setTotpCode] = useState<string>("");
  const [recoveryKey, setRecoveryKey] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  // Synchronously reset and synchronize state during render when dialog opens
  const [prevIsOpen, setPrevIsOpen] = useState<boolean>(isOpen);
  if (!prevIsOpen && isOpen) {
    setPrevIsOpen(true);
    setMethod(defaultMethod);
    setPassword("");
    setShowPassword(false);
    setTotpCode("");
    setRecoveryKey("");
    setError("");
  } else if (prevIsOpen && !isOpen) {
    setPrevIsOpen(false);
  }

  // Ensure selected method remains valid if user capabilities change dynamically
  useEffect(() => {
    const firstValid: AuthMethod = hasPasskey
      ? "passkey"
      : hasTotp
      ? "totp"
      : hasPassword
      ? "password"
      : hasRecoveryKey
      ? "recovery_key"
      : "passkey";
    if (
      (method === "passkey" && !hasPasskey) ||
      (method === "totp" && !hasTotp) ||
      (method === "recovery_key" && !hasRecoveryKey) ||
      (method === "password" && !hasPassword)
    ) {
      if (method !== firstValid) {
        setMethod(firstValid);
      }
    }
  }, [hasPasskey, hasTotp, hasRecoveryKey, hasPassword, method]);

  const handleVerifyPassword = async (e?: React.FormEvent): Promise<void> => {
    if (e) e.preventDefault();
    if (!password) {
      setError(t("auth.passwordRequired", "Password is required"));
      return;
    }
    setLoading(true);
    setError("");
    try {
      let pwd = password;
      if (user?.password_version === 2 && user?.username) {
        pwd = await hashPasswordClient(password, user.username);
      }
      await onVerify({ password: pwd });
      onClose();
    } catch (err: unknown) {
      setError(formatApiErrorMessage(err, t));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyPasskey = async (): Promise<void> => {
    setLoading(true);
    setError("");
    try {
      const options = await getPasskeyAuthOptions();
      const passkeyAssertion = await startPasskeyAuthentication(options);
      await onVerify({ passkeyAssertion });
      onClose();
    } catch (err: unknown) {
      setError(formatApiErrorMessage(err, t));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyTotp = async (codeValue?: string): Promise<void> => {
    const code = codeValue || totpCode;
    if (code.length !== 6) {
      setError(t("account.totp.invalidCode", "Please enter a 6-digit code"));
      return;
    }
    setLoading(true);
    setError("");
    try {
      await onVerify({ totpToken: code });
      onClose();
    } catch (err: unknown) {
      setError(formatApiErrorMessage(err, t));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyRecoveryKey = async (e?: React.FormEvent): Promise<void> => {
    if (e) e.preventDefault();
    const validation = await validateRecoveryKeyInput(recoveryKey);
    if (!validation.valid) {
      setError(
        validation.reason === "checksum_mismatch"
          ? t("auth.recoveryChecksumFailedSubmit", "恢复密钥校验码错误，请核对后重试")
          : validation.reason === "unknown_word"
          ? t("auth.recoveryUnknownWordSubmit", "存在不在 BIP-39 词库中的助记词，请核对拼写")
          : t("account.recoveryKey.keyRequired", "Recovery key is required")
      );
      return;
    }
    setLoading(true);
    setError("");
    try {
      await onVerify({ recoveryKey: validation.normalized });
      onClose();
    } catch (err: unknown) {
      setError(formatApiErrorMessage(err, t));
    } finally {
      setLoading(false);
    }
  };

  const methodCount = (hasPasskey ? 1 : 0) + (hasRecoveryKey ? 1 : 0) + (hasTotp ? 1 : 0) + (hasPassword ? 1 : 0);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={title || t("account.verifyIdentity", "Security Verification")}
      icon="shield"
      className="max-w-lg w-full"
    >
      <div className={Classes.DIALOG_BODY}>
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
          {t(
            "account.verifyIdentityDesc",
            "To protect your account security, please verify your identity before proceeding."
          )}
        </p>

        {methodCount > 1 && (
          <MethodSelector
            method={method}
            onSelectMethod={(m) => {
              setMethod(m);
              setError("");
            }}
            hasPasskey={hasPasskey}
            hasRecoveryKey={hasRecoveryKey}
            hasTotp={hasTotp}
            hasPassword={hasPassword}
          />
        )}

        {error && (
          <Callout intent={Intent.DANGER} className="mb-4">
            {error}
          </Callout>
        )}

        {method === "recovery_key" && (
          <RecoveryKeyVerifyForm
            recoveryKey={recoveryKey}
            setRecoveryKey={setRecoveryKey}
            loading={loading}
            onSubmit={handleVerifyRecoveryKey}
          />
        )}

        {method === "passkey" && (
          <PasskeyVerifyForm
            loading={loading}
            onVerify={handleVerifyPasskey}
          />
        )}

        {method === "totp" && (
          <TotpVerifyForm
            totpCode={totpCode}
            setTotpCode={setTotpCode}
            loading={loading}
            onVerify={handleVerifyTotp}
          />
        )}

        {method === "password" && (
          <PasswordVerifyForm
            password={password}
            setPassword={setPassword}
            showPassword={showPassword}
            setShowPassword={setShowPassword}
            loading={loading}
            onSubmit={handleVerifyPassword}
          />
        )}
      </div>
    </Dialog>
  );
};
