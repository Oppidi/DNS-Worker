/**
 * @file mutateTools.ts
 * @description Write WebMCP tool builders for updating, toggling, and deleting custom DNS rules.
 */

import type { Rule } from "../../../services";
import { emitWebMcpDataChanged } from "../../events";
import { sanitizeUntrustedString } from "../../sanitize";
import { defineWebMcpTool } from "../../types";
import {
  parsePositiveIntArrayInput,
  parsePositiveIntInput,
  resolveProfileIdInput,
  validateOptionalRuleTarget,
  validateRulePatternInput,
  validateRuleTypeInput,
} from "../validation";
import { normalizeOptionalPatchTarget, projectRuleForOutput } from "./helpers";
import {
  MAX_RULES_LIMIT,
  type DeleteRulesInput,
  type RulesToolDeps,
  type ToggleRulesBulkInput,
  type UpdateRuleInput,
} from "./types";

/**
 * Builds the `dnsworker_update_rule` WebMCP tool.
 */
export function createUpdateRuleTool(deps: RulesToolDeps) {
  return defineWebMcpTool<UpdateRuleInput>({
    name: "dnsworker_update_rule",
    description:
      "Updates an existing custom DNS rule by ID, merging provided fields with the saved rule (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        id: { type: "number", minimum: 1, description: "Rule ID to update." },
        type: { type: "string", enum: ["ALLOW", "BLOCK", "REDIRECT"] },
        pattern: { type: "string" },
        include_subdomains: { type: "boolean" },
        enabled: { type: "boolean" },
        v_a: { type: ["string", "null"] },
        v_aaaa: { type: ["string", "null"] },
        v_cname: { type: ["string", "null"] },
        v_txt: { type: ["string", "null"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `Update custom rule #${input.id}` +
      (input.pattern ? ` (pattern -> "${sanitizeUntrustedString(input.pattern, 100)}")` : "") +
      (input.type ? ` (type -> ${input.type})` : "") +
      (input.enabled !== undefined ? ` (enabled -> ${String(input.enabled)})` : "") +
      (input.profileId ? ` on profile ${input.profileId}` : "") +
      "?",
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }

      const idRes = parsePositiveIntInput(raw.id, "id");
      if (!idRes.ok) return idRes;

      const patchKeys = ["type", "pattern", "include_subdomains", "enabled", "v_a", "v_aaaa", "v_cname", "v_txt"];
      if (!patchKeys.some((key) => raw[key] !== undefined)) {
        return { ok: false, error: "Provide at least one rule field to update." };
      }

      let type: "ALLOW" | "BLOCK" | "REDIRECT" | undefined;
      if (raw.type !== undefined) {
        const typeRes = validateRuleTypeInput(raw.type);
        if (!typeRes.ok) return typeRes;
        type = typeRes.value;
      }

      let pattern: string | undefined;
      if (raw.pattern !== undefined) {
        const patRes = validateRulePatternInput(raw.pattern);
        if (!patRes.ok) return patRes;
        pattern = patRes.value;
      }

      if (raw.include_subdomains !== undefined && typeof raw.include_subdomains !== "boolean") {
        return { ok: false, error: "include_subdomains must be a boolean." };
      }
      if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        return { ok: false, error: "enabled must be a boolean." };
      }

      const checkTarget = (key: "v_a" | "v_aaaa" | "v_cname" | "v_txt") => {
        if (raw[key] === undefined || raw[key] === null) return { ok: true as const };
        return validateOptionalRuleTarget(raw[key], key);
      };
      for (const key of ["v_a", "v_aaaa", "v_cname", "v_txt"] as const) {
        const res = checkTarget(key);
        if (!res.ok) return res;
      }

      return {
        ok: true,
        value: {
          profileId,
          id: idRes.value,
          type,
          pattern,
          include_subdomains: raw.include_subdomains as boolean | undefined,
          enabled: raw.enabled as boolean | undefined,
          v_a: raw.v_a as string | null | undefined,
          v_aaaa: raw.v_aaaa as string | null | undefined,
          v_cname: raw.v_cname as string | null | undefined,
          v_txt: raw.v_txt as string | null | undefined,
        },
      };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const existingRules = await deps.getProfileRules(profileId, { redirectOn404: false });
      const existing = existingRules.find((r) => r.id === input.id);
      if (!existing) {
        throw new Error(`Rule #${input.id} not found on profile "${profileId}".`);
      }

      const nextType = input.type ?? existing.type;
      const vA = normalizeOptionalPatchTarget(input.v_a, existing.v_a, "v_a");
      if (!vA.ok) throw new Error(vA.error);
      const vAaaa = normalizeOptionalPatchTarget(input.v_aaaa, existing.v_aaaa, "v_aaaa");
      if (!vAaaa.ok) throw new Error(vAaaa.error);
      const vCname = normalizeOptionalPatchTarget(input.v_cname, existing.v_cname, "v_cname");
      if (!vCname.ok) throw new Error(vCname.error);
      const vTxt = normalizeOptionalPatchTarget(input.v_txt, existing.v_txt, "v_txt");
      if (!vTxt.ok) throw new Error(vTxt.error);

      if (nextType === "REDIRECT" && !vA.value && !vAaaa.value && !vCname.value && !vTxt.value) {
        throw new Error("REDIRECT rules require at least one target value (v_a, v_aaaa, v_cname, or v_txt).");
      }

      const mergedRule: Rule = {
        id: existing.id,
        type: nextType,
        pattern: input.pattern ?? existing.pattern,
        include_subdomains: input.include_subdomains ?? Boolean(existing.include_subdomains ?? false),
        enabled: input.enabled ?? (existing.enabled === undefined ? true : Boolean(existing.enabled)),
        ...(nextType === "REDIRECT"
          ? {
              v_a: vA.value,
              v_aaaa: vAaaa.value,
              v_cname: vCname.value,
              v_txt: vTxt.value,
            }
          : {}),
      };

      await deps.updateProfileRule(profileId, mergedRule, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "rules", profileId });
      return {
        updated: true,
        profileId,
        rule: projectRuleForOutput(mergedRule),
      };
    },
  });
}

/**
 * Builds the `dnsworker_toggle_rules_bulk` WebMCP tool.
 */
export function createToggleRulesBulkTool(deps: RulesToolDeps) {
  return defineWebMcpTool<ToggleRulesBulkInput>({
    name: "dnsworker_toggle_rules_bulk",
    description:
      "Enables or disables up to 50 custom rules by ID without deleting them (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        ruleIds: {
          type: "array",
          minItems: 1,
          maxItems: MAX_RULES_LIMIT,
          items: { type: "number", minimum: 1 },
        },
        enabled: { type: "boolean", description: "Target enabled state." },
      },
      required: ["ruleIds", "enabled"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `${input.enabled ? "Enable" : "Disable"} ${input.ruleIds.length} custom rule(s)` +
      ` (IDs: ${input.ruleIds.slice(0, 5).join(", ")}${input.ruleIds.length > 5 ? ", ..." : ""})` +
      (input.profileId ? ` on profile ${input.profileId}` : "") +
      "?",
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }
      const idsRes = parsePositiveIntArrayInput(raw.ruleIds, "ruleIds", MAX_RULES_LIMIT);
      if (!idsRes.ok) return idsRes;
      if (typeof raw.enabled !== "boolean") {
        return { ok: false, error: "enabled must be a boolean." };
      }
      return { ok: true, value: { profileId, ruleIds: idsRes.value, enabled: raw.enabled } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const result = await deps.toggleProfileRulesBulk(profileId, input.ruleIds, input.enabled, {
        redirectOn404: false,
      });
      emitWebMcpDataChanged({ scope: "rules", profileId });
      return {
        ...result,
        profileId,
      };
    },
  });
}

/**
 * Builds the `dnsworker_delete_rules` WebMCP tool.
 */
export function createDeleteRulesTool(deps: RulesToolDeps) {
  return defineWebMcpTool<DeleteRulesInput>({
    name: "dnsworker_delete_rules",
    description:
      "Permanently deletes one or more custom rules (up to 50) by ID from a Profile (requires destructive confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        ruleIds: {
          type: "array",
          minItems: 1,
          maxItems: MAX_RULES_LIMIT,
          items: { type: "number", minimum: 1 },
        },
      },
      required: ["ruleIds"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `Permanently delete ${input.ruleIds.length} custom rule(s)` +
      ` (IDs: ${input.ruleIds.slice(0, 5).join(", ")}${input.ruleIds.length > 5 ? ", ..." : ""})` +
      (input.profileId ? ` on profile ${input.profileId}` : "") +
      "?",
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }
      const idsRes = parsePositiveIntArrayInput(raw.ruleIds, "ruleIds", MAX_RULES_LIMIT);
      if (!idsRes.ok) return idsRes;
      return { ok: true, value: { profileId, ruleIds: idsRes.value } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const result = await deps.deleteProfileRulesBulk(profileId, input.ruleIds, {
        redirectOn404: false,
      });
      emitWebMcpDataChanged({ scope: "rules", profileId });
      return {
        ...result,
        profileId,
      };
    },
  });
}
