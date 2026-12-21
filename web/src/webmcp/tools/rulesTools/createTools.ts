/**
 * @file createTools.ts
 * @description Write WebMCP tool builders for creating custom DNS rules (`dnsworker_add_rule`, `dnsworker_add_rules_bulk`).
 */

import { emitWebMcpDataChanged } from "../../events";
import { sanitizeUntrustedString } from "../../sanitize";
import { defineWebMcpTool } from "../../types";
import { resolveProfileIdInput } from "../validation";
import { parseRuleDraft } from "./helpers";
import {
  MAX_RULES_LIMIT,
  type AddRuleInput,
  type AddRulesBulkInput,
  type RuleDraftPayload,
  type RulesToolDeps,
} from "./types";

/**
 * Builds the `dnsworker_add_rule` WebMCP tool.
 */
export function createAddRuleTool(deps: RulesToolDeps) {
  return defineWebMcpTool<AddRuleInput>({
    name: "dnsworker_add_rule",
    description:
      "Adds a single custom ALLOW, BLOCK, or REDIRECT rule to a DNS Worker Profile (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        type: { type: "string", enum: ["ALLOW", "BLOCK", "REDIRECT"], description: "Rule action type." },
        pattern: { type: "string", description: "Domain or wildcard pattern (e.g., ads.example.com or *.example.com)." },
        include_subdomains: { type: "boolean", description: "Whether subdomains match this rule (default true)." },
        enabled: { type: "boolean", description: "Initial enabled state (default true)." },
        v_a: { type: "string", description: "Optional IPv4 target for REDIRECT rules." },
        v_aaaa: { type: "string", description: "Optional IPv6 target for REDIRECT rules." },
        v_cname: { type: "string", description: "Optional CNAME target for REDIRECT rules." },
        v_txt: { type: "string", description: "Optional TXT payload for REDIRECT rules." },
      },
      required: ["type", "pattern"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) =>
      `Add custom ${input.rule.type} rule for "${sanitizeUntrustedString(input.rule.pattern, 128)}"` +
      ` (subdomains: ${input.rule.include_subdomains ? "yes" : "no"})` +
      (input.profileId ? ` on profile ${input.profileId}` : "") +
      "?",
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }
      const parsed = parseRuleDraft(raw);
      if (!parsed.ok) return parsed;
      return { ok: true, value: { profileId, rule: parsed.value } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      await deps.addProfileRule(profileId, input.rule, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "rules", profileId });
      return {
        added: true,
        profileId,
        rule: input.rule,
      };
    },
  });
}

/**
 * Builds the `dnsworker_add_rules_bulk` WebMCP tool.
 */
export function createAddRulesBulkTool(deps: RulesToolDeps) {
  return defineWebMcpTool<AddRulesBulkInput>({
    name: "dnsworker_add_rules_bulk",
    description:
      "Adds up to 50 custom DNS rules in one atomic batch for a Profile (requires human confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        rules: {
          type: "array",
          minItems: 1,
          maxItems: MAX_RULES_LIMIT,
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["ALLOW", "BLOCK", "REDIRECT"] },
              pattern: { type: "string" },
              include_subdomains: { type: "boolean" },
              enabled: { type: "boolean" },
              v_a: { type: "string" },
              v_aaaa: { type: "string" },
              v_cname: { type: "string" },
              v_txt: { type: "string" },
            },
            required: ["type", "pattern"],
            additionalProperties: false,
          },
        },
      },
      required: ["rules"],
      additionalProperties: false,
    },
    policy: {
      access: "write",
      requiresAuth: true,
      requiresUnlocked: true,
    },
    confirmDescription: (input) => {
      const preview = input.rules
        .slice(0, 3)
        .map((r) => `${r.type}:${sanitizeUntrustedString(r.pattern, 64)}`)
        .join(", ");
      const suffix = input.rules.length > 3 ? ` (+${input.rules.length - 3} more)` : "";
      return `Add ${input.rules.length} custom rule(s) [${preview}${suffix}]` +
        (input.profileId ? ` on profile ${input.profileId}` : "") +
        "?";
    },
    validateInput: (raw) => {
      let profileId: string | undefined;
      if (raw.profileId !== undefined && raw.profileId !== "") {
        const res = resolveProfileIdInput(raw.profileId, null);
        if (!res.ok) return res;
        profileId = res.value;
      }
      if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
        return { ok: false, error: "rules must be a non-empty array." };
      }
      if (raw.rules.length > MAX_RULES_LIMIT) {
        return { ok: false, error: `rules batch supports at most ${MAX_RULES_LIMIT} items.` };
      }
      const normalizedRules: RuleDraftPayload[] = [];
      for (let i = 0; i < raw.rules.length; i++) {
        const parsed = parseRuleDraft(raw.rules[i], `rules[${i}].`);
        if (!parsed.ok) return parsed;
        normalizedRules.push(parsed.value);
      }
      return { ok: true, value: { profileId, rules: normalizedRules } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const res = await deps.addProfileRulesBulk(profileId, input.rules, { redirectOn404: false });
      emitWebMcpDataChanged({ scope: "rules", profileId });
      return {
        added: true,
        profileId,
        count: res.count,
      };
    },
  });
}
