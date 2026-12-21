/**
 * @file index.tsx
 * @description Unified single-input DateTime range picker popover reused across Analytics and Logs views.
 */

import React, { useMemo, useState } from "react";
import { Button, H5, Intent, PopoverNext } from "@blueprintjs/core";
import { ArrowRight, Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import clsx from "clsx";
import {
  buildDefaultRange,
  extractDatePart,
  extractTimePart,
  formatDisplayRange,
  getMonthGrid,
  getWeekdayLabels,
  normalizeRange,
  parseDateTimeLocal,
  parseRangeTextInput,
  type DateTimeRangeValue,
} from "./utils";

export type { DateTimeRangeValue };

export interface CustomRangePopoverProps {
  /** Current committed range `{ start, end }` in `YYYY-MM-DDTHH:mm` format. */
  value: DateTimeRangeValue;
  /** Maximum selectable timestamp in `YYYY-MM-DDTHH:mm` format (typically now). */
  maxStr: string;
  /** Whether the custom range is currently active. */
  isActive: boolean;
  /** Default window duration (seconds) when opening without an existing custom range. */
  defaultDurationSeconds?: number;
  /** Trigger button compact mode (icon only). */
  iconOnly?: boolean;
  /** Small Blueprint button variant (mobile). */
  small?: boolean;
  /** Optional reset handler shown when `isActive` is true. */
  onReset?: () => void;
  /** Called with a validated, ordered `{ start, end }` pair when Apply is clicked. */
  onApply: (nextRange: DateTimeRangeValue) => void;
}

/**
 * CustomRangePopover renders a trigger button that opens a single unified range input
 * paired with an inline range calendar and compact start/end time row.
 */
export const CustomRangePopover: React.FC<CustomRangePopoverProps> = ({
  value,
  maxStr,
  isActive,
  defaultDurationSeconds = 3600,
  iconOnly = false,
  small = false,
  onReset,
  onApply,
}) => {
  const { t, i18n } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);

  const initialDraft = (): DateTimeRangeValue =>
    value.start && value.end
      ? normalizeRange(value.start, value.end, maxStr) ?? buildDefaultRange(maxStr, defaultDurationSeconds)
      : buildDefaultRange(maxStr, defaultDurationSeconds);

  const [startDraft, setStartDraft] = useState<string>("");
  const [endDraft, setEndDraft] = useState<string>("");
  const [rangeText, setRangeText] = useState<string>("");
  const [textInvalid, setTextInvalid] = useState<boolean>(false);
  const [selectingPhase, setSelectingPhase] = useState<"start" | "end">("start");
  const [hoverDate, setHoverDate] = useState<string | null>(null);
  const [viewMonth, setViewMonth] = useState<{ year: number; month: number }>(() => {
    const ref = parseDateTimeLocal(maxStr) ?? new Date();
    return { year: ref.getFullYear(), month: ref.getMonth() };
  });

  const maxDateStr = extractDatePart(maxStr);
  const maxDateObj = useMemo(() => parseDateTimeLocal(maxStr) ?? new Date(), [maxStr]);

  const weekdays = useMemo(() => getWeekdayLabels(i18n.language), [i18n.language]);
  const monthGrid = useMemo(
    () => getMonthGrid(viewMonth.year, viewMonth.month),
    [viewMonth.year, viewMonth.month]
  );
  const monthLabel = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        year: "numeric",
        month: "short",
      }).format(new Date(viewMonth.year, viewMonth.month, 1)),
    [i18n.language, viewMonth.year, viewMonth.month]
  );

  const isNextMonthDisabled =
    viewMonth.year > maxDateObj.getFullYear() ||
    (viewMonth.year === maxDateObj.getFullYear() &&
      viewMonth.month >= maxDateObj.getMonth());

  const syncDrafts = (nextStart: string, nextEnd: string): void => {
    setStartDraft(nextStart);
    setEndDraft(nextEnd);
    setRangeText(formatDisplayRange(nextStart, nextEnd));
    setTextInvalid(false);
  };

  const handleInteraction = (nextOpen: boolean): void => {
    if (nextOpen) {
      const draft = initialDraft();
      syncDrafts(draft.start, draft.end);
      setSelectingPhase("start");
      setHoverDate(null);
      const focusDate = parseDateTimeLocal(draft.end) ?? maxDateObj;
      setViewMonth({ year: focusDate.getFullYear(), month: focusDate.getMonth() });
    }
    setIsOpen(nextOpen);
  };

  const handleDayClick = (dateStr: string): void => {
    if (dateStr > maxDateStr) return;

    const startTime = extractTimePart(startDraft, "00:00");
    const endTime = extractTimePart(endDraft, extractTimePart(maxStr, "23:59"));

    if (selectingPhase === "start") {
      const candidate = `${dateStr}T${startTime}`;
      setStartDraft(candidate);
      setEndDraft(candidate);
      setRangeText(formatDisplayRange(candidate, `${dateStr}T${endTime}`));
      setTextInvalid(false);
      setSelectingPhase("end");
      return;
    }

    const firstDate = extractDatePart(startDraft);
    const [orderedStartDate, orderedEndDate] =
      dateStr >= firstDate ? [firstDate, dateStr] : [dateStr, firstDate];

    const normalized = normalizeRange(
      `${orderedStartDate}T${startTime}`,
      `${orderedEndDate}T${endTime}`,
      maxStr
    );
    if (normalized) {
      syncDrafts(normalized.start, normalized.end);
    }
    setSelectingPhase("start");
    setHoverDate(null);
  };

  const handleRangeTextChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const raw = e.target.value;
    setRangeText(raw);
    const parsed = parseRangeTextInput(raw);
    if (!parsed) {
      setTextInvalid(raw.trim().length > 0);
      return;
    }
    const normalized = normalizeRange(parsed.start, parsed.end, maxStr);
    if (!normalized) {
      setTextInvalid(true);
      return;
    }
    setStartDraft(normalized.start);
    setEndDraft(normalized.end);
    setTextInvalid(false);
    const focusDate = parseDateTimeLocal(normalized.end);
    if (focusDate) {
      setViewMonth({ year: focusDate.getFullYear(), month: focusDate.getMonth() });
    }
  };

  const handleTimeChange = (which: "start" | "end", timeValue: string): void => {
    if (!timeValue) return;
    const baseStart = which === "start" ? `${extractDatePart(startDraft)}T${timeValue}` : startDraft;
    const baseEnd = which === "end" ? `${extractDatePart(endDraft)}T${timeValue}` : endDraft;
    const normalized = normalizeRange(baseStart, baseEnd, maxStr);
    if (normalized) {
      syncDrafts(normalized.start, normalized.end);
    }
  };

  const handlePrevMonth = (): void => {
    setViewMonth((prev) =>
      prev.month === 0
        ? { year: prev.year - 1, month: 11 }
        : { year: prev.year, month: prev.month - 1 }
    );
  };

  const handleNextMonth = (): void => {
    if (isNextMonthDisabled) return;
    setViewMonth((prev) =>
      prev.month === 11
        ? { year: prev.year + 1, month: 0 }
        : { year: prev.year, month: prev.month + 1 }
    );
  };

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    const parsedFromText = parseRangeTextInput(rangeText);
    const normalized = parsedFromText
      ? normalizeRange(parsedFromText.start, parsedFromText.end, maxStr)
      : normalizeRange(startDraft, endDraft, maxStr);

    if (!normalized) {
      setTextInvalid(true);
      return;
    }

    onApply(normalized);
    setIsOpen(false);
  };

  // Visual highlight bounds include live hover preview while choosing the end date
  const anchorStartDate = extractDatePart(startDraft);
  const anchorEndDate =
    selectingPhase === "end" && hoverDate ? hoverDate : extractDatePart(endDraft);
  const [visualStart, visualEnd] =
    anchorStartDate <= anchorEndDate
      ? [anchorStartDate, anchorEndDate]
      : [anchorEndDate, anchorStartDate];

  const canApply =
    !textInvalid &&
    Boolean(normalizeRange(startDraft, endDraft, maxStr));

  return (
    <PopoverNext
      isOpen={isOpen}
      onInteraction={handleInteraction}
      content={
        <form className="p-3.5 space-y-3 w-[312px]" onSubmit={handleSubmit}>
          <H5 className="m-0 text-sm font-semibold">{t("analytics.customRange")}</H5>

          {/* Unified single range input */}
          <div
            className={clsx(
              "flex items-center gap-2 rounded-md border px-2.5 py-1.5 transition-colors",
              "bg-white dark:bg-gray-900",
              textInvalid
                ? "border-red-500 ring-1 ring-red-500/30"
                : "border-gray-300 dark:border-gray-700 focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500/30"
            )}
          >
            <Calendar size={14} className="shrink-0 opacity-60" />
            <input
              type="text"
              value={rangeText}
              onChange={handleRangeTextChange}
              placeholder="YYYY-MM-DD HH:mm ~ YYYY-MM-DD HH:mm"
              aria-label={t("analytics.customRange")}
              className="w-full bg-transparent border-0 outline-none text-xs font-mono text-gray-800 dark:text-gray-100 placeholder:opacity-40"
            />
          </div>

          {/* Inline range calendar */}
          <div
            className="rounded-md border border-gray-200 dark:border-gray-700/80 bg-gray-50/60 dark:bg-gray-900/50 p-2 select-none"
            onMouseLeave={() => setHoverDate(null)}
          >
            <div className="flex items-center justify-between mb-1.5 px-1">
              <button
                type="button"
                onClick={handlePrevMonth}
                className="p-1 rounded hover:bg-gray-200 dark:hover:bg-gray-800 text-gray-600 dark:text-gray-300 transition-colors"
                aria-label="Previous month"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="text-xs font-semibold text-gray-800 dark:text-gray-100">
                {monthLabel}
              </span>
              <button
                type="button"
                onClick={handleNextMonth}
                disabled={isNextMonthDisabled}
                className={clsx(
                  "p-1 rounded transition-colors",
                  isNextMonthDisabled
                    ? "opacity-25 cursor-not-allowed"
                    : "hover:bg-gray-200 dark:hover:bg-gray-800 text-gray-600 dark:text-gray-300"
                )}
                aria-label="Next month"
              >
                <ChevronRight size={14} />
              </button>
            </div>

            <div className="grid grid-cols-7 gap-y-0.5 text-center mb-1">
              {weekdays.map((label) => (
                <div key={label} className="text-[10px] font-medium opacity-50 py-0.5">
                  {label}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-y-0.5 text-center">
              {monthGrid.map((cell) => {
                const isFuture = cell.dateStr > maxDateStr;
                const isStart = cell.dateStr === visualStart;
                const isEnd = cell.dateStr === visualEnd;
                const isSingle = isStart && isEnd;
                const isInRange =
                  !isSingle && cell.dateStr > visualStart && cell.dateStr < visualEnd;

                return (
                  <button
                    key={cell.dateStr}
                    type="button"
                    disabled={isFuture}
                    onClick={() => handleDayClick(cell.dateStr)}
                    onMouseEnter={() => {
                      if (selectingPhase === "end" && !isFuture) {
                        setHoverDate(cell.dateStr);
                      }
                    }}
                    className={clsx(
                      "h-7 text-xs font-mono transition-colors relative",
                      isFuture
                        ? "opacity-25 cursor-not-allowed"
                        : "cursor-pointer",
                      !cell.inCurrentMonth && !isStart && !isEnd && "opacity-40",
                      isInRange && "bg-blue-500/15 dark:bg-blue-500/25 text-blue-700 dark:text-blue-200",
                      (isStart || isEnd) && "bg-blue-600 text-white font-semibold",
                      isSingle && "rounded-md",
                      isStart && !isSingle && "rounded-l-md",
                      isEnd && !isSingle && "rounded-r-md",
                      !isStart && !isEnd && !isInRange && !isFuture && "rounded-md hover:bg-gray-200/80 dark:hover:bg-gray-800"
                    )}
                  >
                    {cell.day}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Compact single-row time controls */}
          <div className="flex items-center justify-between gap-2">
            <input
              type="time"
              value={extractTimePart(startDraft, "00:00")}
              onChange={(e) => handleTimeChange("start", e.target.value)}
              aria-label={t("analytics.startTime")}
              className="flex-1 min-w-0 rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-xs font-mono text-gray-800 dark:text-gray-100 outline-none focus:border-blue-500"
            />
            <ArrowRight size={13} className="shrink-0 opacity-50" />
            <input
              type="time"
              value={extractTimePart(endDraft, "23:59")}
              onChange={(e) => handleTimeChange("end", e.target.value)}
              aria-label={t("analytics.endTime")}
              className="flex-1 min-w-0 rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-xs font-mono text-gray-800 dark:text-gray-100 outline-none focus:border-blue-500"
            />
          </div>

          {/* Action row */}
          <div className="flex items-center gap-2 pt-0.5">
            {isActive && onReset && (
              <Button
                type="button"
                text={t("logs.resetCustomRange", "Reset")}
                onClick={() => {
                  onReset();
                  setIsOpen(false);
                }}
              />
            )}
            <Button
              type="submit"
              fill
              intent={Intent.PRIMARY}
              disabled={!canApply}
              text={t("analytics.apply")}
            />
          </div>
        </form>
      }
    >
      <Button
        active={isActive}
        icon={<Calendar size={14} className={iconOnly ? undefined : "mr-1"} />}
        text={iconOnly ? "" : t("analytics.custom")}
        small={small}
      />
    </PopoverNext>
  );
};
