import type { Rule } from "../types";
import { profileFetch, type ProfileFetchOptions } from "./client";

export async function getProfileRules(profileId: string, options?: ProfileFetchOptions): Promise<Rule[]> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Failed to fetch rules (${res.status})`);
  return res.json();
}

export async function addProfileRule(
  profileId: string,
  rule: Omit<Rule, "id">,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rule),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}

export async function addProfileRulesBulk(
  profileId: string,
  rules: Omit<Rule, "id">[],
  options?: ProfileFetchOptions
): Promise<{ count: number }> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rules),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function updateProfileRule(
  profileId: string,
  rule: Rule,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rule),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}

export async function deleteProfileRule(
  profileId: string,
  ruleId: number,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: ruleId }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}

/**
 * Deletes multiple custom rules from a profile in a single batch API call.
 */
export async function deleteProfileRulesBulk(
  profileId: string,
  ruleIds: number[],
  options?: ProfileFetchOptions
): Promise<{ success: boolean; count: number }> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ruleIds }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/**
 * Enables or disables multiple custom rules in a single batch API call without deleting them.
 */
export async function toggleProfileRulesBulk(
  profileId: string,
  ruleIds: number[],
  enabled: boolean,
  options?: ProfileFetchOptions
): Promise<{ success: boolean; count: number; enabled: boolean }> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/rules`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ruleIds, enabled }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
