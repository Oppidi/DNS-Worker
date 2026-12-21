/**
 * @file types.ts
 * @description Shared constants, dependency interfaces, and tool input types for the Phase 2 `rules` WebMCP tool group.
 */

import type { ProfileFetchOptions, Rule } from "../../../services";

export const MAX_RULES_LIMIT = 50;

export interface RulesToolDeps {
  getProfileRules: (profileId: string, options?: ProfileFetchOptions) => Promise<Rule[]>;
  addProfileRule: (
    profileId: string,
    rule: Omit<Rule, "id">,
    options?: ProfileFetchOptions
  ) => Promise<void>;
  addProfileRulesBulk: (
    profileId: string,
    rules: Omit<Rule, "id">[],
    options?: ProfileFetchOptions
  ) => Promise<{ count: number }>;
  updateProfileRule: (
    profileId: string,
    rule: Rule,
    options?: ProfileFetchOptions
  ) => Promise<void>;
  toggleProfileRulesBulk: (
    profileId: string,
    ruleIds: number[],
    enabled: boolean,
    options?: ProfileFetchOptions
  ) => Promise<{ success: boolean; count: number; enabled: boolean }>;
  deleteProfileRulesBulk: (
    profileId: string,
    ruleIds: number[],
    options?: ProfileFetchOptions
  ) => Promise<{ success: boolean; count: number }>;
}

export interface ListRulesInput extends Record<string, unknown> {
  profileId?: string;
  type?: "ALLOW" | "BLOCK" | "REDIRECT";
  enabled?: boolean;
  search?: string;
  limit?: number;
}

export interface RuleDraftPayload {
  type: "ALLOW" | "BLOCK" | "REDIRECT";
  pattern: string;
  include_subdomains: boolean;
  enabled: boolean;
  v_a?: string;
  v_aaaa?: string;
  v_cname?: string;
  v_txt?: string;
}

export interface AddRuleInput extends Record<string, unknown> {
  profileId?: string;
  rule: RuleDraftPayload;
}

export interface AddRulesBulkInput extends Record<string, unknown> {
  profileId?: string;
  rules: RuleDraftPayload[];
}

export interface UpdateRuleInput extends Record<string, unknown> {
  profileId?: string;
  id: number;
  type?: "ALLOW" | "BLOCK" | "REDIRECT";
  pattern?: string;
  include_subdomains?: boolean;
  enabled?: boolean;
  v_a?: string | null;
  v_aaaa?: string | null;
  v_cname?: string | null;
  v_txt?: string | null;
}

export interface ToggleRulesBulkInput extends Record<string, unknown> {
  profileId?: string;
  ruleIds: number[];
  enabled: boolean;
}

export interface DeleteRulesInput extends Record<string, unknown> {
  profileId?: string;
  ruleIds: number[];
}
