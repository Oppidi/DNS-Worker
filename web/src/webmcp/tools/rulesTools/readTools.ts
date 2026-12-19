/**
 * @file readTools.ts
 * @description Read-only WebMCP tool builder for listing custom DNS rules (`dnsworker_list_rules`).
 */

import { boundResultList, wrapUntrustedData } from "../../sanitize";
import { defineWebMcpTool } from "../../types";
import {
  parsePositiveIntInput,
  resolveProfileIdInput,
  validateRuleTypeInput,
} from "../validation";
import { projectRuleForOutput } from "./helpers";
import { MAX_RULES_LIMIT, type ListRulesInput, type RulesToolDeps } from "./types";

/**
 * Builds the `dnsworker_list_rules` WebMCP tool.
 */
export function createListRulesTool(deps: RulesToolDeps) {
  return defineWebMcpTool<ListRulesInput>({
    name: "dnsworker_list_rules",
    description:
      "Lists custom ALLOW, BLOCK, and REDIRECT rules configured for a DNS Worker Profile with optional filters.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string", description: "Optional Profile ID; defaults to active Profile." },
        type: { type: "string", enum: ["ALLOW", "BLOCK", "REDIRECT"], description: "Optional rule type filter." },
        enabled: { type: "boolean", description: "Optional enabled state filter." },
        search: { type: "string", description: "Optional substring filter matching domain pattern or redirect value." },
        limit: { type: "number", minimum: 1, maximum: MAX_RULES_LIMIT, description: "Max rules to return (default 50)." },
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

      let typeFilter: "ALLOW" | "BLOCK" | "REDIRECT" | undefined;
      if (raw.type !== undefined) {
        const typeRes = validateRuleTypeInput(raw.type);
        if (!typeRes.ok) return typeRes;
        typeFilter = typeRes.value;
      }

      if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        return { ok: false, error: "enabled filter must be a boolean." };
      }

      let search: string | undefined;
      if (raw.search !== undefined) {
        if (typeof raw.search !== "string" || raw.search.length > 200) {
          return { ok: false, error: "search must be a string up to 200 characters." };
        }
        const cleaned = raw.search.trim().toLowerCase();
        if (cleaned) search = cleaned;
      }

      let limit = MAX_RULES_LIMIT;
      if (raw.limit !== undefined) {
        const limRes = parsePositiveIntInput(raw.limit, "limit");
        if (!limRes.ok) return limRes;
        if (limRes.value > MAX_RULES_LIMIT) {
          return { ok: false, error: `limit cannot exceed ${MAX_RULES_LIMIT}.` };
        }
        limit = limRes.value;
      }

      return { ok: true, value: { profileId, type: typeFilter, enabled: raw.enabled, search, limit } };
    },
    execute: async (input, { runtimeState }) => {
      const pidRes = resolveProfileIdInput(input.profileId, runtimeState.activeProfileId);
      if (!pidRes.ok) throw new Error(pidRes.error);
      const profileId = pidRes.value;

      const allRules = await deps.getProfileRules(profileId, { redirectOn404: false });
      const filtered = allRules.filter((rule) => {
        if (input.type && rule.type !== input.type) return false;
        const isEnabled = rule.enabled === undefined ? true : Boolean(rule.enabled);
        if (input.enabled !== undefined && isEnabled !== input.enabled) return false;
        if (input.search) {
          const haystacks = [rule.pattern, rule.v_a, rule.v_aaaa, rule.v_cname, rule.v_txt]
            .filter((val): val is string => typeof val === "string")
            .map((val) => val.toLowerCase());
          if (!haystacks.some((val) => val.includes(input.search as string))) {
            return false;
          }
        }
        return true;
      });

      const bounded = boundResultList(filtered, input.limit ?? MAX_RULES_LIMIT);
      return wrapUntrustedData("custom_rules", {
        profileId,
        totalConfigured: allRules.length,
        totalMatching: filtered.length,
        returnedCount: bounded.items.length,
        truncated: bounded.truncated,
        rules: bounded.items.map(projectRuleForOutput),
      });
    },
  });
}
