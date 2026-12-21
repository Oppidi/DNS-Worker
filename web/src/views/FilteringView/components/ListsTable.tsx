import React from "react";
import { HTMLTable, Tag, Intent } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../utils/date";
import { SkeletonTableRows } from "../../../components/skeletons";
import type { FilterList } from "../types";

export interface ListsTableProps {
  lists: FilterList[];
  onSelect: (list: FilterList) => void;
  loading?: boolean;
  emptyTitle?: string;
  emptyDesc?: string;
}

interface ColumnConfig {
  key: string;
  header: React.ReactNode;
  headerClassName?: string;
  cellClassName?: string;
  render: (list: FilterList) => React.ReactNode;
}

export const ListsTable: React.FC<ListsTableProps> = ({
  lists,
  onSelect,
  loading = false,
  emptyTitle,
  emptyDesc,
}) => {
  const { t } = useTranslation();

  const columns: ColumnConfig[] = [
    {
      key: "url",
      header: t("filtering.tableUrl"),
      cellClassName: "font-mono text-sm max-w-md 2xl:max-w-2xl truncate",
      render: (list: FilterList): React.ReactNode => {
        const scopes = list.scopes || (list.scope ? [list.scope] : []);
        return (
          <div className="flex items-center space-x-2 truncate">
            <span className="truncate">{list.url}</span>
            {scopes.includes("user") && (
              <Tag intent={Intent.SUCCESS} minimal className="shrink-0 text-xs font-sans">
                {t("filtering.tagUser", "账号")}
              </Tag>
            )}
            {scopes.includes("system") && (
              <Tag intent={Intent.PRIMARY} minimal className="shrink-0 text-xs font-sans">
                {t("filtering.tagSystem", "系统")}
              </Tag>
            )}
          </div>
        );
      },
    },
    {
      key: "lastSync",
      header: t("filtering.tableLastSync"),
      cellClassName: "text-xs opacity-60",
      render: (list: FilterList): React.ReactNode =>
        list.last_synced_at
          ? formatDateTime(new Date(list.last_synced_at * 1000))
          : t("filtering.neverSynced"),
    },
    {
      key: "nextSync",
      header: t("filtering.tableNextSync", "Next Sync"),
      cellClassName: "text-xs opacity-60",
      render: (list: FilterList): React.ReactNode => {
        if (!list.enabled) {
          return "—";
        }
        return list.next_sync_at
          ? formatDateTime(new Date(list.next_sync_at * 1000))
          : t("filtering.nextSyncPending", "Pending");
      },
    },
    {
      key: "status",
      header: t("filtering.tableStatus"),
      render: (list: FilterList): React.ReactNode => {
        // A disabled list contributes nothing to the merged bloom, so reporting
        // it by sync freshness would contradict the switch in the details dialog.
        if (!list.enabled) {
          return (
            <Tag intent={Intent.NONE} minimal>
              {t("filtering.statusDisabled", "Disabled")}
            </Tag>
          );
        }

        const hasError = !!list.sync_error;
        const hasSynced = !!list.last_synced_at;
        
        let statusText = t("filtering.statusNormal", "Active");
        let intent: Intent = Intent.SUCCESS;
        
        if (hasError) {
          if (hasSynced) {
            statusText = t("filtering.statusOutdated", "Outdated");
            intent = Intent.WARNING;
          } else {
            statusText = t("filtering.statusMissing", "Missing");
            intent = Intent.DANGER;
          }
        }
        
        return (
          <Tag intent={intent} minimal>
            {statusText}
          </Tag>
        );
      },
    },
  ];

  return (
    <div className="w-full max-w-full overflow-x-auto pb-4">
      <HTMLTable interactive striped className="w-full min-w-max whitespace-nowrap">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} className={col.headerClassName}>
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lists.map((list) => (
            <tr key={list.id} onClick={() => onSelect(list)} className="cursor-pointer">
              {columns.map((col) => (
                <td key={col.key} className={col.cellClassName}>
                  {col.render(list)}
                </td>
              ))}
            </tr>
          ))}
          {lists.length === 0 && (
            loading ? (
              <SkeletonTableRows
                columns={columns.length}
                rows={5}
                columnWidths={["w-64", "w-28", "w-28", "w-16"]}
                cellClassName="py-3 px-4"
              />
            ) : (
              <tr>
                <td colSpan={columns.length} className="text-center py-10 opacity-60">
                  <div className="flex flex-col items-center justify-center space-y-1 py-4 select-none">
                    <span className="text-sm font-medium">
                      {emptyTitle || t("filtering.noListsTitle", "尚未添加列表")}
                    </span>
                    <span className="text-xs opacity-75">
                      {emptyDesc || t("filtering.noListsDesc", "您还没有订阅任何外部拦截列表。")}
                    </span>
                  </div>
                </td>
              </tr>
            )
          )}
        </tbody>
      </HTMLTable>
    </div>
  );
};
