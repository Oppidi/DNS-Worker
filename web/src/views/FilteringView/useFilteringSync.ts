import { useState } from "react";
import { Intent } from "@blueprintjs/core";
import type { OverlayToaster } from "@blueprintjs/core";
import type { TFunction } from "i18next";
import type { FilterList } from "./types";
import { mergeUserAndSystemLists } from "./utils";
import {
  getProfileLists,
  addCustomProfileList,
  syncProfileLists,
  syncSingleProfileList,
  getProfileSyncStatus,
} from "../../services";

/**
 * Options for configuring {@link useFilteringSync}.
 */
export interface UseFilteringSyncOptions {
  profileId: string;
  lists: FilterList[];
  setLists: React.Dispatch<React.SetStateAction<FilterList[]>>;
  setSelectedList: React.Dispatch<React.SetStateAction<FilterList | null>>;
  newUrl: string;
  setNewUrl: React.Dispatch<React.SetStateAction<string>>;
  fetchData: () => Promise<void>;
  toasterRef?: React.RefObject<OverlayToaster | null>;
  t: TFunction;
}

/**
 * Return value of {@link useFilteringSync}.
 */
export interface UseFilteringSyncResult {
  syncing: boolean;
  syncAllProgress: number;
  syncAllDetail: string | undefined;
  syncingSingleId: number | null;
  syncSingleProgress: number;
  handleSyncSingleList: (listId: number) => Promise<void>;
  addList: (urlToAdd?: string) => Promise<void>;
  syncLists: () => Promise<void>;
}

/**
 * Manages full and single filter list synchronization state, polling progress,
 * and adding custom lists followed by single-list sync polling.
 *
 * @param options Hook configuration with profile state, setters, toasterRef, and translator.
 * @returns Sync progress state and sync/add action handlers.
 */
export function useFilteringSync({
  profileId,
  lists,
  setLists,
  setSelectedList,
  newUrl,
  setNewUrl,
  fetchData,
  toasterRef,
  t,
}: UseFilteringSyncOptions): UseFilteringSyncResult {
  const [syncing, setSyncing] = useState(false);
  const [syncAllProgress, setSyncAllProgress] = useState(0);
  const [syncAllDetail, setSyncAllDetail] = useState<string | undefined>(undefined);
  const [syncingSingleId, setSyncingSingleId] = useState<number | null>(null);
  const [syncSingleProgress, setSyncSingleProgress] = useState(0);

  const waitForSyncCompletion = async (oldLists: FilterList[]): Promise<boolean> => {
    const oldSyncTimes = new Map(oldLists.map((l) => [l.id, l.last_synced_at]));
    let attempts = 0;
    const maxAttempts = 60; // 60 seconds max
    let currentProgress = 8;
    setSyncAllProgress(currentProgress);
    setSyncAllDetail(undefined);

    while (attempts < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const [data, status] = await Promise.all([
          getProfileLists(profileId),
          getProfileSyncStatus(profileId).catch(() => null),
        ]);
        const newLists = data as FilterList[];

        let updatedCount = 0;
        for (const list of newLists) {
          const prevSync = oldSyncTimes.get(list.id);
          if (prevSync !== undefined ? list.last_synced_at !== prevSync : Boolean(list.last_synced_at)) {
            updatedCount++;
          }
        }

        const totalLists = Math.max(1, newLists.length);
        const dbPercent = Math.round((updatedCount / totalLists) * 95);
        const serverPercent = status?.syncing && status.type === "all" ? status.percent : 0;

        if (status?.syncing && status.type === "all" && status.total > 0) {
          setSyncAllDetail(`${status.current}/${status.total}`);
        } else if (newLists.length > 0) {
          setSyncAllDetail(`${updatedCount}/${newLists.length}`);
        }

        const allUpdated = updatedCount >= newLists.length && newLists.length > 0;
        if (allUpdated || (status && !status.syncing && attempts >= 1 && updatedCount > 0)) {
          setSyncAllProgress(100);
          setLists(newLists);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return true;
        }

        currentProgress = Math.min(94, Math.max(currentProgress + 4, dbPercent, serverPercent));
        setSyncAllProgress(currentProgress);
      } catch {
        // Ignore fetch errors during polling
      }
      attempts++;
    }

    await fetchData();
    return false;
  };

  const waitForSingleSyncCompletion = async (
    listId: number,
    oldSyncTime?: number | null
  ): Promise<boolean> => {
    let attempts = 0;
    const maxAttempts = 60; // 60 seconds max
    let currentProgress = 12;
    setSyncSingleProgress(currentProgress);

    while (attempts < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const [data, status] = await Promise.all([
          getProfileLists(profileId),
          getProfileSyncStatus(profileId).catch(() => null),
        ]);
        const newLists = data as FilterList[];
        const current = newLists.find((l) => l.id === listId);
        const timestampUpdated = current && (current.last_synced_at ?? 0) !== (oldSyncTime ?? 0);
        const serverDone = status && !status.syncing && status.stage === "done" && attempts >= 1;

        if (timestampUpdated || (serverDone && current?.last_synced_at)) {
          setSyncSingleProgress(100);
          setLists(newLists);
          if (current) {
            const refreshed =
              current.scope === "profile"
                ? current
                : mergeUserAndSystemLists(newLists).find((l) => l.url === current.url) || current;
            setSelectedList(refreshed);
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
          return true;
        }

        const serverPercent =
          status?.syncing && status.type === "single" && status.listId === listId
            ? status.percent
            : 0;
        currentProgress = Math.min(94, Math.max(currentProgress + 6, serverPercent));
        setSyncSingleProgress(currentProgress);
      } catch {
        // Ignore fetch errors during polling
      }
      attempts++;
    }
    await fetchData();
    return false;
  };

  const handleSyncSingleList = async (listId: number): Promise<void> => {
    setSyncingSingleId(listId);
    setSyncSingleProgress(8);
    try {
      const oldList = lists.find((l) => l.id === listId);
      const oldSyncTime = oldList?.last_synced_at;
      await syncSingleProfileList(profileId, listId);
      toasterRef?.current?.show({
        message: t("filtering.singleSyncStarted", "列表同步任务已开始"),
        intent: Intent.PRIMARY,
        icon: "cloud-download",
      });
      const completed = await waitForSingleSyncCompletion(listId, oldSyncTime);
      if (completed) {
        toasterRef?.current?.show({
          message: t("filtering.syncCheckComplete"),
          intent: Intent.SUCCESS,
          icon: "tick",
        });
      }
    } catch (e) {
      console.error(e);
      toasterRef?.current?.show({
        message: e instanceof Error ? e.message : String(e),
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setSyncingSingleId(null);
      setSyncSingleProgress(0);
    }
  };

  const addList = async (urlToAdd?: string): Promise<void> => {
    const url = urlToAdd || newUrl;
    if (!url) return;
    setSyncing(true);
    try {
      const result = await addCustomProfileList(profileId, url);
      toasterRef?.current?.show({
        message: t("filtering.addSuccess"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
      setNewUrl("");

      toasterRef?.current?.show({
        message: t("filtering.singleSyncStarted", "列表同步任务已开始"),
        intent: Intent.PRIMARY,
        icon: "cloud-download",
      });

      let targetId = result?.id;
      if (!targetId) {
        const fresh = await getProfileLists(profileId);
        const created = fresh.find((l) => l.url.trim().toLowerCase() === url.trim().toLowerCase());
        targetId = created?.id;
        setLists(fresh);
      }

      if (targetId) {
        const completed = await waitForSingleSyncCompletion(targetId, 0);
        if (completed) {
          toasterRef?.current?.show({
            message: t("filtering.syncCheckComplete"),
            intent: Intent.SUCCESS,
            icon: "tick",
          });
        }
      } else {
        await fetchData();
      }
    } catch (e) {
      console.error(e);
      toasterRef?.current?.show({
        message: e instanceof Error ? e.message : String(e),
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setSyncing(false);
    }
  };

  const syncLists = async (): Promise<void> => {
    setSyncing(true);
    setSyncAllProgress(5);
    setSyncAllDetail(undefined);
    try {
      await syncProfileLists(profileId);
      toasterRef?.current?.show({
        message: t("filtering.syncTaskStarted"),
        intent: Intent.PRIMARY,
        icon: "cloud-download",
      });

      const completed = await waitForSyncCompletion(lists);
      if (completed) {
        toasterRef?.current?.show({
          message: t("filtering.syncCheckComplete"),
          intent: Intent.SUCCESS,
          icon: "tick",
        });
      }
    } catch (e) {
      console.error(e);
    } finally {
      setSyncing(false);
      setSyncAllProgress(0);
      setSyncAllDetail(undefined);
    }
  };

  return {
    syncing,
    syncAllProgress,
    syncAllDetail,
    syncingSingleId,
    syncSingleProgress,
    handleSyncSingleList,
    addList,
    syncLists,
  };
}
