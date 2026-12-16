import React from "react";
import { Divider } from "@blueprintjs/core";
import { clsx } from "clsx";
import { PAGE_CONTAINER_STANDARD } from "../../constants/layout";
import {
  Skeleton,
  SkeletonCard,
  SkeletonPageHeader,
  SkeletonTable,
  SkeletonText,
} from "./Skeleton";

export interface AccountSkeletonProps {
  /** Whether viewport is mobile-sized. */
  isMobile?: boolean;
}

/**
 * Page skeleton matching `AccountView` layout.
 */
export const AccountSkeleton: React.FC<AccountSkeletonProps> = ({
  isMobile = false,
}) => (
  <div
    className={clsx(
      PAGE_CONTAINER_STANDARD,
      "mx-auto space-y-8",
      isMobile ? "p-0" : "px-8"
    )}
    aria-busy="true"
  >
    <SkeletonPageHeader hasAction />

    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
      <SkeletonCard hasHeader lines={4} />
      <SkeletonCard hasHeader lines={4} />
    </div>

    <SkeletonCard hasHeader lines={3} />
    <SkeletonCard hasHeader lines={3} />
    <SkeletonCard hasHeader>
      <SkeletonTable columns={4} rows={3} />
    </SkeletonCard>
  </div>
);

/**
 * Table skeleton for `ActiveSessionsCard` body.
 */
export const ActiveSessionsSkeleton: React.FC = () => (
  <div className="py-2" aria-busy="true">
    <SkeletonTable
      columns={5}
      rows={3}
      columnWidths={["w-28", "w-24", "w-28", "w-32", "w-24"]}
      bordered={false}
    />
  </div>
);

/**
 * Table skeleton for `ActivityLogCard` body.
 */
export const ActivityLogSkeleton: React.FC = () => (
  <div className="py-2" aria-busy="true">
    <SkeletonTable
      columns={5}
      rows={4}
      columnWidths={["w-28", "w-32", "w-24", "w-28", "w-28"]}
      bordered={false}
    />
  </div>
);

/**
 * Table skeleton for `UserFilterListsCard` body.
 */
export const UserFilterListsSkeleton: React.FC = () => (
  <div className="py-2" aria-busy="true">
    <SkeletonTable
      columns={5}
      rows={3}
      columnWidths={["w-56", "w-16", "w-28", "w-16", "w-16"]}
    />
  </div>
);

/**
 * List skeleton for `PasskeyList` inside `MfaCard`.
 */
export const PasskeyListSkeleton: React.FC = () => (
  <div
    className="divide-y divide-gray-100 dark:divide-gray-800 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden"
    aria-busy="true"
  >
    {Array.from({ length: 2 }).map((_, idx) => (
      <div
        key={idx}
        className="flex items-center justify-between gap-3 px-4 py-3"
        aria-hidden="true"
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <Skeleton className="h-8 w-8 rounded-md" />
          <div className="space-y-2 flex-1">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-48" />
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Skeleton className="h-7 w-7 rounded" />
          <Skeleton className="h-7 w-7 rounded" />
        </div>
      </div>
    ))}
  </div>
);

/**
 * Body skeleton for `E2eeCard` status section.
 */
export const E2eeCardSkeleton: React.FC = () => (
  <div className="py-3 space-y-3" aria-busy="true">
    <div className="flex items-center gap-2">
      <Skeleton className="h-5 w-24 rounded-full" />
      <Skeleton className="h-4 w-40" />
    </div>
    <SkeletonText lines={2} lastLineWidth="w-3/4" />
  </div>
);

export interface SystemSkeletonProps {
  /** Whether viewport is mobile-sized. */
  isMobile?: boolean;
}

/**
 * Page skeleton matching `SystemView` admin management cards.
 */
export const SystemSkeleton: React.FC<SystemSkeletonProps> = ({
  isMobile = false,
}) => (
  <div
    className={clsx(
      PAGE_CONTAINER_STANDARD,
      "mx-auto space-y-8",
      isMobile ? "p-0" : "px-8"
    )}
    aria-busy="true"
  >
    <SkeletonPageHeader hasAction />

    <SkeletonCard hasHeader>
      <SkeletonTable columns={4} rows={4} />
    </SkeletonCard>
    <SkeletonCard hasHeader lines={3} />
    <SkeletonCard hasHeader lines={4} />
    <Divider className="opacity-40" />
    <SkeletonCard hasHeader lines={3} />
  </div>
);

/**
 * Application shell skeleton for top-level `App.tsx` locale / auth / lazy Suspense states.
 */
export const AppBootstrapSkeleton: React.FC = () => (
  <div className="min-h-screen flex flex-col" aria-busy="true">
    {/* Top navbar skeleton */}
    <div className="h-14 border-b border-gray-200 dark:border-gray-800 px-4 flex items-center justify-between">
      <div className="flex items-center gap-3">
        <Skeleton className="h-7 w-7 rounded-md" />
        <Skeleton className="h-5 w-28" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton className="h-8 w-20 rounded-md" />
        <Skeleton className="h-8 w-8 rounded-md" />
      </div>
    </div>

    {/* Sidebar + main content area */}
    <div className="flex-1 flex">
      <div className="hidden md:flex w-60 border-r border-gray-200 dark:border-gray-800 p-4 flex-col gap-3">
        {Array.from({ length: 7 }).map((_, idx) => (
          <Skeleton key={idx} className="h-8 w-full rounded-md" />
        ))}
      </div>
      <div className="flex-1 p-6 max-w-6xl mx-auto space-y-6">
        <SkeletonPageHeader hasAction />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <SkeletonCard hasHeader lines={3} />
          <SkeletonCard hasHeader lines={3} />
        </div>
        <SkeletonTable columns={4} rows={4} />
      </div>
    </div>
  </div>
);
