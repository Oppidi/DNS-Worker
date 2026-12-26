import React, { useState, useEffect, useCallback } from "react";
import { Intent, Callout, H5, type OverlayToaster } from "@blueprintjs/core";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";

import type { UserInfo } from "../AccountView/types";
import {
  getUsers,
  getInviteCodes,
  getSystemSettingsWithDefaults,
  getMe,
  getDatabaseStatus,
  getRuntimeStatus,
  type DatabaseStatusResponse,
  type InviteCodeInfo,
  type ServerfullRuntimeStatus
} from "../../services";
import { UserManagementCard } from "./components/UserManagementCard";
import { DistributeFilterCard } from "./components/DistributeFilterCard";
import { SystemSettingsCard } from "./components/SystemSettingsCard";
import { DatabaseMigrationCard } from "./components/DatabaseMigrationCard";
import { ServerfullRuntimeCard } from "./components/ServerfullRuntimeCard";
import { DeploymentModeBadge } from "../../components/DeploymentMode";
import { UserRoleBadge } from "../../components/UserRoleBadge";
import { useIsMobile } from "../../hooks/useIsMobile";
import { PAGE_CONTAINER_STANDARD } from "../../constants/layout";
import { SystemSkeleton } from "../../components/skeletons";
import { useStickyHeaderTitle } from "../../layouts/HeaderTitleContext";

export interface SystemViewProps {
  currentUser?: UserInfo | null;
  onSavingChange?: (saving: boolean) => void;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

/**
 * SystemView provides an administrative console for managing users, system-level filter lists,
 * global application settings, and database migrations/maintenance.
 *
 * @returns React element representing the system administration view.
 */
export const SystemView: React.FC<SystemViewProps> = ({ currentUser, onSavingChange, toasterRef }) => {
  const [me, setMe] = useState<UserInfo | null>(null);
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const headerTitleRef = useStickyHeaderTitle<HTMLHeadingElement>(t("system.title", "系统管理"));

  const [sysSettings, setSysSettings] = useState<Record<string, string>>({});
  const [sysDefaultSettings, setSysDefaultSettings] = useState<Record<string, string>>({});
  const [inviteCodes, setInviteCodes] = useState<InviteCodeInfo[]>([]);
  const [dbStatus, setDbStatus] = useState<DatabaseStatusResponse | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<ServerfullRuntimeStatus | null>(null);

  const fetchUsers = async () => {
    try {
      const data = (await getUsers()) as UserInfo[];
      setUsers(data);
    } catch (e) {
      console.error(e);
    }
  };

  const fetchInviteCodes = async () => {
    try {
      const data = await getInviteCodes();
      setInviteCodes(data);
    } catch (e) {
      console.error(e);
    }
  };

  const fetchSystemSettings = async () => {
    try {
      const { settings, defaults } = await getSystemSettingsWithDefaults();
      setSysSettings(settings);
      setSysDefaultSettings(defaults);
    } catch (e) {
      console.error(e);
    }
  };

  const fetchDbStatus = useCallback(async () => {
    try {
      const status = await getDatabaseStatus();
      setDbStatus(status);
    } catch (e) {
      console.error("Failed to fetch database status:", e);
    }
  }, []);

  const fetchRuntimeStatus = useCallback(async (forceRefresh = false) => {
    try {
      const status = await getRuntimeStatus(forceRefresh);
      setRuntimeStatus(status);
    } catch (e) {
      console.error("Failed to fetch runtime status:", e);
      if (forceRefresh) throw e;
    }
  }, []);

  const fetchMe = useCallback(async () => {
    try {
      const data = currentUser ?? (await getMe());
      setMe(data);
      if (data.role === "admin") {
        fetchUsers();
        fetchInviteCodes();
        fetchSystemSettings();
        fetchDbStatus();
        fetchRuntimeStatus();
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }, [currentUser, fetchDbStatus, fetchRuntimeStatus]);

  useEffect(() => {
    fetchMe();
  }, [fetchMe]);

  if (loading) {
    return <SystemSkeleton isMobile={isMobile} />;
  }

  if (me?.role !== "admin") {
    return (
      <div className={clsx(PAGE_CONTAINER_STANDARD, "mx-auto space-y-6", isMobile ? "p-0" : "px-8")}>
        <Callout intent={Intent.DANGER} icon="error" title={t("system.accessDenied", "访问受限")}>
          {t("system.accessDeniedDesc", "当前页面仅限管理员访问。")}
        </Callout>
      </div>
    );
  }

  return (
    <div className={clsx(PAGE_CONTAINER_STANDARD, "mx-auto space-y-8", isMobile ? "p-0" : "px-8")}>
      <div className="flex justify-between items-start sm:items-end gap-3 flex-wrap sm:flex-nowrap">
        <div>
          <h2 ref={headerTitleRef} className="bp6-heading">{t("system.title", "系统管理")}</h2>
          <p className="bp6-text-muted">
            {t("system.subtitle", "管理账号、系统过滤列表、系统配置与数据库维护")}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 flex-wrap shrink-0 w-full sm:w-auto">
          <DeploymentModeBadge />
          <UserRoleBadge role="admin" />
        </div>
      </div>

      {/* Non-blocking Security Warning for Weak JWT_SECRET (Admin only) */}
      {me?.jwt_secret_warning && (
        <Callout intent={Intent.WARNING} icon={null}>
          <H5 className="flex items-center gap-2 mb-1 font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{t("account.jwtSecretWarningTitle")}</span>
          </H5>
          <div className="text-sm leading-relaxed mt-1">
            {t("account.jwtSecretWarningDesc")}
          </div>
        </Callout>
      )}

      {/* Admin: User Management */}
      <div className="space-y-4">
        <UserManagementCard
          users={users}
          currentUserId={me.id}
          onRefresh={fetchUsers}
          inviteCodes={inviteCodes}
          onRefreshInviteCodes={fetchInviteCodes}
          registrationEnabled={sysSettings.registration_enabled !== "false"}
          inviteCodeEnabled={sysSettings.invite_code_enabled === "true"}
          maxUsers={sysSettings.max_users}
          onRefreshSettings={fetchSystemSettings}
          onSavingChange={onSavingChange}
          toasterRef={toasterRef}
        />
      </div>

      {/* Admin: System Filter Lists (Admin) */}
      <div className="space-y-4">
        <DistributeFilterCard
          onSavingChange={onSavingChange}
          toasterRef={toasterRef}
        />
      </div>

      {/* Admin: System Settings */}
      <div className="space-y-4">
        <SystemSettingsCard
          initialSettings={sysSettings}
          defaultSettings={sysDefaultSettings}
          onRefresh={fetchSystemSettings}
          onSavingChange={onSavingChange}
          toasterRef={toasterRef}
        />
      </div>

      {/* Admin: Database Management (Shown for all database types) */}
      <div className="space-y-4">
        <DatabaseMigrationCard
          status={dbStatus}
          onRefresh={fetchDbStatus}
          toasterRef={toasterRef}
        />
      </div>

      {/* Admin: Serverfull Runtime & 3-Channel Release Check (Only shown in Serverfull mode) */}
      {runtimeStatus?.supported && (
        <div className="space-y-4">
          <ServerfullRuntimeCard
            status={runtimeStatus}
            onRefresh={fetchRuntimeStatus}
            toasterRef={toasterRef}
          />
        </div>
      )}
    </div>
  );
};
