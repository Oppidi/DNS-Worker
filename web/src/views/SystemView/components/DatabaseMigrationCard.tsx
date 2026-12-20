import React, { useState } from "react";
import {
  Card,
  Elevation,
  H4,
  H5,
  Tag,
  Intent,
  Button,
  Callout,
  type OverlayToaster
} from "@blueprintjs/core";
import { Database, CheckCircle2, AlertCircle, Play, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { DatabaseSnapshotOverview, DatabaseStatusResponse } from "../../../services";
import { runDatabaseMigrations } from "../../../services";
import { formatDateTime } from "../../../utils/date";
import { DatabaseStorageAndSnapshots } from "./DatabaseStorageAndSnapshots";

export interface DatabaseMigrationCardProps {
  status: DatabaseStatusResponse | null;
  onRefresh: () => Promise<void>;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

export const DatabaseMigrationCard: React.FC<DatabaseMigrationCardProps> = ({
  status,
  onRefresh,
  toasterRef,
}) => {
  const { t } = useTranslation();
  const [migrating, setMigrating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [liveSnapshotOverview, setLiveSnapshotOverview] = useState<DatabaseSnapshotOverview | null>(null);

  const snapshotOverview = liveSnapshotOverview ?? status?.snapshotOverview ?? null;

  const migrations = status?.migrations;
  const isCompleted = migrations?.completed ?? false;

  const formatDatabaseEngine = (service?: string) => {
    if (service === "Turso") return "Turso (libSQL)";
    if (service === "D1") return "Cloudflare D1";
    if (service === "File") return "SQLite (Local File)";
    return service || "SQLite";
  };

  const handleRunMigrations = async () => {
    setMigrating(true);
    try {
      const res = await runDatabaseMigrations();
      toasterRef?.current?.show({
        message: t("account.migrationSuccess", { count: res.appliedCount }),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
      await onRefresh();
      window.dispatchEvent(new Event("db-migration-updated"));
    } catch (e: any) {
      console.error(e);
      toasterRef?.current?.show({
        message: e.message || t("account.migrationFailed"),
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setMigrating(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      setLiveSnapshotOverview(null);
      await onRefresh();
      window.dispatchEvent(new Event("db-migration-updated"));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Card elevation={Elevation.ONE} className="p-6">
      <div className="space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <H4 className="flex items-center space-x-2 text-base font-semibold m-0">
            <Database className="w-5 h-5 text-gray-500" />
            <span>{t("account.databaseSettings", "数据库 (管理员)")}</span>
          </H4>
          {migrations ? (
            <Tag
              large
              round
              intent={isCompleted ? Intent.SUCCESS : Intent.WARNING}
              icon={isCompleted ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
              className="whitespace-nowrap self-start sm:self-auto"
            >
              {isCompleted
                ? t("account.migrationCompleted", "迁移已完成")
                : t("account.migrationPending", "有待执行迁移")}
            </Tag>
          ) : (
            <Tag large round intent={Intent.NONE} className="whitespace-nowrap self-start sm:self-auto">
              {t("common.loading", "加载中...")}
            </Tag>
          )}
        </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <span className="text-xs uppercase font-semibold text-gray-500 tracking-wider">
                {t("account.databaseEngine", "数据库服务")}
              </span>
              <div className="text-sm font-medium mt-1">
                {formatDatabaseEngine(status?.databaseService)}
              </div>
            </div>

            <div>
              <span className="text-xs uppercase font-semibold text-gray-500 tracking-wider">
                {t("account.lastAppliedMigration", "最近应用版本")}
              </span>
              <div className="text-sm font-medium font-mono text-gray-700 dark:text-gray-300 mt-1 truncate">
                {migrations?.lastApplied || t("account.noMigrationsApplied", "无")}
              </div>
            </div>

            <div>
              <span className="text-xs uppercase font-semibold text-gray-500 tracking-wider">
                {t("account.nextCleanupTime", "预计下次清理时间")}
              </span>
              <div className="text-sm font-medium text-gray-700 dark:text-gray-300 mt-1 truncate">
                {status?.nextCleanupAt
                  ? formatDateTime(new Date(status.nextCleanupAt * 1000))
                  : t("account.nextCleanupPending", "待执行")}
              </div>
            </div>
          </div>

          <div>
            <span className="text-xs uppercase font-semibold text-gray-500 tracking-wider">
              {t("account.migrationStatus", "架构状态")}
            </span>
            <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
              {migrations
                ? isCompleted
                  ? t("account.migrationCompletedDesc", {
                      total: migrations?.totalAvailable || 0,
                    })
                  : t("account.migrationPendingDesc", {
                      applied: migrations?.appliedCount || 0,
                      total: migrations?.totalAvailable || 0,
                      pending: migrations?.pendingCount || 0,
                    })
                : t("common.loading", "加载中...")}
            </p>
          </div>

          {!isCompleted && migrations && migrations.pendingFiles.length > 0 && (
            <Callout intent={Intent.WARNING} icon={null}>
              <H5 className="flex items-center gap-2 mb-1 text-xs font-semibold">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{t("account.pendingMigrationsList", "待应用的架构迁移文件：")}</span>
              </H5>
              <ul className="list-disc list-inside text-xs font-mono space-y-0.5 text-gray-700 dark:text-gray-300 max-h-32 overflow-y-auto">
                {migrations.pendingFiles.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            </Callout>
          )}

          <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-gray-800">
            <Button
              minimal
              icon={<RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />}
              text={t("account.checkMigration", "刷新状态")}
              onClick={handleRefresh}
              disabled={migrating || refreshing}
            />

            <Button
              intent={Intent.PRIMARY}
              icon={<Play size={14} />}
              text={
                migrating
                  ? t("account.runningMigration", "正在迁移...")
                  : t("account.runMigration", "执行迁移")
              }
              loading={migrating}
              disabled={isCompleted || migrating}
              onClick={handleRunMigrations}
            />
          </div>

          {snapshotOverview?.supported && (
            <DatabaseStorageAndSnapshots
              overview={snapshotOverview}
              onOverviewUpdated={setLiveSnapshotOverview}
              toasterRef={toasterRef}
            />
          )}
        </div>
      </Card>
  );
};
