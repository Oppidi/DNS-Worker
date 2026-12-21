/**
 * @file index.ts
 * @description Entry point assembling the Phase 1 read-only `analytics_logs` WebMCP tool pack:
 *   - `dnsworker_list_profiles_summary`: lists user profiles with sanitized metadata and block policies
 *   - `dnsworker_query_local_logs`: queries locally persisted/decrypted OPFS SQLite logs
 *   - `dnsworker_get_analytics_summary`: queries aggregated metrics (local OPFS or remote fallback)
 *   - `dnsworker_get_log_detail`: inspects a single query log entry
 */

import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import { createGetAnalyticsSummaryTool } from "./getAnalyticsSummaryTool";
import { createGetLogDetailTool } from "./getLogDetailTool";
import { createListProfilesSummaryTool } from "./listProfilesTool";
import { createQueryLocalLogsTool } from "./queryLocalLogsTool";
import type { AnalyticsLogsToolDeps } from "./types";

export type { AnalyticsLogsToolDeps };

/**
 * Builds the `analytics_logs` WebMCP read-only tool pack.
 *
 * @param deps Service dependencies for profiles, analytics, and local OPFS log queries.
 * @returns List of registered `AppToolDefinition` entries.
 */
export function createAnalyticsLogsWebMcpTools(deps: AnalyticsLogsToolDeps): AppToolDefinition[] {
  return [
    createListProfilesSummaryTool(deps),
    defineWebMcpTool(createQueryLocalLogsTool(deps)),
    defineWebMcpTool(createGetAnalyticsSummaryTool(deps)),
    defineWebMcpTool(createGetLogDetailTool(deps)),
  ];
}
