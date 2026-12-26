import React from "react";
import {
  Elevation,
  FormGroup,
  InputGroup,
  Button,
  Intent,
  Divider,
  Switch,
  type OverlayToaster,
} from "@blueprintjs/core";
import { Send, Filter } from "lucide-react";
import { useTranslation } from "react-i18next";

import { StickyCard } from "../../../../components/StickyCard";
import { useDistributeFilter } from "./useDistributeFilter";
import { DistributeResultCallout } from "./DistributeResultCallout";
import { DistributedFiltersList } from "./DistributedFiltersList";

export interface DistributeFilterCardProps {
  toasterRef?: React.RefObject<OverlayToaster | null>;
  onSavingChange?: (saving: boolean) => void;
}

export const DistributeFilterCard: React.FC<DistributeFilterCardProps> = ({
  toasterRef,
  onSavingChange,
}) => {
  const { t } = useTranslation();
  const {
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
  } = useDistributeFilter({ toasterRef, onSavingChange });

  return (
    <StickyCard
      elevation={Elevation.ZERO}
      className="border border-gray-200 dark:border-gray-800 rounded-xl"
      icon={<Send className="w-5 h-5 text-indigo-500" />}
      title={t("admin.distributeFilter.title")}
      bodyClassName="space-y-6"
    >
      <p className="text-sm text-gray-500 dark:text-gray-400 m-0">
        {t("admin.distributeFilter.description")}
      </p>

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

        <DistributeResultCallout error={error} result={result} />
      </div>

      <Divider />

      <DistributedFiltersList
        distributed={distributed}
        loadingDistributed={loadingDistributed}
        revokingUrl={revokingUrl}
        revokeConfirmUrl={revokeConfirmUrl}
        onRevokeConfirmUrlChange={setRevokeConfirmUrl}
        onRevoke={handleRevoke}
      />
    </StickyCard>
  );
};
