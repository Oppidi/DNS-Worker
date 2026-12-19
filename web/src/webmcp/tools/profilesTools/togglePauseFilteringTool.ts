/**
 * @file togglePauseFilteringTool.ts
 * @description Mutating WebMCP tool `dnsworker_toggle_pause_filtering` (requires HITL confirmation).
 */

import type { GlobalProfileSettings } from "../../../services";
import { emitWebMcpDataChanged } from "../../events";
import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import { resolveProfileIdInput } from "../validation";
import { parseProfileSettingsSafe } from "./settingsHelpers";
import {
  MAX_PAUSE_SECONDS,
  MIN_PAUSE_SECONDS,
  type ProfilesToolDeps,
  type TogglePauseFilteringInput,
} from "./types";

/**
 * Creates the `dnsworker_toggle_pause_filtering` WebMCP tool definition.
 */
export function createTogglePauseFilteringTool(deps: ProfilesToolDeps): AppToolDefinition {
  return defineWebMcpTool<TogglePauseFilteringInput>({
    name: "dnsworker_toggle_pause_filtering",
    description:
      "Temporarily pauses or resumes adblock/filter evaluation for a Profile with an automatic Unix-second expiration timer (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        enabled: { type: "boolean", description: "True to pause filtering; false to resume immediately." },
        duration_seconds: {
          type: "number",
          minimum: MIN_PAUSE_SECONDS,
          maximum: MAX_PAUSE_SECONDS,
          description: "Pause duration in seconds (60–86400; defaults to 300 when enabling pause).",
        },
      },
      required: ["enabled"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      input.enabled
        ? `Pause DNS filtering for ${input.duration_seconds ?? 300}s` +
          (input.profileId ? ` on profile ${input.profileId}` : " on active profile") +
          "?"
        : `Resume DNS filtering immediately` +
          (input.profileId ? ` on profile ${input.profileId}` : " on active profile") +
          "?",
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      if (typeof raw.enabled !== "boolean") {
        return { ok: false, error: "enabled must be a boolean." };
      }

      let duration = 300;
      if (raw.duration_seconds !== undefined) {
        if (
          typeof raw.duration_seconds !== "number" ||
          !Number.isInteger(raw.duration_seconds) ||
          raw.duration_seconds < MIN_PAUSE_SECONDS ||
          raw.duration_seconds > MAX_PAUSE_SECONDS
        ) {
          return {
            ok: false,
            error: `duration_seconds must be an integer between ${MIN_PAUSE_SECONDS} and ${MAX_PAUSE_SECONDS}.`,
          };
        }
        duration = raw.duration_seconds;
      }

      return { ok: true, value: { profileId, enabled: raw.enabled, duration_seconds: duration } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const profile = await deps.getProfileDetails(profileId, { redirectOn404: false });
      const currentSettings = parseProfileSettingsSafe(profile.settings);
      const duration = input.duration_seconds ?? 300;
      const nowSec = Math.floor(Date.now() / 1000);
      const pauseFiltering = {
        enabled: input.enabled,
        duration_seconds: input.enabled ? duration : 0,
        expires_at: input.enabled ? nowSec + duration : 0,
      };

      const nextSettings: GlobalProfileSettings = {
        ...currentSettings,
        pause_filtering: pauseFiltering,
      };

      await deps.updateProfileSettings(profileId, nextSettings, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "profile_settings", profileId });

      return {
        updated: true,
        profileId,
        pause_filtering: pauseFiltering,
      };
    },
  });
}
