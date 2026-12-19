/**
 * @file types.ts
 * @description Shared dependency and input type definitions for analytics/logs WebMCP tools.
 */

import type {
  AnalyticsData,
  LocalAnalyticsParams,
  LocalQueryLogsParams,
  LocalQueryResult,
  LocalStorageInfo,
  LogEntry,
  Profile,
  ProfileFetchOptions,
  SyncWatermark,
} from "../../../services";

/**
 * External service dependencies required by the `analytics_logs` WebMCP tool pack.
 */
export interface AnalyticsLogsToolDeps {
  getProfiles: (options?: ProfileFetchOptions) => Promise<Profile[]>;
  getProfileAnalytics: (
    profileId: string,
    type: string,
    queryParams: string,
    options?: ProfileFetchOptions
  ) => Promise<AnalyticsData>;
  getProfileLogDetails: (
    profileId: string,
    logId: number,
    timestamp?: number,
    options?: ProfileFetchOptions
  ) => Promise<LogEntry>;
  localDb: {
    getWatermark: (profileId: string) => Promise<SyncWatermark | null>;
    getStorageInfo: () => Promise<LocalStorageInfo>;
    queryLogs: (params: LocalQueryLogsParams) => Promise<LocalQueryResult>;
    queryAnalytics: (params: LocalAnalyticsParams) => Promise<AnalyticsData>;
  };
}

/**
 * Validated input payload for `dnsworker_query_local_logs`.
 */
export interface QueryLocalLogsInput extends Record<string, unknown> {
  profileId?: string;
  search?: string;
  action?: string;
  accessPointId?: string;
  since?: number;
  until?: number;
  limit: number;
  offset: number;
}

/**
 * Validated input payload for `dnsworker_get_analytics_summary`.
 */
export interface GetAnalyticsSummaryInput extends Record<string, unknown> {
  profileId?: string;
  hours: number;
  source: "auto" | "local" | "remote";
}

/**
 * Validated input payload for `dnsworker_get_log_detail`.
 */
export interface GetLogDetailInput extends Record<string, unknown> {
  profileId?: string;
  logId: number;
  timestamp?: number;
}
