import React from "react";
import { Card, Elevation } from "@blueprintjs/core";
import { clsx } from "clsx";
import {
  PAGE_CONTAINER_STANDARD,
  PAGE_CONTAINER_WIDE,
} from "../../constants/layout";
import {
  Skeleton,
  SkeletonCard,
  SkeletonPageHeader,
  SkeletonStatCard,
  SkeletonTable,
} from "./Skeleton";

/**
 * Grid skeleton matching `AccessPointsManageView` cards (replaces only the grid area).
 */
export const AccessPointsManageSkeleton: React.FC = () => (
  <div
    className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 min-[2200px]:grid-cols-4 gap-4 2xl:gap-5"
    aria-busy="true"
  >
    {Array.from({ length: 6 }).map((_, idx) => (
      <Card
        key={idx}
        elevation={Elevation.ONE}
        className="dark:bg-gray-900 dark:border-gray-800 space-y-4"
        aria-hidden="true"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Skeleton className="h-5 w-5 rounded" />
            <Skeleton className="h-5 w-32" />
          </div>
          <Skeleton className="h-5 w-16 rounded-full" />
        </div>
        <div className="space-y-2.5">
          {Array.from({ length: 4 }).map((__, rowIdx) => (
            <div key={rowIdx} className="flex items-center justify-between gap-4">
              <Skeleton className="h-3.5 w-20" />
              <Skeleton className="h-3.5 w-36" />
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2 pt-1">
          <Skeleton className="h-7 w-16 rounded" />
          <Skeleton className="h-7 w-22 rounded" />
          <Skeleton className="h-7 w-16 rounded" />
        </div>
      </Card>
    ))}
  </div>
);

/**
 * Partial skeleton for `SetupView` below `VerifyConnectionCard` while Access Points load.
 */
export const SetupGuideSkeleton: React.FC = () => (
  <div className="space-y-6" aria-busy="true">
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
      <div className="lg:col-span-6">
        <SkeletonCard hasHeader lines={2} className="h-full">
          <div className="space-y-3">
            <Skeleton className="h-3.5 w-44" />
            <Skeleton className="h-9 w-full rounded-md" />
          </div>
        </SkeletonCard>
      </div>
      <div className="lg:col-span-6">
        <SkeletonCard hasHeader lines={2} className="h-full">
          <div className="space-y-3">
            <Skeleton className="h-10 w-full rounded-md" />
            <div className="flex justify-center">
              <Skeleton className="h-8 w-28 rounded-md" />
            </div>
          </div>
        </SkeletonCard>
      </div>
    </div>
    <SkeletonCard hasHeader={false} className="p-5">
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6">
        <div className="md:col-span-3 space-y-2">
          {Array.from({ length: 5 }).map((_, idx) => (
            <Skeleton key={idx} className="h-8 w-full rounded-md" />
          ))}
        </div>
        <div className="md:col-span-9 space-y-3">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-24 w-full rounded-md" />
        </div>
      </div>
    </SkeletonCard>
  </div>
);

/**
 * Inline chart / map placeholder used as `Suspense` fallback inside `AnalyticsView`.
 */
export const AnalyticsChartSkeleton: React.FC = () => (
  <div
    className="h-64 flex flex-col justify-between p-4 rounded-lg border border-gray-100 dark:border-gray-800/80"
    aria-busy="true"
  >
    <div className="flex items-center justify-between">
      <Skeleton className="h-3.5 w-28" />
      <Skeleton className="h-3.5 w-20" />
    </div>
    <div className="flex items-end gap-2 h-40 pt-4">
      {[42, 68, 55, 84, 62, 90, 48, 74, 80, 58, 70, 64].map((pct, idx) => (
        <Skeleton
          key={idx}
          className="flex-1 rounded-t"
          style={{ height: `${pct}%` }}
        />
      ))}
    </div>
    <div className="flex justify-between">
      <Skeleton className="h-3 w-12" />
      <Skeleton className="h-3 w-12" />
      <Skeleton className="h-3 w-12" />
    </div>
  </div>
);

export interface AnalyticsSkeletonProps {
  /** Whether viewport is mobile-sized. */
  isMobile?: boolean;
}

/**
 * Page skeleton matching `AnalyticsView` layout.
 */
export const AnalyticsSkeleton: React.FC<AnalyticsSkeletonProps> = ({
  isMobile = false,
}) => (
  <div
    className={clsx(
      PAGE_CONTAINER_WIDE,
      "mx-auto space-y-6",
      isMobile ? "p-0" : "p-6"
    )}
    aria-busy="true"
  >
    {/* Range selector bar */}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <Skeleton className="h-8 w-20 rounded-md" />
        <Skeleton className="h-8 w-20 rounded-md" />
        <Skeleton className="h-8 w-20 rounded-md" />
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
      <Skeleton className="h-8 w-40 rounded-md" />
    </div>

    {/* 4 Metric cards */}
    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
      {Array.from({ length: 4 }).map((_, idx) => (
        <SkeletonStatCard key={idx} />
      ))}
    </div>

    {/* Trend Chart */}
    <Card
      elevation={Elevation.ONE}
      className="dark:bg-gray-900 dark:border-gray-800 space-y-4"
    >
      <Skeleton className="h-5 w-40" />
      <AnalyticsChartSkeleton />
    </Card>

    {/* Top Allowed & Top Blocked tables */}
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <SkeletonCard hasHeader>
        <SkeletonTable columns={3} rows={5} showHeader={false} bordered={false} />
      </SkeletonCard>
      <SkeletonCard hasHeader>
        <SkeletonTable columns={3} rows={5} showHeader={false} bordered={false} />
      </SkeletonCard>
    </div>
  </div>
);

export interface LogsTableSkeletonProps {
  /** Render mobile list layout instead of desktop table. */
  isMobile?: boolean;
  /** Number of rows to show. */
  rows?: number;
}

/**
 * Partial skeleton for `LogsContent` table / list area (preserves header & filter controls).
 */
export const LogsTableSkeleton: React.FC<LogsTableSkeletonProps> = ({
  isMobile = false,
  rows = 10,
}) => {
  if (isMobile) {
    return (
      <div className="divide-y divide-gray-100 dark:divide-gray-800" aria-busy="true">
        {Array.from({ length: Math.min(rows, 8) }).map((_, idx) => (
          <div key={idx} className="px-3 py-3 space-y-2" aria-hidden="true">
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-4 w-44" />
              <Skeleton className="h-5 w-14 rounded-full" />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-3 w-20" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="p-2" aria-busy="true">
      <SkeletonTable
        columns={6}
        rows={rows}
        columnWidths={["w-20", "w-48", "w-40", "w-28", "w-14", "w-16"]}
        bordered={false}
      />
    </div>
  );
};

/**
 * Compact 2-row skeleton for infinite-scroll pagination at the bottom of `LogsContent`.
 */
export const LogsLoadMoreSkeleton: React.FC = () => (
  <div className="w-full max-w-md space-y-2" aria-busy="true">
    <Skeleton className="h-3.5 w-full" />
    <Skeleton className="h-3.5 w-4/5 mx-auto" />
  </div>
);

/**
 * Partial skeleton for `RulesView` rules list area (below AddRuleCard).
 */
export const RulesTableSkeleton: React.FC = () => (
  <div className="space-y-3" aria-busy="true">
    <SkeletonTable
      columns={5}
      rows={6}
      columnWidths={["w-6", "w-48", "w-20", "w-32", "w-20"]}
    />
  </div>
);

/**
 * Page skeleton matching `SettingsView` header and 6-card grid.
 */
export const SettingsSkeleton: React.FC = () => (
  <div
    className={clsx(
      "p-0 sm:px-4 lg:px-8 mx-auto space-y-8 pb-20",
      PAGE_CONTAINER_STANDARD
    )}
    aria-busy="true"
  >
    <SkeletonPageHeader hasAction />
    <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-6">
      {Array.from({ length: 6 }).map((_, idx) => (
        <SkeletonCard key={idx} hasHeader lines={4} />
      ))}
    </div>
  </div>
);

/**
 * Content-area skeleton used as `Suspense` fallback inside `ProfileRoutes`.
 */
export const ProfileRouteSkeleton: React.FC = () => (
  <div
    className={clsx("mx-auto space-y-6 p-4 sm:p-6", PAGE_CONTAINER_STANDARD)}
    aria-busy="true"
  >
    <SkeletonPageHeader hasAction />
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
      <SkeletonCard hasHeader lines={3} />
      <SkeletonCard hasHeader lines={3} />
    </div>
    <SkeletonTable columns={4} rows={5} />
  </div>
);
