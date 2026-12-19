import type { LogEntry, TestResponse } from "../types";
import { profileFetch, type ProfileFetchOptions } from "./client";

export async function getProfileLogs(profileId: string, queryParams: string, options?: ProfileFetchOptions): Promise<LogEntry[]> {
  const query = queryParams.startsWith("?") ? queryParams.slice(1) : queryParams;
  const res = await profileFetch(
    `/api/profiles/${profileId}/logs?${query}`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Failed to fetch logs (${res.status})`);
  return res.json();
}

export async function exportProfileLogs(profileId: string, queryParams: string): Promise<any[]> {
  const query = queryParams.startsWith("?") ? queryParams.slice(1) : queryParams;
  const res = await profileFetch(`/api/profiles/${profileId}/logs/export?${query}`);
  if (!res.ok) throw new Error("Failed to export logs");
  return res.json();
}

export async function getProfileLogDetails(
  profileId: string,
  logId: number,
  timestamp?: number,
  options?: ProfileFetchOptions
): Promise<LogEntry> {
  const query = timestamp !== undefined ? `?timestamp=${timestamp}` : "";
  const res = await profileFetch(
    `/api/profiles/${profileId}/logs/${logId}${query}`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Failed to fetch log details (${res.status})`);
  return res.json();
}

export async function clearProfileLogs(profileId: string): Promise<void> {
  const res = await profileFetch(`/api/profiles/${profileId}/logs`, {
    method: "DELETE"
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function getProfileAnalytics(profileId: string, type: string, queryParams: string, options?: ProfileFetchOptions): Promise<any> {
  const query = queryParams.startsWith("?") ? queryParams.slice(1) : queryParams;
  const path = type ? `/${type}` : "";
  const res = await profileFetch(
    `/api/profiles/${profileId}/analytics${path}?${query}`,
    { signal: options?.signal },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Failed to fetch analytics${type ? ` for ${type}` : ""} (${res.status})`);
  return res.json();
}

export async function testResolution(
  profileId: string,
  payload: { domain: string; type: string },
  options?: ProfileFetchOptions
): Promise<TestResponse> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/test`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(`Resolution test failed (${res.status})`);
  return res.json();
}
