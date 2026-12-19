/**
 * @file getProfileSettingsTool.ts
 * @description Read-only WebMCP tool `dnsworker_get_profile_settings`.
 */

import { sanitizeUntrustedString, wrapUntrustedData } from "../../sanitize";
import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import { resolveProfileIdInput } from "../validation";
import { parseProfileSettingsSafe, projectSafeSettings } from "./settingsHelpers";
import type { GetProfileSettingsInput, ProfilesToolDeps } from "./types";

/**
 * Creates the `dnsworker_get_profile_settings` WebMCP tool definition.
 */
export function createGetProfileSettingsTool(deps: ProfilesToolDeps): AppToolDefinition {
  return defineWebMcpTool<GetProfileSettingsInput>({
    name: "dnsworker_get_profile_settings",
    description:
      "Reads a Profile's DNS strategy configuration (upstreams, default policy, block mode, ECH/ECS, log retention, and pause state) while excluding `profile_key` secrets.",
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

      const profile = await deps.getProfileDetails(profileId, { redirectOn404: false });
      const parsed = parseProfileSettingsSafe(profile.settings);

      return wrapUntrustedData("profile_settings", {
        id: profile.id,
        name: sanitizeUntrustedString(profile.name, 64),
        created_at: profile.created_at ?? null,
        updated_at: profile.updated_at ?? null,
        settings: projectSafeSettings(parsed),
      });
    },
  });
}
