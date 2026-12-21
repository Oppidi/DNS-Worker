/**
 * @file queryLocalLogsTool.ts
 * @description Read-only WebMCP tool `dnsworker_query_local_logs`.
 */

import { sanitizeUntrustedString, wrapUntrustedData } from "../../sanitize";
import type { AppToolDefinition } from "../../types";
import { resolveProfileIdInput } from "../validation";
import { sanitizeLogRow } from "./sanitizers";
import type { AnalyticsLogsToolDeps, QueryLocalLogsInput } from "./types";

const MAX_LOG_LIMIT = 50;
const ALLOWED_LOG_ACTIONS = new Set(["PASS", "BLOCK", "REDIRECT", "FAIL"]);

/**
 * Creates the `dnsworker_query_local_logs` read-only tool definition.
 *
 * @param deps Service dependencies providing local OPFS log querying.
 * @returns Configured `AppToolDefinition` typed with `QueryLocalLogsInput`.
 */
export function createQueryLocalLogsTool(
  deps: AnalyticsLogsToolDeps
): AppToolDefinition<QueryLocalLogsInput> {
  return {
    name: "dnsworker_query_local_logs",
    description:
      "Queries DNS query logs from DNS Worker's browser-local OPFS SQLite database (with transparent E2EE decryption when unlocked and zero cloud DB reads).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: {
          type: "string",
          description: "Optional Profile ID; defaults to the currently selected dashboard Profile.",
        },
        search: {
          type: "string",
          description: "Optional domain/reason search filter.",
        },
        action: {
          type: "string",
          description: "Optional verdict filter: PASS, BLOCK, REDIRECT, or FAIL.",
        },
        accessPointId: {
          type: "string",
          description: "Optional Access Point ID filter.",
        },
        since: {
          type: "number",
          description: "Optional start Unix timestamp in seconds.",
        },
        until: {
          type: "number",
          description: "Optional end Unix timestamp in seconds.",
        },
        limit: {
          type: "number",
          description: "Max rows to return (1-50, defaults to 20).",
        },
        offset: {
          type: "number",
          description: "Pagination offset (defaults to 0).",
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
      if (raw.search !== undefined && typeof raw.search !== "string") {
        return { ok: false, error: "search must be a string." };
      }
      let normalizedAction: string | undefined;
      if (raw.action !== undefined && raw.action !== "") {
        if (typeof raw.action !== "string") {
          return { ok: false, error: "action must be a string." };
        }
        const upper = raw.action.trim().toUpperCase();
        if (!ALLOWED_LOG_ACTIONS.has(upper)) {
          return { ok: false, error: "action must be one of PASS, BLOCK, REDIRECT, FAIL." };
        }
        normalizedAction = upper;
      }
      if (raw.accessPointId !== undefined && typeof raw.accessPointId !== "string") {
        return { ok: false, error: "accessPointId must be a string." };
      }
      if (raw.since !== undefined && (typeof raw.since !== "number" || !Number.isFinite(raw.since))) {
        return { ok: false, error: "since must be a finite Unix timestamp (seconds)." };
      }
      if (raw.until !== undefined && (typeof raw.until !== "number" || !Number.isFinite(raw.until))) {
        return { ok: false, error: "until must be a finite Unix timestamp (seconds)." };
      }
      const rawLimit = raw.limit === undefined ? 20 : raw.limit;
      if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1) {
        return { ok: false, error: "limit must be an integer >= 1." };
      }
      const rawOffset = raw.offset === undefined ? 0 : raw.offset;
      if (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0) {
        return { ok: false, error: "offset must be a non-negative integer." };
      }

      return {
        ok: true,
        value: {
          profileId: raw.profileId,
          search: raw.search ? sanitizeUntrustedString(raw.search, 128) : undefined,
          action: normalizedAction,
          accessPointId: raw.accessPointId ? raw.accessPointId.trim() : undefined,
          since: raw.since,
          until: raw.until,
          limit: Math.min(rawLimit, MAX_LOG_LIMIT),
          offset: rawOffset,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      const profileCheck = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!profileCheck.ok) {
        throw new Error(profileCheck.error);
      }
      const profileId = profileCheck.value;

      const [watermark, result] = await Promise.all([
        deps.localDb.getWatermark(profileId),
        deps.localDb.queryLogs({
          profileId,
          search: input.search,
          action: input.action,
          accessPointId: input.accessPointId,
          since: input.since,
          until: input.until,
          limit: input.limit,
          offset: input.offset,
        }),
      ]);

      return wrapUntrustedData("local_opfs_logs", {
        profileId,
        totalMatched: result.total,
        stats: result.stats ?? null,
        localSyncWatermark: watermark
          ? {
              earliestTimestamp: watermark.earliest_timestamp,
              latestTimestamp: watermark.latest_timestamp,
              lastSyncedAt: watermark.last_synced_at,
              totalSyncedCount: watermark.total_synced_count,
            }
          : null,
        hint:
          result.total === 0 && !watermark
            ? "No logs are cached in browser OPFS for this profile yet; open the Logs view once to synchronize initial entries."
            : undefined,
        rows: result.rows.map(sanitizeLogRow),
      });
    },
  };
}
