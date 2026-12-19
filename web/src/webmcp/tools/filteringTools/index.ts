/**
 * @file index.ts
 * @description Phase 2 WebMCP tools for managing external DNS filter list subscriptions and sync state:
 *   - `dnsworker_list_filter_subscriptions` (read)
 *   - `dnsworker_list_preset_filters` (read)
 *   - `dnsworker_get_sync_status` (read)
 *   - `dnsworker_toggle_filter_list` (write + HITL confirmation)
 *   - `dnsworker_subscribe_filter_list` (write + HITL confirmation)
 *   - `dnsworker_sync_filter_lists` (write + HITL confirmation)
 */

import type { AppToolDefinition } from "../../types";
import { createFilteringReadTools } from "./readTools";
import type { FilteringToolDeps } from "./types";
import { createFilteringWriteTools } from "./writeTools";

export type { FilteringToolDeps, PresetFilterItem } from "./types";

/**
 * Creates the Phase 2 `filtering` WebMCP tool group.
 */
export function createFilteringWebMcpTools(deps: FilteringToolDeps): AppToolDefinition[] {
  return [
    ...createFilteringReadTools(deps),
    ...createFilteringWriteTools(deps),
  ];
}
