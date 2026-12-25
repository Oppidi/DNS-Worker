import { useState, useEffect, useMemo, useCallback } from "react";
import { Intent } from "@blueprintjs/core";
import type { OverlayToaster } from "@blueprintjs/core";
import type { TFunction } from "i18next";
import type { FilterList, FilteringViewProps } from "./types";
import { mergeUserAndSystemLists } from "./utils";
import {
  getProfileLists,
  deleteCustomProfileList,
  toggleProfileList,
  getAuthConfig,
} from "../../services";
import { subscribeWebMcpDataChanged } from "../../webmcp";

/**
 * Options for configuring {@link useFilteringLists}.
 */
export interface UseFilteringListsOptions {
  profileId: string;
  toasterRef?: React.RefObject<OverlayToaster | null>;
  onQuickAction?: FilteringViewProps["onQuickAction"];
  t: TFunction;
}

/**
 * Return value of {@link useFilteringLists}.
 */
export interface UseFilteringListsResult {
  lists: FilterList[];
  setLists: React.Dispatch<React.SetStateAction<FilterList[]>>;
  newUrl: string;
  setNewUrl: React.Dispatch<React.SetStateAction<string>>;
  loading: boolean;
  selectedList: FilterList | null;
  setSelectedList: React.Dispatch<React.SetStateAction<FilterList | null>>;
  systemListsOnly: boolean;
  profileLists: FilterList[];
  userAndSystemLists: FilterList[];
  fetchData: () => Promise<void>;
  copyToClipboard: (text: string) => void;
  setListEnabled: (id: number, enabled: boolean) => Promise<void>;
  allowDomain: (domain: string) => Promise<void>;
  deleteList: (id: number) => Promise<void>;
}

/**
 * Manages filter list state, initial and WebMCP-triggered fetching,
 * derived scope partitions, and list CRUD / toggle actions for FilteringView.
 *
 * @param options Hook configuration including profileId, toasterRef, quick-action callback, and translator.
 * @returns State values, setters, and action handlers for managing profile filter lists.
 */
export function useFilteringLists({
  profileId,
  toasterRef,
  onQuickAction,
  t,
}: UseFilteringListsOptions): UseFilteringListsResult {
  const [lists, setLists] = useState<FilterList[]>([]);
  const [newUrl, setNewUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedList, setSelectedList] = useState<FilterList | null>(null);
  const [systemListsOnly, setSystemListsOnly] = useState(false);

  const profileLists = useMemo(() => lists.filter((l) => l.scope === "profile"), [lists]);
  const userAndSystemLists = useMemo(() => mergeUserAndSystemLists(lists), [lists]);

  const fetchData = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const data = await getProfileLists(profileId);
      setLists(data);
    } catch (e) {
      console.error("Failed to fetch filters", e);
    } finally {
      setLoading(false);
    }
  }, [profileId]);

  const copyToClipboard = (text: string): void => {
    navigator.clipboard.writeText(text);
    toasterRef?.current?.show({
      message: t("setup.copied", "已复制到剪贴板"),
      intent: Intent.SUCCESS,
      icon: "duplicate",
    });
  };

  /**
   * Enables or disables a list. The worker rebuilds the merged profile bloom
   * from the lists still active, so filtering reflects the change without a
   * re-download.
   */
  const setListEnabled = async (id: number, enabled: boolean): Promise<void> => {
    const previousLists = lists;
    const previousSelected = selectedList;
    const targetUrl =
      selectedList?.id === id
        ? selectedList.url
        : lists.find((l) => l.id === id)?.url;
    const matchesTarget = (l: FilterList): boolean =>
      l.id === id || (targetUrl !== undefined && l.url === targetUrl);

    // Apply immediately so the switch reflects the new state without waiting for full refetch.
    setLists((prev) => prev.map((l) => (matchesTarget(l) ? { ...l, enabled } : l)));
    setSelectedList((prev) => (prev && matchesTarget(prev) ? { ...prev, enabled } : prev));
    try {
      await toggleProfileList(profileId, id, enabled);
      toasterRef?.current?.show({
        message: enabled
          ? t("filtering.listEnabledToast", "List enabled - rebuilding filter")
          : t("filtering.listDisabledToast", "List disabled - rebuilding filter"),
        intent: Intent.PRIMARY,
        icon: enabled ? "tick" : "disable",
      });
    } catch (e) {
      console.error(e);
      setLists(previousLists);
      setSelectedList(previousSelected);
      toasterRef?.current?.show({
        message: e instanceof Error ? e.message : String(e),
        intent: Intent.DANGER,
        icon: "error",
      });
    }
  };

  /**
   * Navigates to `/rules` with a prefilled wildcard ALLOW rule (`*.domain`)
   * so the user can review and save the exception rule.
   */
  const allowDomain = async (domain: string): Promise<void> => {
    const clean = domain.trim().replace(/\.$/, "");
    const wildcardPattern = clean.startsWith("*.") ? clean : `*.${clean}`;
    setSelectedList(null);
    onQuickAction?.(wildcardPattern, "ALLOW");
  };

  const deleteList = async (id: number): Promise<void> => {
    try {
      await deleteCustomProfileList(profileId, id);
      toasterRef?.current?.show({
        message: t("filtering.deleteSuccess"),
        intent: Intent.PRIMARY,
        icon: "trash",
      });
      setSelectedList(null);
      await fetchData();
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    void fetchData();
    getAuthConfig()
      .then((cfg) => setSystemListsOnly(Boolean(cfg?.system_lists_only)))
      .catch(() => {});
  }, [fetchData]);

  // Auto-refresh filter list tables when an authorized WebMCP agent modifies lists or triggers sync
  useEffect(() => {
    return subscribeWebMcpDataChanged((detail) => {
      if (
        (detail.scope === "filtering" || detail.scope === "user_lists" || detail.scope === "all") &&
        (!detail.profileId || detail.profileId === profileId)
      ) {
        void fetchData();
      }
    });
  }, [fetchData, profileId]);

  return {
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
  };
}
