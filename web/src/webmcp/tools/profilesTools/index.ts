/**
 * @file index.ts
 * @description Phase 3 WebMCP tools for reading and tuning DNS Worker Profile settings:
 *   - `dnsworker_get_profile_settings` (read, strictly strips `profile_key`)
 *   - `dnsworker_update_profile_settings` (write + HITL confirmation)
 *   - `dnsworker_toggle_pause_filtering` (write + HITL confirmation)
 */

import type { AppToolDefinition } from "../../types";
import { createGetProfileSettingsTool } from "./getProfileSettingsTool";
import { createTogglePauseFilteringTool } from "./togglePauseFilteringTool";
import type { ProfilesToolDeps } from "./types";
import { createUpdateProfileSettingsTool } from "./updateProfileSettingsTool";

export type { ProfilesToolDeps };

/**
 * Creates the `profiles` WebMCP tool group for DNS resolution policy inspection and tuning.
 */
export function createProfilesWebMcpTools(deps: ProfilesToolDeps): AppToolDefinition[] {
  return [
    createGetProfileSettingsTool(deps),
    createUpdateProfileSettingsTool(deps),
    createTogglePauseFilteringTool(deps),
  ];
}
