/**
 * @file getLogDetailTool.ts
 * @description Read-only WebMCP tool `dnsworker_get_log_detail`.
 */

import { wrapUntrustedData } from "../../sanitize";
import type { AppToolDefinition } from "../../types";
import { parsePositiveIntInput, resolveProfileIdInput } from "../validation";
import { sanitizeLogRow } from "./sanitizers";
import type { AnalyticsLogsToolDeps, GetLogDetailInput } from "./types";

/**
 * Creates the `dnsworker_get_log_detail` read-only tool definition.
 *
 * @param deps Service dependencies providing log detail fetching.
 * @returns Configured `AppToolDefinition` typed with `GetLogDetailInput`.
 */
export function createGetLogDetailTool(
  deps: AnalyticsLogsToolDeps
): AppToolDefinition<GetLogDetailInput> {
  return {
    name: "dnsworker_get_log_detail",
    description:
      "Fetches detailed audit metadata for a specific DNS query log ID (answer, upstream, client GeoIP, latency, and block reason).",
    inputSchema: {
      type: "object",
      properties: {
        logId: { type: "number", description: "Numeric log entry ID." },
        profileId: {
          type: "string",
          description: "Optional Profile ID; defaults to the currently selected dashboard Profile.",
        },
        timestamp: {
          type: "number",
          description: "Optional Unix timestamp (seconds) to narrow indexed lookup.",
        },
      },
      required: ["logId"],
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
      const idCheck = parsePositiveIntInput(raw.logId, "logId");
      if (!idCheck.ok) return idCheck;
      if (raw.profileId !== undefined && typeof raw.profileId !== "string") {
        return { ok: false, error: "profileId must be a string." };
      }
      if (
        raw.timestamp !== undefined &&
        (typeof raw.timestamp !== "number" || !Number.isFinite(raw.timestamp))
      ) {
        return { ok: false, error: "timestamp must be a finite Unix timestamp (seconds)." };
      }
      return {
        ok: true,
        value: {
          profileId: raw.profileId,
          logId: idCheck.value,
          timestamp: raw.timestamp,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      const profileCheck = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!profileCheck.ok) {
        throw new Error(profileCheck.error);
      }
      const entry = await deps.getProfileLogDetails(
        profileCheck.value,
        input.logId,
        input.timestamp,
        { redirectOn404: false }
      );
      return wrapUntrustedData("profile_log_detail", {
        profileId: profileCheck.value,
        entry: sanitizeLogRow(entry),
      });
    },
  };
}
