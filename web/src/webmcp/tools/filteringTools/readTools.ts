/**
 * @file readTools.ts
 * @description Read-only WebMCP tools for inspecting filter list subscriptions, presets, and sync status.
 */

import { boundResultList, sanitizeUntrustedString, wrapUntrustedData } from "../../sanitize";
import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import { parsePositiveIntInput, resolveProfileIdInput } from "../validation";
import { projectProfileFilterList, projectUserFilterList } from "./projections";
import {
  MAX_LISTS_LIMIT,
  type FilteringToolDeps,
  type GetSyncStatusInput,
  type ListPresetFiltersInput,
  type ListSubscriptionsInput,
} from "./types";

/**
 * Creates read-only filtering WebMCP tools.
 */
export function createFilteringReadTools(deps: FilteringToolDeps): AppToolDefinition[] {
  const listSubscriptionsTool = defineWebMcpTool<ListSubscriptionsInput>({
    name: "dnsworker_list_filter_subscriptions",
    description:
      "Lists Profile-level, account user-level, and system-distributed DNS filter list subscriptions along with sync timestamps and metadata.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        scope: {
          type: "string",
          enum: ["all", "profile", "user", "system"],
          description: "Filter subscription scope (default 'all').",
        },
        enabledOnly: { type: "boolean", description: "When true, returns only enabled lists." },
        limit: { type: "number", minimum: 1, maximum: MAX_LISTS_LIMIT, description: "Max lists returned per section (default 50)." },
      },
      additionalProperties: false,
    },
    policy: {
      access: "read",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      let scope: "all" | "profile" | "user" | "system" = "all";
      if (raw.scope !== undefined) {
        if (
          raw.scope !== "all" &&
          raw.scope !== "profile" &&
          raw.scope !== "user" &&
          raw.scope !== "system"
        ) {
          return { ok: false, error: "scope must be 'all', 'profile', 'user', or 'system'." };
        }
        scope = raw.scope;
      }

      if (raw.enabledOnly !== undefined && typeof raw.enabledOnly !== "boolean") {
        return { ok: false, error: "enabledOnly must be a boolean." };
      }

      let limit = MAX_LISTS_LIMIT;
      if (raw.limit !== undefined) {
        const limRes = parsePositiveIntInput(raw.limit, "limit");
        if (!limRes.ok) return limRes;
        if (limRes.value > MAX_LISTS_LIMIT) {
          return { ok: false, error: `limit cannot exceed ${MAX_LISTS_LIMIT}.` };
        }
        limit = limRes.value;
      }

      return { ok: true, value: { profileId, scope, enabledOnly: raw.enabledOnly, limit } };
    },
    execute: async (input, { runtimeState }) => {
      const limit = input.limit ?? MAX_LISTS_LIMIT;
      const scope = input.scope ?? "all";

      if (scope === "user") {
        const userLists = await deps.getUserLists();
        const filteredUser = userLists.filter((l) => !input.enabledOnly || Boolean(l.enabled));
        const boundedUser = boundResultList(filteredUser, limit);
        return wrapUntrustedData("filter_subscriptions", {
          scope,
          profileLists: [],
          userLists: boundedUser.items.map(projectUserFilterList),
          totalUserMatching: filteredUser.length,
          truncated: boundedUser.truncated,
        });
      }

      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const [profileLists, userLists] = await Promise.all([
        deps.getProfileLists(profileId, { redirectOn404: false }),
        scope === "all" ? deps.getUserLists().catch(() => []) : Promise.resolve([]),
      ]);

      const filteredProfile = profileLists.filter((l) => {
        if (scope === "profile" && l.scope !== "profile") return false;
        if (scope === "system" && !l.is_system && l.scope !== "system") return false;
        if (input.enabledOnly && !l.enabled) return false;
        return true;
      });
      const boundedProfile = boundResultList(filteredProfile, limit);
      const boundedUser = boundResultList(
        userLists.filter((l) => !input.enabledOnly || Boolean(l.enabled)),
        limit
      );

      return wrapUntrustedData("filter_subscriptions", {
        profileId,
        scope,
        totalProfileMatching: filteredProfile.length,
        profileLists: boundedProfile.items.map(projectProfileFilterList),
        userLists: scope === "all" ? boundedUser.items.map(projectUserFilterList) : [],
        truncated: boundedProfile.truncated || boundedUser.truncated,
      });
    },
  });

  const listPresetFiltersTool = defineWebMcpTool<ListPresetFiltersInput>({
    name: "dnsworker_list_preset_filters",
    description: "Lists curated preset DNS blocklist recommendations configured on the DNS Worker server.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: MAX_LISTS_LIMIT, description: "Max presets to return (default 50)." },
      },
      additionalProperties: false,
    },
    policy: {
      access: "read",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    validateInput: (raw) => {
      let limit = MAX_LISTS_LIMIT;
      if (raw.limit !== undefined) {
        const limRes = parsePositiveIntInput(raw.limit, "limit");
        if (!limRes.ok) return limRes;
        if (limRes.value > MAX_LISTS_LIMIT) {
          return { ok: false, error: `limit cannot exceed ${MAX_LISTS_LIMIT}.` };
        }
        limit = limRes.value;
      }
      return { ok: true, value: { limit } };
    },
    execute: async (input) => {
      const rawPresets = await deps.getPresetFilters();
      const normalized = (Array.isArray(rawPresets) ? rawPresets : []).map((item) => ({
        label: sanitizeUntrustedString(String(item.label ?? item.name ?? "Preset"), 128),
        url: sanitizeUntrustedString(String(item.url ?? ""), 512),
        category: item.category ? sanitizeUntrustedString(String(item.category), 64) : undefined,
        description: item.description ? sanitizeUntrustedString(String(item.description), 256) : undefined,
      }));
      const bounded = boundResultList(normalized, input.limit ?? MAX_LISTS_LIMIT);
      return wrapUntrustedData("preset_filters", {
        totalPresets: normalized.length,
        truncated: bounded.truncated,
        presets: bounded.items,
      });
    },
  });

  const getSyncStatusTool = defineWebMcpTool<GetSyncStatusInput>({
    name: "dnsworker_get_sync_status",
    description: "Checks live backend filter list synchronization and bloom-rebuild progress for a Profile.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
      },
      additionalProperties: false,
    },
    policy: {
      access: "read",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    validateInput: (raw) => {
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        return { ok: true, value: { profileId: res.value } };
      }
      return { ok: true, value: {} };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const status = await deps.getProfileSyncStatus(profileId, { redirectOn404: false });
      return {
        profileId,
        ...status,
      };
    },
  });

  return [
    listSubscriptionsTool,
    listPresetFiltersTool,
    getSyncStatusTool,
  ] as AppToolDefinition[];
}
