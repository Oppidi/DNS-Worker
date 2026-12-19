/**
 * @file listProfilesTool.ts
 * @description Read-only WebMCP tool `dnsworker_list_profiles_summary`.
 */

import { boundResultList, sanitizeUntrustedString, wrapUntrustedData } from "../../sanitize";
import type { AppToolDefinition } from "../../types";
import { parseSafeProfileSettingsSummary } from "./sanitizers";
import type { AnalyticsLogsToolDeps } from "./types";

/**
 * Creates the `dnsworker_list_profiles_summary` read-only tool definition.
 *
 * @param deps Service dependencies providing profile listing.
 * @returns Configured `AppToolDefinition`.
 */
export function createListProfilesSummaryTool(deps: AnalyticsLogsToolDeps): AppToolDefinition {
  return {
    name: "dnsworker_list_profiles_summary",
    description:
      "Lists accessible DNS Worker policy Profiles (excluding routing secret keys) along with block mode and log retention settings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
    },
    policy: {
      access: "read",
      requiresAuth: true,
      requiresUnlocked: true,
      allowInDemoMode: true,
      roleScope: "user",
    },
    execute: async (_input, { runtimeState }) => {
      const profiles = await deps.getProfiles({ redirectOn404: false });
      return wrapUntrustedData("profiles_list", {
        activeProfileId: runtimeState.activeProfileId,
        profiles: boundResultList(
          profiles.map((p) => ({
            id: p.id,
            name: sanitizeUntrustedString(p.name, 80),
            createdAt: p.created_at,
            updatedAt: p.updated_at,
            policy: parseSafeProfileSettingsSummary(p.settings),
          })),
          50
        ),
      });
    },
  };
}
