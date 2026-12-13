import React, { useState, useEffect, useCallback } from "react";
import {
  Card,
  Elevation,
  H4,
  H5,
  FormGroup,
  InputGroup,
  Button,
  Intent,
  Callout,
  Tag,
  Divider,
  PopoverNext,
  Switch,
  type OverlayToaster
} from "@blueprintjs/core";
import { Send, CheckCircle2, AlertCircle, Filter, Undo2, ListFilter } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  distributeFilter,
  getPresetFilters,
  getDistributedFilters,
  revokeDistributedFilter,
  getSystemSettings,
  updateSystemSettings,
  type DistributeFilterResponse,
  type DistributedFilterItem
} from "../../../services";

export interface DistributeFilterCardProps {
  toasterRef?: React.RefObject<OverlayToaster | null>;
  onSavingChange?: (saving: boolean) => void;
}

export const DistributeFilterCard: React.FC<DistributeFilterCardProps> = ({
  toasterRef,
  onSavingChange,
}) => {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [presets, setPresets] = useState<{ label: string; url: string }[]>([]);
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
    setSavingToggle(true);
    onSavingChange?.(true);
    try {
      await updateSystemSettings({ system_lists_only: checked ? "true" : "false" });
      setSystemListsOnly(checked);
      toasterRef?.current?.show({
        message: checked
          ? t("admin.distributeFilter.systemListsOnlyEnabled")
          : t("admin.distributeFilter.systemListsOnlyDisabled"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
    } catch (err: unknown) {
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

  return (
    <Card elevation={Elevation.ZERO} className="p-6 border border-gray-200 dark:border-gray-800 rounded-xl space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <H4 className="flex items-center space-x-2 text-base font-semibold">
            <Send className="w-5 h-5 text-indigo-500" />
            <span>{t("admin.distributeFilter.title")}</span>
          </H4>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {t(
              "admin.distributeFilter.description"
            )}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between p-3 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200 dark:border-gray-800">
        <div className="pr-4">
          <div className="text-sm font-medium text-gray-800 dark:text-gray-200">
            {t("admin.distributeFilter.systemListsOnlyLabel")}
          </div>
          <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
            {t(
              "admin.distributeFilter.systemListsOnlyDesc"
            )}
          </div>
        </div>
        <Switch
          checked={systemListsOnly}
          disabled={savingToggle}
          onChange={(e) => handleToggleSystemListsOnly((e.target as HTMLInputElement).checked)}
          className="mb-0 shrink-0"
        />
      </div>

      {presets.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-gray-500 dark:text-gray-400 flex items-center space-x-1">
            <Filter className="w-3.5 h-3.5" />
            <span>{t("admin.distributeFilter.quickPresets")}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {presets.map((preset) => (
              <Button
                key={preset.url}
                minimal
                small
                className="text-xs"
                intent={url === preset.url ? Intent.PRIMARY : Intent.NONE}
                onClick={() => setUrl(preset.url)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-4">
        <FormGroup
          label={t("admin.distributeFilter.urlLabel")}
          labelFor="distribute-filter-url"
          helperText={t("admin.distributeFilter.urlHelper")}
        >
          <div className="flex flex-col sm:flex-row gap-3">
            <InputGroup
              id="distribute-filter-url"
              fill
              placeholder="https://example.com/filter.txt"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={loading}
              className="font-mono text-sm"
              onKeyDown={(e) => {
                if (e.key === "Enter" && url.trim() && !loading) {
                  handleDistribute();
                }
              }}
            />
            <Button
              intent={Intent.PRIMARY}
              icon={<Send className="w-4 h-4 mr-1" />}
              text={t("admin.distributeFilter.submitBtn")}
              loading={loading}
              disabled={!url.trim()}
              onClick={handleDistribute}
              className="shrink-0"
            />
          </div>
        </FormGroup>

        {error && (
          <Callout intent={Intent.DANGER} icon={null}>
            <H5 className="flex items-center gap-2 mb-2 font-semibold">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{t("common.error")}</span>
            </H5>
            <div className="text-sm">{error}</div>
          </Callout>
        )}

        {result && (
          <Callout
            intent={result.failedCount > 0 ? (result.addedCount > 0 ? Intent.WARNING : Intent.DANGER) : Intent.SUCCESS}
            icon={null}
          >
            <H5 className="flex items-center gap-2 mb-2 font-semibold">
              {result.failedCount > 0 && result.addedCount === 0 ? (
                <AlertCircle className="w-4 h-4 shrink-0 text-red-500" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-green-500" />
              )}
              <span>{t("admin.distributeFilter.resultTitle")}</span>
            </H5>
            <div className="space-y-2 text-sm">
              <p>
                {result.failedCount > 0
                  ? t(
                      "admin.distributeFilter.resultSummaryWithFailed",
                      {
                        total: result.totalUsers,
                        added: result.addedCount,
                        skipped: result.skippedCount,
                        failed: result.failedCount,
                      }
                    )
                  : t(
                      "admin.distributeFilter.resultSummary",
                      {
                        total: result.totalUsers,
                        added: result.addedCount,
                        skipped: result.skippedCount,
                      }
                    )}
              </p>

              {result.addedUsernames.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-xs font-medium text-gray-500">
                    {t("admin.distributeFilter.addedUsers")}:
                  </span>
                  {result.addedUsernames.map((u) => (
                    <Tag key={u} intent={Intent.SUCCESS} minimal round>
                      {u}
                    </Tag>
                  ))}
                </div>
              )}

              {result.skippedUsernames.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-xs font-medium text-gray-500">
                    {t("admin.distributeFilter.skippedUsers")}:
                  </span>
                  {result.skippedUsernames.map((u) => (
                    <Tag key={u} intent={Intent.NONE} minimal round>
                      {u}
                    </Tag>
                  ))}
                </div>
              )}

              {result.failedUsernames.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-xs font-medium text-red-500 dark:text-red-400">
                    {t("admin.distributeFilter.failedUsers")}:
                  </span>
                  {result.failedUsernames.map((u) => (
                    <Tag key={u} intent={Intent.DANGER} minimal round>
                      {u}
                    </Tag>
                  ))}
                </div>
              )}
            </div>
          </Callout>
        )}
      </div>

      <Divider />

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold flex items-center space-x-2">
            <ListFilter className="w-4 h-4 text-indigo-500" />
            <span>{t("admin.distributeFilter.activeDistributedTitle")}</span>
          </div>
          {distributed.length > 0 && (
            <Tag minimal round intent={Intent.PRIMARY}>
              {distributed.length}
            </Tag>
          )}
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t(
            "admin.distributeFilter.activeDistributedDesc"
          )}
        </p>

        {loadingDistributed ? (
          <div className="text-xs text-gray-400 py-3 text-center">
            {t("common.loading")}
          </div>
        ) : distributed.length === 0 ? (
          <div className="text-xs text-gray-400 dark:text-gray-500 py-4 px-3 bg-gray-50 dark:bg-gray-800/50 rounded-lg text-center border border-dashed border-gray-200 dark:border-gray-700">
            {t("admin.distributeFilter.noDistributedFilters")}
          </div>
        ) : (
          <div className="divide-y divide-gray-100 dark:divide-gray-800 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden">
            {distributed.map((item) => (
              <div
                key={item.url}
                className="p-3 bg-white dark:bg-gray-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-xs text-gray-800 dark:text-gray-200 truncate select-all" title={item.url}>
                    {item.url}
                  </div>
                </div>

                <div className="shrink-0">
                  <PopoverNext
                    isOpen={revokeConfirmUrl === item.url}
                    onInteraction={(nextOpen) => setRevokeConfirmUrl(nextOpen ? item.url : null)}
                    placement="top-end"
                    portalClassName="z-20000"
                    content={
                      <div className="p-3 space-y-3 max-w-xs">
                        <p className="text-xs font-semibold leading-relaxed m-0 text-gray-800 dark:text-gray-200">
                          {t(
                            "admin.distributeFilter.revokeConfirm"
                          )}
                        </p>
                        <div className="flex justify-end gap-2">
                          <Button
                            small
                            variant="minimal"
                            text={t("common.cancel")}
                            onClick={() => setRevokeConfirmUrl(null)}
                          />
                          <Button
                            small
                            intent={Intent.DANGER}
                            loading={revokingUrl === item.url}
                            text={t("admin.distributeFilter.confirmRevoke")}
                            onClick={() => handleRevoke(item.url)}
                          />
                        </div>
                      </div>
                    }
                  >
                    <Button
                      small
                      intent={Intent.DANGER}
                      minimal
                      icon={<Undo2 className="w-3.5 h-3.5" />}
                      text={t("admin.distributeFilter.revokeBtn")}
                      loading={revokingUrl === item.url}
                      onClick={() => setRevokeConfirmUrl(item.url)}
                    />
                  </PopoverNext>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
};
