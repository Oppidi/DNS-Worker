import React from "react";
import { Card, Elevation } from "@blueprintjs/core";
import { clsx } from "clsx";

export interface SkeletonProps {
  /** Additional Tailwind / CSS classes (e.g. width, height, margin). */
  className?: string;
  /** Optional inline styles. */
  style?: React.CSSProperties;
  /** Render as a circular placeholder (overrides rounded corners). */
  circle?: boolean;
}

/**
 * Base animated skeleton placeholder block supporting light and dark themes.
 *
 * @param props - Component props.
 * @returns An animated placeholder element.
 */
export const Skeleton: React.FC<SkeletonProps> = ({
  className,
  style,
  circle = false,
}) => (
  <div
    aria-hidden="true"
    className={clsx(
      "animate-pulse bg-gray-200/85 dark:bg-gray-800/85 shrink-0",
      circle ? "rounded-full" : "rounded-md",
      className
    )}
    style={style}
  />
);

export interface SkeletonTextProps {
  /** Number of text lines to render. */
  lines?: number;
  /** Width class for the final line (e.g. "w-2/3"). */
  lastLineWidth?: string;
  /** Height class for each line (e.g. "h-3.5"). */
  lineHeight?: string;
  /** Vertical spacing class between lines. */
  gap?: string;
  /** Additional container className. */
  className?: string;
}

/**
 * Multi-line text placeholder block with a shorter trailing line.
 *
 * @param props - Component props.
 * @returns Stacked line skeleton elements.
 */
export const SkeletonText: React.FC<SkeletonTextProps> = ({
  lines = 3,
  lastLineWidth = "w-2/3",
  lineHeight = "h-3.5",
  gap = "space-y-2.5",
  className,
}) => (
  <div className={clsx(gap, className)} aria-hidden="true">
    {Array.from({ length: lines }).map((_, idx) => (
      <Skeleton
        key={idx}
        className={clsx(
          lineHeight,
          idx === lines - 1 && lines > 1 ? lastLineWidth : "w-full"
        )}
      />
    ))}
  </div>
);

export interface SkeletonPageHeaderProps {
  /** Show an action button placeholder on the right side. */
  hasAction?: boolean;
  /** Optional additional className. */
  className?: string;
}

/**
 * Standard page header skeleton with title, subtitle, and optional right action.
 *
 * @param props - Component props.
 * @returns Page header skeleton layout.
 */
export const SkeletonPageHeader: React.FC<SkeletonPageHeaderProps> = ({
  hasAction = false,
  className,
}) => (
  <div
    className={clsx(
      "flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4",
      className
    )}
    aria-hidden="true"
  >
    <div className="space-y-2.5 flex-1 min-w-0">
      <Skeleton className="h-7 w-48 max-w-full" />
      <Skeleton className="h-4 w-72 max-w-full" />
    </div>
    {hasAction && <Skeleton className="h-9 w-32 rounded-md shrink-0" />}
  </div>
);

export interface SkeletonCardProps {
  /** Show a card title/header skeleton row. */
  hasHeader?: boolean;
  /** Number of body text lines when children are omitted. */
  lines?: number;
  /** Optional custom skeleton content inside the card. */
  children?: React.ReactNode;
  /** Additional Card className. */
  className?: string;
}

/**
 * Blueprint Card wrapper for skeleton placeholders.
 *
 * @param props - Component props.
 * @returns Card skeleton container.
 */
export const SkeletonCard: React.FC<SkeletonCardProps> = ({
  hasHeader = true,
  lines = 3,
  children,
  className,
}) => (
  <Card
    elevation={Elevation.ONE}
    className={clsx(
      "dark:bg-gray-900 dark:border-gray-800 space-y-4",
      className
    )}
    aria-hidden="true"
  >
    {hasHeader && (
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Skeleton className="h-5 w-5 rounded" />
          <Skeleton className="h-5 w-36" />
        </div>
        <Skeleton className="h-6 w-16 rounded-full" />
      </div>
    )}
    {children ?? <SkeletonText lines={lines} />}
  </Card>
);

export interface SkeletonStatCardProps {
  /** Additional Card className. */
  className?: string;
}

/**
 * Compact metric/KPI card skeleton.
 *
 * @param props - Component props.
 * @returns Metric card skeleton.
 */
export const SkeletonStatCard: React.FC<SkeletonStatCardProps> = ({
  className,
}) => (
  <Card
    elevation={Elevation.ONE}
    className={clsx("dark:bg-gray-900 dark:border-gray-800 space-y-3", className)}
    aria-hidden="true"
  >
    <div className="flex items-center justify-between">
      <Skeleton className="h-3.5 w-24" />
      <Skeleton className="h-5 w-5 rounded" />
    </div>
    <Skeleton className="h-7 w-20" />
    <Skeleton className="h-3 w-16" />
  </Card>
);

export interface SkeletonTableRowsProps {
  /** Number of columns per row. */
  columns: number;
  /** Number of placeholder rows. */
  rows?: number;
  /** Optional Tailwind width classes per column. */
  columnWidths?: string[];
  /** Cell padding classes. */
  cellClassName?: string;
}

/**
 * Renders `<tr>` skeleton rows for embedding inside an existing `<tbody>`
 * (e.g. when the table header is already rendered).
 *
 * @param props - Component props.
 * @returns Array of `<tr>` skeleton rows.
 */
export const SkeletonTableRows: React.FC<SkeletonTableRowsProps> = ({
  columns,
  rows = 5,
  columnWidths,
  cellClassName = "py-3 px-3",
}) => {
  const defaultWidths = ["w-3/4", "w-1/2", "w-2/3", "w-20", "w-16"];
  return (
    <>
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <tr key={rowIdx} aria-hidden="true">
          {Array.from({ length: columns }).map((__, colIdx) => (
            <td key={colIdx} className={cellClassName}>
              <Skeleton
                className={clsx(
                  "h-3.5",
                  columnWidths?.[colIdx] ??
                    defaultWidths[(rowIdx + colIdx) % defaultWidths.length]
                )}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
};

export interface SkeletonTableProps {
  /** Number of columns. */
  columns?: number;
  /** Number of body rows. */
  rows?: number;
  /** Show a header bar row. */
  showHeader?: boolean;
  /** Optional Tailwind width classes per column. */
  columnWidths?: string[];
  /** Wrap table in a bordered rounded container. */
  bordered?: boolean;
  /** Additional container className. */
  className?: string;
}

/**
 * Standalone table skeleton matching the app's striped table layout.
 *
 * @param props - Component props.
 * @returns Table skeleton block.
 */
export const SkeletonTable: React.FC<SkeletonTableProps> = ({
  columns = 5,
  rows = 6,
  showHeader = true,
  columnWidths,
  bordered = true,
  className,
}) => (
  <div
    aria-hidden="true"
    className={clsx(
      "w-full overflow-hidden",
      bordered && "border border-gray-200 dark:border-gray-800 rounded-lg",
      className
    )}
  >
    <table className="w-full border-collapse">
      {showHeader && (
        <thead>
          <tr className="border-b border-gray-200 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-900/60">
            {Array.from({ length: columns }).map((_, idx) => (
              <th key={idx} className="py-2.5 px-3 text-left">
                <Skeleton
                  className={clsx("h-3", columnWidths?.[idx] ?? "w-20")}
                />
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody className="divide-y divide-gray-100 dark:divide-gray-800/80">
        <SkeletonTableRows
          columns={columns}
          rows={rows}
          columnWidths={columnWidths}
        />
      </tbody>
    </table>
  </div>
);
