/**
 * @file helpers.ts
 * @description Validation, normalization, and output projection helpers for custom DNS rule WebMCP tools.
 */

import type { Rule } from "../../../services";
import { sanitizeUntrustedString } from "../../sanitize";
import {
  validateOptionalRuleTarget,
  validateRulePatternInput,
  validateRuleTypeInput,
} from "../validation";
import type { RuleDraftPayload } from "./types";

export function parseRuleDraft(
  raw: unknown,
  labelPrefix: string = ""
): { ok: true; value: RuleDraftPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `${labelPrefix}rule must be an object.` };
  }
  const obj = raw as Record<string, unknown>;
  const typeRes = validateRuleTypeInput(obj.type);
  if (!typeRes.ok) {
    return { ok: false, error: `${labelPrefix}${typeRes.error}` };
  }
  const patternRes = validateRulePatternInput(obj.pattern);
  if (!patternRes.ok) {
    return { ok: false, error: `${labelPrefix}${patternRes.error}` };
  }
  if (obj.include_subdomains !== undefined && typeof obj.include_subdomains !== "boolean") {
    return { ok: false, error: `${labelPrefix}include_subdomains must be a boolean.` };
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    return { ok: false, error: `${labelPrefix}enabled must be a boolean.` };
  }

  const vA = validateOptionalRuleTarget(obj.v_a, `${labelPrefix}v_a`);
  if (!vA.ok) return vA;
  const vAaaa = validateOptionalRuleTarget(obj.v_aaaa, `${labelPrefix}v_aaaa`);
  if (!vAaaa.ok) return vAaaa;
  const vCname = validateOptionalRuleTarget(obj.v_cname, `${labelPrefix}v_cname`);
  if (!vCname.ok) return vCname;
  const vTxt = validateOptionalRuleTarget(obj.v_txt, `${labelPrefix}v_txt`);
  if (!vTxt.ok) return vTxt;

  if (typeRes.value === "REDIRECT" && !vA.value && !vAaaa.value && !vCname.value && !vTxt.value) {
    return {
      ok: false,
      error: `${labelPrefix}REDIRECT rule requires at least one target field (v_a, v_aaaa, v_cname, or v_txt).`,
    };
  }

  const draft: RuleDraftPayload = {
    type: typeRes.value,
    pattern: patternRes.value,
    include_subdomains: obj.include_subdomains ?? true,
    enabled: obj.enabled ?? true,
  };
  if (typeRes.value === "REDIRECT") {
    if (vA.value !== undefined) draft.v_a = vA.value;
    if (vAaaa.value !== undefined) draft.v_aaaa = vAaaa.value;
    if (vCname.value !== undefined) draft.v_cname = vCname.value;
    if (vTxt.value !== undefined) draft.v_txt = vTxt.value;
  }

  return { ok: true, value: draft };
}

export function projectRuleForOutput(rule: Rule): Record<string, unknown> {
  return {
    id: rule.id,
    type: rule.type,
    pattern: sanitizeUntrustedString(rule.pattern, 255),
    include_subdomains: Boolean(rule.include_subdomains ?? false),
    enabled: rule.enabled === undefined ? true : Boolean(rule.enabled),
    v_a: rule.v_a ? sanitizeUntrustedString(rule.v_a, 255) : undefined,
    v_aaaa: rule.v_aaaa ? sanitizeUntrustedString(rule.v_aaaa, 255) : undefined,
    v_cname: rule.v_cname ? sanitizeUntrustedString(rule.v_cname, 255) : undefined,
    v_txt: rule.v_txt ? sanitizeUntrustedString(rule.v_txt, 255) : undefined,
    created_at: typeof rule.created_at === "number" ? rule.created_at : undefined,
  };
}

export function normalizeOptionalPatchTarget(
  raw: unknown,
  existingValue: string | undefined,
  fieldName: string
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: existingValue };
  }
  if (raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  return validateOptionalRuleTarget(raw, fieldName);
}
