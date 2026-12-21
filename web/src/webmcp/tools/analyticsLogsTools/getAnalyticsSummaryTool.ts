/**
 * @file getAnalyticsSummaryTool.ts
 * @description Read-only WebMCP tool `dnsworker_get_analytics_summary`.
 */

import { wrapUntrustedData } from "../../sanitize";
import type { AppToolDefinition } from "../../types";
import { resolveProfileIdInput } from "../validation";
import { sanitizeAnalyticsData } from "./sanitizers";
import type { AnalyticsLogsToolDeps, GetAnalyticsSummaryInput } from "./types";

/**
 * Creates the `dnsworker_get_analytics_summary` read-only tool definition.
 *
 * @param deps Service dependencies providing local OPFS and remote analytics queries.
 * @returns Configured `AppToolDefinition` typed with `GetAnalyticsSummaryInput`.
 */
export function createGetAnalyticsSummaryTool(
  deps: AnalyticsLogsToolDeps
): AppToolDefinition<GetAnalyticsSummaryInput> {
  return {
    name: "dnsworker_get_analytics_summary",
    description:
      "Retrieves DNS traffic analytics (block rate, top blocked/allowed domains, top clients, destination countries) for a Profile over a specified hour window.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: {
          type: "string",
          description: "Optional Profile ID; defaults to the currently selected dashboard Profile.",
        },
        hours: {
          type: "number",
          description: "Lookback window in hours (1-720, defaults to 24).",
        },
        source: {
          type: "string",
          description: "Data source preference: auto (default), local (OPFS), or remote (server rollups).",
        },
      },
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
      requiresE2eeUnlocked: true,
      allowInDemoMode: true,
      roleScope: "user",
    },
    validateInput(raw) {
      if (raw.profileId !== undefined && typeof raw.profileId !== "string") {
        return { ok: false, error: "profileId must be a string." };
      }
      const rawHours = raw.hours === undefined ? 24 : raw.hours;
      if (typeof rawHours !== "number" || !Number.isFinite(rawHours) || rawHours < 1 || rawHours > 720) {
        return { ok: false, error: "hours must be a number between 1 and 720." };
      }
      const rawSource = raw.source === undefined ? "auto" : raw.source;
      if (rawSource !== "auto" && rawSource !== "local" && rawSource !== "remote") {
        return { ok: false, error: "source must be 'auto', 'local', or 'remote'." };
      }
      return {
        ok: true,
        value: {
          profileId: raw.profileId,
          hours: Math.floor(rawHours),
          source: rawSource,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      const profileCheck = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!profileCheck.ok) {
        throw new Error(profileCheck.error);
      }
      const profileId = profileCheck.value;
      const until = Math.floor(Date.now() / 1000);
      const since = until - input.hours * 3600;
      const bucketSec = input.hours <= 6 ? 300 : input.hours <= 48 ? 3600 : 86400;

      let resolvedSource: "local" | "remote" = input.source === "remote" ? "remote" : "local";
      if (input.source === "auto") {
        const storage = await deps.localDb.getStorageInfo().catch(() => null);
        const profileLocalRows =
          storage?.profileStats.find((s) => s.profile_id === profileId)?.count ?? 0;
        resolvedSource = profileLocalRows > 0 || runtimeState.isE2eeEnabled ? "local" : "remote";
      }

      const data =
        resolvedSource === "local"
          ? await deps.localDb.queryAnalytics({ profileId, since, until, bucketSec })
          : await deps.getProfileAnalytics(
              profileId,
              "",
              `since=${since}&until=${until}`,
              { redirectOn404: false }
            );

      return wrapUntrustedData(`analytics_${resolvedSource}`, {
        profileId,
        source: resolvedSource,
        since,
        until,
        hours: input.hours,
        analytics: sanitizeAnalyticsData(data),
      });
    },
  };
}
