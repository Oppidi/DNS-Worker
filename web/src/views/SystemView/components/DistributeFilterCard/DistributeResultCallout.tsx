import React from "react";
import { Callout, H5, Intent, Tag } from "@blueprintjs/core";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { DistributeFilterResponse } from "../../../../services";

export interface DistributeResultCalloutProps {
  error: string | null;
  result: DistributeFilterResponse | null;
}

/**
 * Displays the error or summary callout produced after distributing a filter
 * list across users.
 */
export const DistributeResultCallout: React.FC<DistributeResultCalloutProps> = ({
  error,
  result,
}) => {
  const { t } = useTranslation();

  return (
    <>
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
    </>
  );
};
