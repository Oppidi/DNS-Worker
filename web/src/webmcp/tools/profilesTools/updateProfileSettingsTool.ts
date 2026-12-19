/**
 * @file updateProfileSettingsTool.ts
 * @description Mutating WebMCP tool `dnsworker_update_profile_settings` (requires HITL confirmation).
 */

import type { GlobalProfileSettings } from "../../../services";
import { emitWebMcpDataChanged } from "../../events";
import { sanitizeUntrustedString } from "../../sanitize";
import { defineWebMcpTool, type AppToolDefinition } from "../../types";
import {
  resolveProfileIdInput,
  validateDisplayNameInput,
  validateOptionalRuleTarget,
  validateUpstreamListInput,
} from "../validation";
import { parseProfileSettingsSafe, projectSafeSettings } from "./settingsHelpers";
import {
  BLOCK_MODES,
  DEFAULT_POLICIES,
  type ProfilesToolDeps,
  type UpdateProfileSettingsInput,
} from "./types";

const PATCH_KEYS = [
  "name",
  "default_policy",
  "block_mode",
  "custom_block_ipv4",
  "custom_block_ipv6",
  "log_retention_days",
  "skip_log_on_pass",
  "upstream",
  "ecs_enabled",
  "ecs_use_client_ip",
  "best_effort_ech_enabled",
  "best_effort_ech_fronting_domain",
  "best_effort_ech_skip_existing",
] as const;

const BOOLEAN_PATCH_KEYS = [
  "skip_log_on_pass",
  "ecs_enabled",
  "ecs_use_client_ip",
  "best_effort_ech_enabled",
  "best_effort_ech_skip_existing",
] as const;

function validateUpdateProfileSettingsInput(
  raw: Record<string, unknown>
): { ok: true; value: UpdateProfileSettingsInput } | { ok: false; error: string } {
  let profileId: string | undefined;
  if (raw.profileId !== undefined && raw.profileId !== "") {
    const res = resolveProfileIdInput(raw.profileId, null);
    if (!res.ok) return res;
    profileId = res.value;
  }

  if (!PATCH_KEYS.some((k) => raw[k] !== undefined)) {
    return { ok: false, error: "Provide at least one Profile field or setting to update." };
  }

  const parsed: UpdateProfileSettingsInput = { profileId };

  if (raw.name !== undefined) {
    const nameRes = validateDisplayNameInput(raw.name, "name");
    if (!nameRes.ok) return nameRes;
    parsed.name = nameRes.value;
  }

  if (raw.default_policy !== undefined) {
    if (typeof raw.default_policy !== "string" || !DEFAULT_POLICIES.has(raw.default_policy as "ALLOW" | "BLOCK")) {
      return { ok: false, error: "default_policy must be ALLOW or BLOCK." };
    }
    parsed.default_policy = raw.default_policy as "ALLOW" | "BLOCK";
  }

  if (raw.block_mode !== undefined) {
    if (
      typeof raw.block_mode !== "string" ||
      !BLOCK_MODES.has(raw.block_mode as "NULL_IP" | "NXDOMAIN" | "NODATA" | "CUSTOM_IP")
    ) {
      return { ok: false, error: "block_mode must be NULL_IP, NXDOMAIN, NODATA, or CUSTOM_IP." };
    }
    parsed.block_mode = raw.block_mode as "NULL_IP" | "NXDOMAIN" | "NODATA" | "CUSTOM_IP";
  }

  const ipv4Res = validateOptionalRuleTarget(raw.custom_block_ipv4, "custom_block_ipv4");
  if (!ipv4Res.ok) return ipv4Res;
  if (ipv4Res.value !== undefined) parsed.custom_block_ipv4 = ipv4Res.value;

  const ipv6Res = validateOptionalRuleTarget(raw.custom_block_ipv6, "custom_block_ipv6");
  if (!ipv6Res.ok) return ipv6Res;
  if (ipv6Res.value !== undefined) parsed.custom_block_ipv6 = ipv6Res.value;

  if (raw.log_retention_days !== undefined) {
    if (
      typeof raw.log_retention_days !== "number" ||
      !Number.isInteger(raw.log_retention_days) ||
      raw.log_retention_days < 0 ||
      raw.log_retention_days > 3650
    ) {
      return { ok: false, error: "log_retention_days must be an integer between 0 and 3650." };
    }
    parsed.log_retention_days = raw.log_retention_days;
  }

  for (const boolKey of BOOLEAN_PATCH_KEYS) {
    if (raw[boolKey] !== undefined) {
      if (typeof raw[boolKey] !== "boolean") {
        return { ok: false, error: `${boolKey} must be a boolean.` };
      }
      parsed[boolKey] = raw[boolKey] as boolean;
    }
  }

  if (raw.upstream !== undefined) {
    const upRes = validateUpstreamListInput(raw.upstream);
    if (!upRes.ok) return upRes;
    parsed.upstream = upRes.value;
  }

  const echRes = validateOptionalRuleTarget(
    raw.best_effort_ech_fronting_domain,
    "best_effort_ech_fronting_domain"
  );
  if (!echRes.ok) return echRes;
  if (echRes.value !== undefined) parsed.best_effort_ech_fronting_domain = echRes.value;

  return { ok: true, value: parsed };
}

/**
 * Creates the `dnsworker_update_profile_settings` WebMCP tool definition.
 */
export function createUpdateProfileSettingsTool(deps: ProfilesToolDeps): AppToolDefinition {
  return defineWebMcpTool<UpdateProfileSettingsInput>({
    name: "dnsworker_update_profile_settings",
    description:
      "Updates Profile DNS policy settings (upstreams, default_policy, block_mode, ECS, Best-Effort ECH, log retention, or profile name) using safe merge-patch semantics (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        name: { type: "string", description: "Optional new Profile display name (1–64 chars)." },
        default_policy: { type: "string", enum: ["ALLOW", "BLOCK"], description: "Fallback DNS policy." },
        block_mode: {
          type: "string",
          enum: ["NULL_IP", "NXDOMAIN", "NODATA", "CUSTOM_IP"],
          description: "DNS response mode for blocked domains.",
        },
        custom_block_ipv4: { type: "string", description: "Custom IPv4 returned when block_mode is CUSTOM_IP." },
        custom_block_ipv6: { type: "string", description: "Custom IPv6 returned when block_mode is CUSTOM_IP." },
        log_retention_days: {
          type: "number",
          minimum: 0,
          maximum: 3650,
          description: "Server log retention days (0–3650).",
        },
        skip_log_on_pass: { type: "boolean", description: "Skip recording allowed (PASS) queries." },
        upstream: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: { type: "string" },
          description: "Upstream DNS endpoints (e.g. https://cloudflare-dns.com/dns-query).",
        },
        ecs_enabled: { type: "boolean", description: "Enable EDNS Client Subnet forwarding." },
        ecs_use_client_ip: { type: "boolean", description: "Derive ECS prefix from client IP." },
        best_effort_ech_enabled: { type: "boolean", description: "Enable Best-Effort ECH mitigation." },
        best_effort_ech_fronting_domain: { type: "string", description: "Optional ECH fronting domain." },
        best_effort_ech_skip_existing: {
          type: "boolean",
          description: "Skip rewriting Type 65/64 records that already contain an ECH config.",
        },
      },
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) => {
      const changed = Object.keys(input).filter((k) => k !== "profileId" && input[k] !== undefined);
      return (
        `Update Profile settings [${changed.join(", ")}]` +
        (input.profileId ? ` on profile ${input.profileId}` : " on active profile") +
        "?"
      );
    },
    validateInput: validateUpdateProfileSettingsInput,
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const profile = await deps.getProfileDetails(profileId, { redirectOn404: false });
      const currentSettings = parseProfileSettingsSafe(profile.settings);

      const nextSettings: GlobalProfileSettings = {
        ...currentSettings,
        upstream: input.upstream ?? currentSettings.upstream,
        default_policy: input.default_policy ?? currentSettings.default_policy,
        block_mode: input.block_mode ?? currentSettings.block_mode,
        custom_block_ipv4: input.custom_block_ipv4 ?? currentSettings.custom_block_ipv4,
        custom_block_ipv6: input.custom_block_ipv6 ?? currentSettings.custom_block_ipv6,
        log_retention_days: input.log_retention_days ?? currentSettings.log_retention_days,
        skip_log_on_pass: input.skip_log_on_pass ?? currentSettings.skip_log_on_pass,
        ecs: {
          ...currentSettings.ecs,
          ...(input.ecs_enabled !== undefined ? { enabled: input.ecs_enabled } : {}),
          ...(input.ecs_use_client_ip !== undefined ? { use_client_ip: input.ecs_use_client_ip } : {}),
        },
        best_effort_ech: {
          enabled: input.best_effort_ech_enabled ?? currentSettings.best_effort_ech?.enabled ?? false,
          ...(input.best_effort_ech_fronting_domain !== undefined
            ? { fronting_domain: input.best_effort_ech_fronting_domain }
            : currentSettings.best_effort_ech?.fronting_domain !== undefined
            ? { fronting_domain: currentSettings.best_effort_ech.fronting_domain }
            : {}),
          ...(input.best_effort_ech_skip_existing !== undefined
            ? { skip_existing: input.best_effort_ech_skip_existing }
            : currentSettings.best_effort_ech?.skip_existing !== undefined
            ? { skip_existing: currentSettings.best_effort_ech.skip_existing }
            : {}),
        },
      };

      if (
        nextSettings.block_mode === "CUSTOM_IP" &&
        !nextSettings.custom_block_ipv4 &&
        !nextSettings.custom_block_ipv6
      ) {
        throw new Error("CUSTOM_IP block_mode requires at least one of custom_block_ipv4 or custom_block_ipv6.");
      }

      const hasSettingsUpdate = [
        input.default_policy,
        input.block_mode,
        input.custom_block_ipv4,
        input.custom_block_ipv6,
        input.log_retention_days,
        input.skip_log_on_pass,
        input.upstream,
        input.ecs_enabled,
        input.ecs_use_client_ip,
        input.best_effort_ech_enabled,
        input.best_effort_ech_fronting_domain,
        input.best_effort_ech_skip_existing,
      ].some((v) => v !== undefined);

      if (input.name && input.name !== profile.name) {
        await deps.renameProfile(profileId, input.name, { redirectOn404: false });
      }
      if (hasSettingsUpdate) {
        await deps.updateProfileSettings(profileId, nextSettings, { redirectOn404: false });
      }

      emitWebMcpDataChanged({ scope: "profile_settings", profileId });
      emitWebMcpDataChanged({ scope: "rules", profileId });

      return {
        updated: true,
        profileId,
        name: input.name ?? sanitizeUntrustedString(profile.name, 64),
        settings: projectSafeSettings(nextSettings),
      };
    },
  });
}
