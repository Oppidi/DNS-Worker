import React from "react";
import { FormGroup, InputGroup, Button, Intent } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";

/**
 * Properties for the LoginUsernameStep component.
 */
export interface LoginUsernameStepProps {
  /** The current username value. */
  username: string;
  /** Callback to update the username value. */
  setUsername: (val: string) => void;
  /** Flag showing if Turnstile verification is enabled. */
  isTurnstileEnabled: boolean | undefined;
  /** Ref pointing to the Turnstile container div. */
  turnstileRef: React.RefObject<HTMLDivElement | null>;
  /** Indicates if prelogin check is loading. */
  loading: boolean;
  /** The current state of Turnstile verification. */
  turnstileStatus: "idle" | "verifying" | "success" | "error";
  /** Callback to handle form submission. */
  onSubmit: (e: React.FormEvent) => void;
  /** Optional callback to open Passkey username lookup modal. */
  onOpenFindUsername?: () => void;
}

/**
 * LoginUsernameStep is the first step of the login flow.
 * It takes the username and runs Turnstile verification.
 *
 * @param props - Component props.
 * @returns React element representing login username form step.
 */
export const LoginUsernameStep: React.FC<LoginUsernameStepProps> = ({
  username,
  setUsername,
  isTurnstileEnabled,
  turnstileRef,
  loading,
  turnstileStatus,
  onSubmit,
  onOpenFindUsername
}) => {
  const { t } = useTranslation();

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <FormGroup label={t("auth.loginIdentifier", "Username or User ID")} labelFor="username">
        <InputGroup
          id="username"
          leftIcon="user"
          placeholder={t("auth.loginIdentifierPlaceholder", "Your username or user ID")}
          size="large"
          className="rounded-xl w-full"
          value={username}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
            setUsername(e.target.value)
          }
          autoFocus
          required
        />
      </FormGroup>

      {isTurnstileEnabled && (
        <div className="py-2 w-full flex justify-center items-center min-h-[65px] relative z-10">
          <div ref={turnstileRef} className="w-full flex justify-center" />
        </div>
      )}

      <Button
        fill
        size="large"
        intent={Intent.PRIMARY}
        type="submit"
        loading={loading || turnstileStatus === "verifying"}
        disabled={
          !!isTurnstileEnabled && turnstileStatus !== "success"
        }
        className="mt-6 font-bold py-6 rounded-xl shadow-lg shadow-blue-500/20"
      >
        {turnstileStatus === "verifying"
          ? t("auth.verifying")
          : t("auth.next", "Next")}
      </Button>

      {onOpenFindUsername && (
        <div className="pt-1 flex justify-center">
          <button
            type="button"
            onClick={onOpenFindUsername}
            disabled={loading}
            className="text-xs text-gray-500 hover:text-blue-600 dark:hover:text-blue-400 hover:underline bg-transparent border-none cursor-pointer p-0 font-normal"
          >
            {t("auth.forgotUsername", "Forgot username? Find via Passkey")}
          </button>
        </div>
      )}
    </form>
  );
};
