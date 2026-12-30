import React, { useState, useEffect, useCallback, useMemo } from "react";
import { Divider, Intent, type OverlayToaster } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";

import type { UserInfo } from "./types";
import {
  getMe,
  updateMe,
} from "../../services";
import { executeWithTimeout } from "../../utils/async";
import { MfaCard } from "./components/MfaCard";
import { ActivityLogCard } from "./components/ActivityLogCard";
import { ActiveSessionsCard } from "./components/ActiveSessionsCard";
import { DangerZoneCard } from "./components/DangerZoneCard";
import { PersonalInfoCard } from "./components/PersonalInfoCard";
import { ChangePasswordCard } from "./components/ChangePasswordCard";
import { SessionLockCard } from "./components/SessionLockCard";
import { UserFilterListsCard } from "./components/UserFilterListsCard";
import { WebMcpSettingsCard } from "./components/WebMcpSettingsCard";
import { E2eeCard } from "./components/E2eeCard";
import { USERNAME_REGEX, formatApiErrorMessage } from "../../utils/auth";
import { useIsMobile } from "../../hooks/useIsMobile";
import { useStickyHeaderTitle } from "../../layouts/HeaderTitleContext";
import { UserRoleBadge } from "../../components/UserRoleBadge";
import { AccountSkeleton } from "../../components/skeletons";
import { FloatingPageToc, type TocItem } from "../../components/FloatingPageToc";
import { StickyCardMobileCollapseProvider } from "../../components/StickyCard";

export interface AccountViewProps {
  onSavingChange?: (saving: boolean) => void;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

/**
 * AccountView serves as the primary dashboard for user settings, profile updates,
 * MFA (Passkey & TOTP) status, active login sessions, security activity logs, and administrative tools
 * (user management, system preferences) for admins.
 *
 * @returns React elements representing the account dashboard view.
 */
export const AccountView: React.FC<AccountViewProps> = ({ onSavingChange, toasterRef }) => {
  const [me, setMe] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const headerTitleRef = useStickyHeaderTitle<HTMLHeadingElement>(t("account.title"));

  const [isEditingUsername, setIsEditingUsername] = useState(false);
  const [editUsername, setEditUsername] = useState("");
  const [usernameLoading, setUsernameLoading] = useState(false);
  const [usernameFocused, setUsernameFocused] = useState(false);

  const fetchMe = useCallback(async () => {
    try {
      const data = await getMe();
      setMe(data);
      setEditUsername(data.username);
      window.dispatchEvent(new Event("user_updated"));
      if (data.timezone) {
        const { setSystemTimeZone } = await import("../../utils/date");
        setSystemTimeZone(data.timezone);
      }
      if (data.locale) {
        const { setSystemLocale } = await import("../../utils/date");
        setSystemLocale(data.locale);
        i18n.changeLanguage(data.locale);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }, [i18n]);

  const handleUpdateUsername = async () => {
    const trimmed = editUsername.trim();
    if (trimmed === me?.username) {
      setIsEditingUsername(false);
      return;
    }
    if (!USERNAME_REGEX.test(trimmed)) {
      toasterRef?.current?.show({
        message: t("account.formatTipUsername"),
        intent: Intent.WARNING,
        icon: "warning-sign",
      });
      return;
    }
    const previousUsername = me?.username || "";
    const targetUsername = trimmed;
    setUsernameLoading(true);
    onSavingChange?.(true);
    try {
      await executeWithTimeout(updateMe({ username: targetUsername }), 10000);
      setMe((prev) => (prev ? { ...prev, username: targetUsername } : null));
      setEditUsername(targetUsername);
      setIsEditingUsername(false);
      toasterRef?.current?.show({
        message: t("common.saveSuccess", "保存成功"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
    } catch (e: any) {
      console.error(e);
      // Revert to original username on timeout or error
      setEditUsername(previousUsername);
      setMe((prev) => (prev ? { ...prev, username: previousUsername } : null));
      setIsEditingUsername(false);
      toasterRef?.current?.show({
        message: e?.message ? formatApiErrorMessage(e, t) : t("common.saveFailed", "保存失败"),
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setUsernameLoading(false);
      onSavingChange?.(false);
    }
  };

  const handleUpdateTimezone = async (newTimezone: string | null) => {
    const previousTimezone = me?.timezone ?? null;
    setMe((prev) => (prev ? { ...prev, timezone: newTimezone } : null));
    onSavingChange?.(true);
    try {
      await executeWithTimeout(updateMe({ timezone: newTimezone || "" }), 10000);
      const { setSystemTimeZone } = await import("../../utils/date");
      setSystemTimeZone(newTimezone || "");
      toasterRef?.current?.show({
        message: t("common.saveSuccess", "保存成功"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
    } catch (e: any) {
      console.error(e);
      // Revert to original timezone on timeout or error
      setMe((prev) => (prev ? { ...prev, timezone: previousTimezone } : null));
      const { setSystemTimeZone } = await import("../../utils/date");
      setSystemTimeZone(previousTimezone || "");
      toasterRef?.current?.show({
        message: e.message || t("common.saveFailed", "保存失败"),
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      onSavingChange?.(false);
    }
  };

  useEffect(() => {
    fetchMe();
  }, [fetchMe]);

  const tocItems = useMemo<TocItem[]>(() => {
    const items: TocItem[] = [
      { id: "account-profile", label: t("account.personalInfo") },
    ];
    if (me) {
      items.push(
        { id: "account-mfa", label: t("account.mfa.title", "Multi-Factor Authentication (MFA)") },
        { id: "account-e2ee", label: t("account.e2ee.title", "E2EE") },
        { id: "account-session-lock", label: t("auth.sessionLockTitle", "Idle Session Lock") },
        { id: "account-user-filters", label: t("account.userFilterLists.title", "账号级过滤列表") },
        { id: "account-webmcp", label: t("account.webmcp.title", "WebMCP 浏览器 AI 接口") },
        { id: "account-sessions", label: t("account.sessions.title", "Active Sessions") },
        { id: "account-activity", label: t("account.activity.title", "Account Activity") },
        { id: "account-danger-zone", label: t("account.dangerZone") }
      );
    }
    return items;
  }, [t, me]);

  if (loading) {
    return <AccountSkeleton isMobile={isMobile} />;
  }

  return (
    <div className={clsx("max-w-5xl xl:max-w-[78rem] 2xl:max-w-[100rem] min-[2200px]:max-w-[124rem] mx-auto flex items-start gap-6", isMobile ? "p-0" : "px-8")}>
      <div className="flex-1 min-w-0 space-y-8">
      <div className="flex justify-between items-start sm:items-end gap-3 flex-wrap sm:flex-nowrap">
        <div>
          <h2 ref={headerTitleRef} className="bp6-heading">{t("account.title")}</h2>
          <p className="bp6-text-muted">{t("account.subtitle")}</p>
        </div>
        {me && (
          <div className="flex items-center justify-end w-full sm:w-auto shrink-0">
            <UserRoleBadge role={me.role} />
          </div>
        )}
      </div>

      {/* Personal Info + Password */}
      <StickyCardMobileCollapseProvider>
      <section id="account-profile" className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <PersonalInfoCard
          me={me}
          isEditingUsername={isEditingUsername}
          setIsEditingUsername={setIsEditingUsername}
          editUsername={editUsername}
          setEditUsername={setEditUsername}
          usernameLoading={usernameLoading}
          usernameFocused={usernameFocused}
          setUsernameFocused={setUsernameFocused}
          onUpdateUsername={handleUpdateUsername}
          onUpdateTimezone={handleUpdateTimezone}
          toasterRef={toasterRef}
        />

        <ChangePasswordCard me={me} onRefresh={fetchMe} />
      </section>

      {/* MFA: TOTP & Passkeys */}
      {me && (
        <section id="account-mfa">
          <MfaCard user={me} onRefresh={fetchMe} toasterRef={toasterRef} />
        </section>
      )}

      {/* End-to-End Encryption (E2EE) */}
      {me && (
        <section id="account-e2ee">
          <E2eeCard user={me} onRefresh={fetchMe} />
        </section>
      )}

      {/* Session Lock */}
      {me && (
        <section id="account-session-lock">
          <SessionLockCard
            user={me}
            onRefresh={fetchMe}
            onSavingChange={onSavingChange}
            toasterRef={toasterRef}
          />
        </section>
      )}

      {/* User-level Filter Lists */}
      {me && (
        <section id="account-user-filters">
          <UserFilterListsCard
            onSavingChange={onSavingChange}
            toasterRef={toasterRef}
          />
        </section>
      )}

      {/* Browser WebMCP Agent Integration Preferences */}
      {me && (
        <section id="account-webmcp">
          <WebMcpSettingsCard />
        </section>
      )}

      {/* Active Sessions */}
      {me && (
        <section id="account-sessions">
          <ActiveSessionsCard
            hoveredSessionId={hoveredSessionId}
            setHoveredSessionId={setHoveredSessionId}
          />
        </section>
      )}

      {/* Activity Log */}
      {me && (
        <section id="account-activity">
          <ActivityLogCard
            hoveredSessionId={hoveredSessionId}
            setHoveredSessionId={setHoveredSessionId}
          />
        </section>
      )}
      </StickyCardMobileCollapseProvider>

      {/* Danger Zone */}
      <Divider />
      <section id="account-danger-zone" className="space-y-4">
        <DangerZoneCard
          isAdmin={me?.role === "admin"}
          user={me}
        />
      </section>
      </div>
      <FloatingPageToc items={tocItems} ariaLabel={t("account.title")} />
    </div>
  );
};
