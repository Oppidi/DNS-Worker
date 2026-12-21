import React from "react";
import {
  ButtonGroup,
  Button,
  Spinner,
} from "@blueprintjs/core";
import { MonitorSmartphone } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TimeRange } from "../types";
import type { AccessPoint } from "../../../services";
import { MinimalSelect } from "../../../components/MinimalSelect";
import { DeviceTypeEmblem } from "../../../components/DeviceTypeEmblem";
import {
  CustomRangePopover,
  type DateTimeRangeValue,
} from "../../../components/CustomRangePopover";

export interface AnalyticsRangeSelectorProps {
  range: TimeRange;
  setRange: (range: TimeRange) => void;
  customRange: { start: string; end: string };
  setCustomRange: React.Dispatch<React.SetStateAction<{ start: string; end: string }>>;
  logRetentionDays: number;
  accessPoints: AccessPoint[];
  accessPointIdFilter: string | null;
  setAccessPointIdFilter: (id: string | null) => void;
  loading: boolean;
  onApplyCustom: (nextRange: DateTimeRangeValue) => void;
  syncing?: boolean;
  syncProgress?: number;
  onSync?: () => void;
  onStopSync?: () => void;
}

const RANGE_PRESETS = [
  { key: "10m", days: 0.007 },
  { key: "1h", days: 0.0416 },
  { key: "24h", days: 1 },
  { key: "7d", days: 7 },
  { key: "30d", days: 30 }
];

export const AnalyticsRangeSelector: React.FC<AnalyticsRangeSelectorProps> = ({
  range,
  setRange,
  customRange,
  setCustomRange,
  logRetentionDays,
  accessPoints,
  accessPointIdFilter,
  setAccessPointIdFilter,
  loading,
  onApplyCustom
}) => {
  const { t } = useTranslation();
  const nowStr = new Date().toLocaleString("sv-SE").replace(" ", "T").slice(0, 16);

  const visibleRanges = RANGE_PRESETS.filter((r) => r.days <= logRetentionDays).map(
    (r) => r.key as TimeRange
  );

  return (
    <div className="flex justify-between items-center bg-white dark:bg-gray-900 p-2 rounded-lg shadow-sm border border-gray-100 dark:border-gray-800">
      <ButtonGroup variant="minimal">
        {visibleRanges.map((r) => (
          <Button
            key={r}
            active={range === r}
            onClick={() => setRange(r)}
            text={r.toUpperCase()}
          />
        ))}
        <CustomRangePopover
          value={customRange}
          maxStr={nowStr}
          isActive={range === "custom"}
          onReset={() => setRange("1h")}
          onApply={(nextRange) => {
            setCustomRange(nextRange);
            onApplyCustom(nextRange);
          }}
        />
      </ButtonGroup>
      <div className="flex items-center gap-2">
        {accessPoints.length > 0 && (
          <MinimalSelect
            value={accessPointIdFilter || ""}
            onChange={(val) => setAccessPointIdFilter(val || null)}
            leadingIcon={<MonitorSmartphone size={14} />}
            alignRight
            options={[
              {
                label: t("logs.allAccessPoint"),
                value: "",
                icon: <MonitorSmartphone size={14} className="opacity-70" />,
              },
              ...accessPoints.map((ap) => ({
                label: ap.name,
                value: ap.id,
                icon: <DeviceTypeEmblem deviceType={ap.device_type} size={14} className="opacity-80" />,
              })),
            ]}
          />
        )}
        {loading && <Spinner size={16} />}
      </div>
    </div>
  );
};
