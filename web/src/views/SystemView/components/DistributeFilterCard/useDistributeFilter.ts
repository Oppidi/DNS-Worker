import { useState, useEffect, useCallback } from "react";
import { Intent, type OverlayToaster } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";

import {
  distributeFilter,
  getPresetFilters,
  getDistributedFilters,
  revokeDistributedFilter,
  getSystemSettings,
  updateSystemSettings,
  type DistributeFilterResponse,
  type DistributedFilterItem,
} from "../../../../services";

export interface PresetFilterItem {
  label: string;
  url: string;
}

export interface UseDistributeFilterOptions {
  toasterRef?: React.RefObject<OverlayToaster | null>;
  onSavingChange?: (saving: boolean) => void;
}

export interface UseDistributeFilterResult {
  url: string;
  setUrl: (value: string) => void;
  loading: boolean;
  presets: PresetFilterItem[];
  result: DistributeFilterResponse | null;
  error: string | null;
  distributed: DistributedFilterItem[];
  loadingDistributed: boolean;
  revokingUrl: string | null;
  revokeConfirmUrl: string | null;
  setRevokeConfirmUrl: (url: string | null) => void;
  systemListsOnly: boolean;
  savingToggle: boolean;
  handleToggleSystemListsOnly: (checked: boolean) => Promise<void>;
  handleDistribute: () => Promise<void>;
  handleRevoke: (targetUrl: string) => Promise<void>;
}

/**
 * Manages state, initial data loading, and mutations for distributing and
 * revoking global filter lists.
 */
export function useDistributeFilter({
  toasterRef,
  onSavingChange,
}: UseDistributeFilterOptions): UseDistributeFilterResult {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [presets, setPresets] = useState<PresetFilterItem[]>([]);
  const [result, setResult] = useState<DistributeFilterResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [distributed, setDistributed] = useState<DistributedFilterItem[]>([]);
  const [loadingDistributed, setLoadingDistributed] = useState(false);
  const [revokingUrl, setRevokingUrl] = useState<string | null>(null);
  const [revokeConfirmUrl, setRevokeConfirmUrl] = useState<string | null>(null);
  const [systemListsOnly, setSystemListsOnly] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);

  const fetchDistributed = useCallback(async () => {
    setLoadingDistributed(true);
    try {
      const items = await getDistributedFilters();
      setDistributed(items);
    } catch (e) {
      console.warn("Failed to fetch distributed filter lists", e);
    } finally {
      setLoadingDistributed(false);
    }
  }, []);

  useEffect(() => {
    getPresetFilters()
      .then((config) => {
        if (config && Array.isArray(config)) {
          setPresets(
            config.map((item: any) => ({
              label: String(t(item.label, { defaultValue: item.label })),
              url: String(item.url || ""),
            }))
          );
        }
      })
      .catch((e) => console.warn("Failed to fetch preset filters", e));

    fetchDistributed();
    getSystemSettings()
      .then((s) => {
        if (s && s.system_lists_only !== undefined) {
          setSystemListsOnly(s.system_lists_only === "true");
        }
      })
      .catch((e) => console.warn("Failed to fetch system settings", e));
  }, [t, fetchDistributed]);

  const handleToggleSystemListsOnly = async (checked: boolean) => {
    const previous = systemListsOnly;
    if (previous === checked) return;
    setSystemListsOnly(checked);
    setSavingToggle(true);
    onSavingChange?.(true);
    try {
      await updateSystemSettings({ system_lists_only: checked ? "true" : "false" });
      toasterRef?.current?.show({
        message: checked
          ? t("admin.distributeFilter.systemListsOnlyEnabled")
          : t("admin.distributeFilter.systemListsOnlyDisabled"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
    } catch (err: unknown) {
      setSystemListsOnly(previous);
      const msg = err instanceof Error ? err.message : String(err);
      toasterRef?.current?.show({
        message: msg,
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setSavingToggle(false);
      onSavingChange?.(false);
    }
  };

  const handleDistribute = async () => {
    const trimmed = url.trim();
    if (!trimmed) return;

    setLoading(true);
    setError(null);
    setResult(null);
    onSavingChange?.(true);

    try {
      const res = await distributeFilter(trimmed);
      setResult(res);
      setUrl("");

      const toastMessage = res.failedCount > 0
        ? t(
            "admin.distributeFilter.toastPartialSuccess",
            { added: res.addedCount, failed: res.failedCount }
          )
        : t(
            "admin.distributeFilter.toastSuccess",
            { count: res.addedCount }
          );

      toasterRef?.current?.show({
        message: toastMessage,
        intent: res.failedCount > 0 && res.addedCount === 0 ? Intent.DANGER : (res.failedCount > 0 ? Intent.WARNING : Intent.SUCCESS),
        icon: res.failedCount > 0 && res.addedCount === 0 ? "error" : "tick",
      });
      setDistributed((prev) => {
        const exists = prev.some((item) => item.url === res.url);
        if (exists) {
          return prev.map((item) =>
            item.url === res.url
              ? {
                  ...item,
                  userCount: item.userCount + res.addedCount,
                  usernames: Array.from(new Set([...item.usernames, ...res.addedUsernames])),
                }
              : item
          );
        }
        return [
          ...prev,
          {
            url: res.url,
            profileCount: res.affectedProfilesCount,
            userCount: res.addedCount,
            usernames: res.addedUsernames,
          },
        ].sort((a, b) => a.url.localeCompare(b.url));
      });
      await fetchDistributed();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toasterRef?.current?.show({
        message: msg,
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setLoading(false);
      onSavingChange?.(false);
    }
  };

  const handleRevoke = async (targetUrl: string) => {
    setRevokingUrl(targetUrl);
    setRevokeConfirmUrl(null);
    onSavingChange?.(true);

    try {
      const res = await revokeDistributedFilter(targetUrl);
      toasterRef?.current?.show({
        message: t(
          "admin.distributeFilter.toastRevokeSuccess",
          { count: res.revokedCount }
        ),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
      setDistributed((prev) =>
        prev.filter((item) => item.url !== targetUrl && item.url !== res.url)
      );
      await fetchDistributed();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      toasterRef?.current?.show({
        message: msg,
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setRevokingUrl(null);
      onSavingChange?.(false);
    }
  };

  return {
    url,
    setUrl,
    loading,
    presets,
    result,
    error,
    distributed,
    loadingDistributed,
    revokingUrl,
    revokeConfirmUrl,
    setRevokeConfirmUrl,
    systemListsOnly,
    savingToggle,
    handleToggleSystemListsOnly,
    handleDistribute,
    handleRevoke,
  };
}
