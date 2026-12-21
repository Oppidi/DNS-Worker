import React from "react";
import { Intent, Callout } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "../../hooks/useIsMobile";
import { clsx } from "clsx";

import type { FilteringViewProps } from "./types";
import { AddListCard } from "./components/AddListCard";
import { ListsTable } from "./components/ListsTable";
import { ListDetailsDialog } from "./components/ListDetailsDialog";
import { SyncProgressButton } from "./components/SyncProgressButton";
import { PAGE_CONTAINER_STANDARD } from "../../constants/layout";
import { useStickyHeaderTitle } from "../../layouts/HeaderTitleContext";
import { useFilteringLists } from "./useFilteringLists";
import { useFilteringSync } from "./useFilteringSync";

export const FilteringView: React.FC<FilteringViewProps> = ({ profileId, toasterRef, onQuickAction }) => {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const headerTitleRef = useStickyHeaderTitle<HTMLDivElement>(t("filtering.title"));

  const {
    lists,
    setLists,
    newUrl,
    setNewUrl,
    loading,
    selectedList,
    setSelectedList,
    systemListsOnly,
    profileLists,
    userAndSystemLists,
    fetchData,
    copyToClipboard,
    setListEnabled,
    allowDomain,
    deleteList,
  } = useFilteringLists({ profileId, toasterRef, onQuickAction, t });

  const {
    syncing,
    syncAllProgress,
    syncAllDetail,
    syncingSingleId,
    syncSingleProgress,
    handleSyncSingleList,
    addList,
    syncLists,
  } = useFilteringSync({
    profileId,
    lists,
    setLists,
    setSelectedList,
    newUrl,
    setNewUrl,
    fetchData,
    toasterRef,
    t,
  });

  return (
    <div className={clsx("md:px-8 w-full min-w-0 mx-auto", PAGE_CONTAINER_STANDARD, isMobile ? "p-1" : "px-8")}>
      <div className="mb-8 flex flex-col md:flex-row justify-between items-start md:items-end gap-4">
        <div className="w-full md:w-auto flex-1">
          <h1 ref={headerTitleRef} className="bp6-heading">{t("filtering.title")}</h1>
          <p className="bp6-text-muted mt-2!">{t("filtering.subtitle")}</p>
        </div>
        <SyncProgressButton
          syncing={syncing}
          progress={syncAllProgress}
          detailText={syncAllDetail}
          iconSize={16}
          label={t("filtering.syncAll")}
          syncingLabel={t("filtering.syncing", "同步中...")}
          loading={loading}
          disabled={loading || lists.length === 0}
          className={isMobile ? "w-full" : ""}
          onClick={syncLists}
        />
      </div>

      <Callout intent={Intent.WARNING} icon="info-sign" className="mb-6">
        <p className="m-0">
          {t("filtering.formatDisclaimer")}
        </p>
        <p className="mt-1.5 mb-0">
          {t(
            "filtering.priorityDisclaimer",
            "外部列表之间不分先后（合并生效），其条目优先级统一遵循：「放行 (@@)」>「重写 ($dnsrewrite)」>「拦截」；本地自定义规则始终优先于外部列表。"
          )}
        </p>
      </Callout>

      {/* ── Profile 级列表 (上方) ── */}
      <AddListCard
        newUrl={newUrl}
        setNewUrl={setNewUrl}
        onAddList={addList}
        syncing={syncing}
        loading={loading}
        lists={lists}
        systemListsOnly={systemListsOnly}
        onDisabledClick={() => {
          toasterRef?.current?.show({
            message: t("filtering.addListDisabledNotice", "列表增加已停用，详情请咨询管理员。"),
            intent: Intent.WARNING,
            icon: "warning-sign",
          });
        }}
      />

      <div className="mb-6">
        <ListsTable
          lists={profileLists}
          onSelect={setSelectedList}
          loading={loading}
          emptyTitle={t("filtering.noProfileListsTitle", "尚未添加配置级列表")}
          emptyDesc={t("filtering.noProfileListsDesc", "您可在此为当前配置添加专属的拦截列表。")}
        />
      </div>

      {/* ── 分割线 ── */}
      <div className="border-t border-gray-200 dark:border-gray-800 my-8 pt-6">
        <div className="mb-4">
          <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-2">
            <span>{t("filtering.userAndSystemListsTitle", "账号级与系统级列表")}</span>
            <span className="text-xs font-normal text-gray-400">
              ({userAndSystemLists.length})
            </span>
          </h3>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
            {t(
              "filtering.userAndSystemListsSubtitle",
              "继承自账号设置或由系统下发的全局规则列表，自动应用于所有配置。可在此处针对当前配置停用，但不可在此删除。"
            )}
          </p>
        </div>

        <ListsTable
          lists={userAndSystemLists}
          onSelect={setSelectedList}
          loading={loading}
          emptyTitle={t("filtering.noUserSystemListsTitle", "暂无账号级与系统级列表")}
          emptyDesc={t("filtering.noUserSystemListsDesc", "可在账号设置页面中添加应用于所有配置的账号级规则。")}
        />
      </div>

      <ListDetailsDialog
        profileId={profileId}
        selectedList={selectedList}
        onClose={() => setSelectedList(null)}
        onCopy={copyToClipboard}
        onDelete={deleteList}
        onToggleEnabled={setListEnabled}
        onAllowDomain={allowDomain}
        onSyncSingle={handleSyncSingleList}
        syncingSingle={selectedList !== null && syncingSingleId === selectedList.id}
        syncSingleProgress={syncSingleProgress}
      />
    </div>
  );
};
