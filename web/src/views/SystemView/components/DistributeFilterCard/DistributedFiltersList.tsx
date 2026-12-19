import React from "react";
import { Button, Intent, PopoverNext, Tag } from "@blueprintjs/core";
import { ListFilter, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { DistributedFilterItem } from "../../../../services";

export interface DistributedFiltersListProps {
  distributed: DistributedFilterItem[];
  loadingDistributed: boolean;
  revokingUrl: string | null;
  revokeConfirmUrl: string | null;
  onRevokeConfirmUrlChange: (url: string | null) => void;
  onRevoke: (targetUrl: string) => void;
}

/**
 * Renders the list of currently active distributed filter lists along with a
 * confirmation popover for revoking each entry.
 */
export const DistributedFiltersList: React.FC<DistributedFiltersListProps> = ({
  distributed,
  loadingDistributed,
  revokingUrl,
  revokeConfirmUrl,
  onRevokeConfirmUrlChange,
  onRevoke,
}) => {
  const { t } = useTranslation();

  return (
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
                  onInteraction={(nextOpen) => onRevokeConfirmUrlChange(nextOpen ? item.url : null)}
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
                          onClick={() => onRevokeConfirmUrlChange(null)}
                        />
                        <Button
                          small
                          intent={Intent.DANGER}
                          loading={revokingUrl === item.url}
                          text={t("admin.distributeFilter.confirmRevoke")}
                          onClick={() => onRevoke(item.url)}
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
                    onClick={() => onRevokeConfirmUrlChange(item.url)}
                  />
                </PopoverNext>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
