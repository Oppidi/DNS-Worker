import React from "react";
import { ButtonGroup, Button } from "@blueprintjs/core";
import type { PresetTimeRange, TimeRange } from "../types";
import { getRangeDurationSeconds } from "../hooks/logData/timeBoundaries";
import {
  CustomRangePopover,
  type DateTimeRangeValue,
} from "../../../components/CustomRangePopover";

/**
 * Properties for the TimeRangeSelector component.
 */
export interface TimeRangeSelectorProps {
  /** Active query range (`10m`..`30d` or `custom`). */
  range: TimeRange;
  /** Last selected preset range duration used as default window length when opening custom picker. */
  baseRange: PresetTimeRange;
  /** Callback to update the active range. */
  setRange: (r: TimeRange) => void;
  /** Custom range `{ start, end }` in `datetime-local` format. */
  customRange: { start: string; end: string };
  /** Callback to update `customRange`. */
  setCustomRange: (cr: { start: string; end: string }) => void;
  /** Current timestamp formatted as `YYYY-MM-DDTHH:mm` for max bound & default input. */
  nowStr: string;
  /** Callback to re-fetch logs when re-applying unchanged custom bounds. */
  fetchLogs: (range: TimeRange, initial: boolean) => void;
  /** Whether the viewport is mobile. */
  isMobile: boolean;
  /** Maximum configured log retention days for the profile. */
  logRetentionDays: number;
}

const RANGE_PRESETS: ReadonlyArray<{ key: PresetTimeRange; days: number }> = [
  { key: "10m", days: 0.007 },
  { key: "1h", days: 0.0416 },
  { key: "24h", days: 1 },
  { key: "7d", days: 7 },
  { key: "30d", days: 30 },
];

/**
 * TimeRangeSelector renders preset time window buttons and the shared unified
 * single-input custom range picker popover.
 */
export const TimeRangeSelector: React.FC<TimeRangeSelectorProps> = ({
  range,
  baseRange,
  setRange,
  customRange,
  setCustomRange,
  nowStr,
  fetchLogs,
  isMobile,
  logRetentionDays,
}) => {
  const visibleRanges = RANGE_PRESETS
    .filter((r) => r.days <= logRetentionDays)
    .map((r) => r.key);

  const handleApply = (nextRange: DateTimeRangeValue): void => {
    const isUnchanged =
      range === "custom" &&
      customRange.start === nextRange.start &&
      customRange.end === nextRange.end;

    setCustomRange(nextRange);
    setRange("custom");

    if (isUnchanged) {
      fetchLogs("custom", true);
    }
  };

  return (
    <div className="overflow-x-auto pb-1 -mx-4 px-4 md:mx-0 md:px-0">
      <ButtonGroup minimal={isMobile} variant={isMobile ? undefined : "minimal"}>
        {visibleRanges.map((r) => (
          <Button
            key={r}
            active={range === r || (range === "custom" && baseRange === r)}
            onClick={() => setRange(r)}
            text={r.toUpperCase()}
            small={isMobile}
          />
        ))}
        <CustomRangePopover
          value={customRange}
          maxStr={nowStr}
          isActive={range === "custom"}
          defaultDurationSeconds={getRangeDurationSeconds(baseRange)}
          iconOnly={isMobile}
          small={isMobile}
          onReset={() => setRange(baseRange)}
          onApply={handleApply}
        />
      </ButtonGroup>
    </div>
  );
};
