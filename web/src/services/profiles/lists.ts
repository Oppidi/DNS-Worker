import type { FilterList } from "../types";
import { profileFetch, type ProfileFetchOptions } from "./client";

export async function getProfileLists(profileId: string, options?: ProfileFetchOptions): Promise<FilterList[]> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Failed to fetch lists (${res.status})`);
  return res.json();
}

/** Result of testing one domain against a single external list's bloom filter. */
export interface ListCheckResult {
  domain: string;
  blocked: boolean;
  whitelisted?: boolean;
  /** The entry that matched: the domain itself, or a parent when a wildcard higher up matched. */
  matchedEntry?: string | null;
  /** False when the list has not finished syncing, so no filter exists yet. */
  synced: boolean;
  /** Configured bloom false-positive rate, so the UI can qualify a match. */
  falsePositiveRate?: number;
  /** Whether the list is currently active. A disabled list still has a bloom. */
  enabled?: boolean;
}

/**
 * Asks whether a list blocks a domain. External lists are stored only as bloom
 * filters, so their entries cannot be listed or substring-searched - but
 * membership is answerable in microseconds, which is what the UI needs.
 */
export async function checkDomainAgainstList(
  profileId: string,
  listId: number,
  domain: string,
  options?: ProfileFetchOptions
): Promise<ListCheckResult> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists/${listId}/check?domain=${encodeURIComponent(domain)}`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/**
 * Enables or disables an external list without deleting it. Disabled lists are
 * skipped by the sync orchestrator and excluded when the merged profile bloom
 * is rebuilt, so the subscription and its sync history are preserved.
 */
export async function toggleProfileList(
  profileId: string,
  listId: number,
  enabled: boolean,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists/${listId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}

/**
 * Retains a system-distributed list as a user-level list, removing the system tag
 * so that subsequent administrator revocations will not remove it.
 */
export async function keepProfileList(profileId: string, listId: number): Promise<{ success: boolean; id: number; is_system: number }> {
  const res = await profileFetch(`/api/profiles/${profileId}/lists/${listId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "keep" })
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function addCustomProfileList(
  profileId: string,
  url: string,
  options?: ProfileFetchOptions
): Promise<{ id?: number }> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  try {
    return await res.json();
  } catch {
    return {};
  }
}

export async function addProfileListsBulk(
  profileId: string,
  urls: (string | { url: string; enabled?: boolean | number })[]
): Promise<{ count: number }> {
  const res = await profileFetch(`/api/profiles/${profileId}/lists`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(urls)
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function deleteCustomProfileList(profileId: string, listId: number): Promise<void> {
  const res = await profileFetch(`/api/profiles/${profileId}/lists`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: listId })
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function syncProfileLists(profileId: string, options?: ProfileFetchOptions): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists/sync`,
    {
      method: "POST",
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}

export interface SyncProgress {
  syncing: boolean;
  type?: "all" | "single" | "next" | "rebuild";
  listId?: number;
  stage: "preparing" | "fetching" | "combining" | "done";
  current: number;
  total: number;
  percent: number;
}

export async function getProfileSyncStatus(
  profileId: string,
  options?: ProfileFetchOptions
): Promise<SyncProgress> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists/sync-status`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function syncSingleProfileList(
  profileId: string,
  listId: number,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/lists/${listId}/sync`,
    {
      method: "POST",
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
}
