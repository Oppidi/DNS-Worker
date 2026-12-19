/**
 * @file writeTools.ts
 * @description Write/mutating WebMCP tools (HITL-confirmed) for toggling, subscribing, and syncing filter lists.
 */

import { emitWebMcpDataChanged } from "../../events";
import { sanitizeUntrustedString } from "../../sanitize";
import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import {
  parsePositiveIntInput,
  resolveProfileIdInput,
  validateSubscriptionUrlInput,
} from "../validation";
import type {
  FilteringToolDeps,
  SubscribeFilterListInput,
  SyncFilterListsInput,
  ToggleFilterListInput,
} from "./types";

/**
 * Creates mutating filtering WebMCP tools.
 */
export function createFilteringWriteTools(deps: FilteringToolDeps): AppToolDefinition[] {
  const toggleFilterListTool = defineWebMcpTool<ToggleFilterListInput>({
    name: "dnsworker_toggle_filter_list",
    description:
      "Enables or disables an external filter list subscription at either 'profile' scope (also allows overriding inherited lists per profile) or 'user' account scope (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["profile", "user"],
          description: "Target list scope: 'profile' (default) or 'user' (account-wide).",
        },
        profileId: { type: "string", description: "Required when scope is 'profile'; defaults to active Profile." },
        listId: { type: "number", minimum: 1, description: "Subscription list ID." },
        enabled: { type: "boolean", description: "Desired enabled state." },
      },
      required: ["listId", "enabled"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `${input.enabled ? "Enable" : "Disable"} ${input.scope}-level filter list #${input.listId}` +
      (input.scope === "profile" && input.profileId ? ` on profile ${input.profileId}` : "") +
      "?",
    validateInput: (raw) => {
      const scope = raw.scope === undefined ? "profile" : raw.scope;
      if (scope !== "profile" && scope !== "user") {
        return { ok: false, error: "scope must be 'profile' or 'user'." };
      }

      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      const idRes = parsePositiveIntInput(raw.listId, "listId");
      if (!idRes.ok) return idRes;

      if (typeof raw.enabled !== "boolean") {
        return { ok: false, error: "enabled must be a boolean." };
      }

      return {
        ok: true,
        value: {
          scope,
          profileId,
          listId: idRes.value,
          enabled: raw.enabled,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      if (input.scope === "user") {
        await deps.toggleUserList(input.listId, input.enabled);
        emitWebMcpDataChanged({ scope: "user_lists" });
        emitWebMcpDataChanged({ scope: "filtering" });
        return {
          updated: true,
          scope: "user",
          listId: input.listId,
          enabled: input.enabled,
        };
      }

      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      await deps.toggleProfileList(profileId, input.listId, input.enabled, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "filtering", profileId });
      return {
        updated: true,
        scope: "profile",
        profileId,
        listId: input.listId,
        enabled: input.enabled,
      };
    },
  });

  const subscribeFilterListTool = defineWebMcpTool<SubscribeFilterListInput>({
    name: "dnsworker_subscribe_filter_list",
    description:
      "Subscribes a Profile or account user-level configuration to an HTTP(S) filter list URL (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["profile", "user"],
          description: "Subscription scope: 'profile' (default) or 'user' (all user profiles).",
        },
        profileId: { type: "string", description: "Optional Profile ID when scope is 'profile'." },
        url: { type: "string", description: "HTTP or HTTPS URL pointing to a hosts/AdBlock filter list." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `Subscribe ${input.scope === "user" ? "account user-level lists" : input.profileId ? `profile ${input.profileId}` : "active profile"} to filter URL "${sanitizeUntrustedString(input.url, 180)}"?`,
    validateInput: (raw) => {
      const scope = raw.scope === undefined ? "profile" : raw.scope;
      if (scope !== "profile" && scope !== "user") {
        return { ok: false, error: "scope must be 'profile' or 'user'." };
      }

      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      const urlRes = validateSubscriptionUrlInput(raw.url);
      if (!urlRes.ok) return urlRes;

      return {
        ok: true,
        value: {
          scope,
          profileId,
          url: urlRes.value,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      if (input.scope === "user") {
        const created = await deps.addUserList(input.url);
        emitWebMcpDataChanged({ scope: "user_lists" });
        emitWebMcpDataChanged({ scope: "filtering" });
        return {
          subscribed: true,
          scope: "user",
          id: created.id ?? created.list?.id ?? null,
          url: input.url,
        };
      }

      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const created = await deps.addCustomProfileList(profileId, input.url, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "filtering", profileId });
      return {
        subscribed: true,
        scope: "profile",
        profileId,
        id: created.id ?? null,
        url: input.url,
      };
    },
  });

  const syncFilterListsTool = defineWebMcpTool<SyncFilterListsInput>({
    name: "dnsworker_sync_filter_lists",
    description:
      "Triggers an asynchronous sync/bloom rebuild for either a specific listId or all enabled lists in a Profile (requires human confirmation). Poll dnsworker_get_sync_status for completion.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        listId: { type: "number", minimum: 1, description: "Optional specific list ID to sync; omits for full Profile sync." },
      },
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      input.listId !== undefined
        ? `Trigger filter sync for list #${input.listId}${input.profileId ? ` on profile ${input.profileId}` : ""}?`
        : `Trigger full filter list synchronization${input.profileId ? ` on profile ${input.profileId}` : ""}?`,
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      let listId: number | undefined;
      if (raw.listId !== undefined) {
        const idRes = parsePositiveIntInput(raw.listId, "listId");
        if (!idRes.ok) return idRes;
        listId = idRes.value;
      }

      return { ok: true, value: { profileId, listId } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      if (input.listId !== undefined) {
        await deps.syncSingleProfileList(profileId, input.listId, { redirectOn404: false });
      } else {
        await deps.syncProfileLists(profileId, { redirectOn404: false });
      }

      emitWebMcpDataChanged({ scope: "filtering", profileId });
      return {
        started: true,
        mode: input.listId !== undefined ? "single" : "all",
        profileId,
        listId: input.listId ?? null,
        hint: "Sync runs asynchronously; call dnsworker_get_sync_status to monitor progress.",
      };
    },
  });

  return [
    toggleFilterListTool,
    subscribeFilterListTool,
    syncFilterListsTool,
  ] as AppToolDefinition[];
}
