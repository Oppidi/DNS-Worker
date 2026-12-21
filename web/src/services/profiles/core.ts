import type { GlobalProfileSettings, Profile } from "../types";
import {
  profileAccessPointsCache,
  profileDetailsCache,
  profileFetch,
  type ProfileFetchOptions,
} from "./client";

export async function getProfiles(options?: ProfileFetchOptions): Promise<Profile[]> {
  const res = await profileFetch("/api/profiles", { signal: options?.signal }, options?.redirectOn404 ?? true);
  if (!res.ok) throw new Error(`Failed to fetch profiles (${res.status})`);
  return res.json();
}

export async function getProfileDetails(profileId: string, options?: ProfileFetchOptions): Promise<Profile> {
  if (options?.redirectOn404 === false) {
    const res = await profileFetch(`/api/profiles/${profileId}`, { signal: options.signal }, false);
    if (!res.ok) throw new Error(`Failed to fetch profile details (${res.status})`);
    return res.json();
  }
  return profileDetailsCache.getOrFetch(profileId, async () => {
    const res = await profileFetch(`/api/profiles/${profileId}`, { signal: options?.signal });
    if (!res.ok) throw new Error("Failed to fetch profile details");
    return res.json();
  });
}

export async function createProfile(name: string): Promise<Profile> {
  const res = await profileFetch("/api/profiles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name })
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function deleteProfile(id: string): Promise<void> {
  const res = await profileFetch(`/api/profiles/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await res.text());
  profileDetailsCache.invalidate(id);
  profileAccessPointsCache.invalidate(id);
}

export async function updateProfileSettings(
  profileId: string,
  settings: GlobalProfileSettings,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}/settings`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  profileDetailsCache.invalidate(profileId);
}

export async function renameProfile(
  profileId: string,
  name: string,
  options?: ProfileFetchOptions
): Promise<void> {
  const res = await profileFetch(
    `/api/profiles/${profileId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      signal: options?.signal,
    },
    options?.redirectOn404 ?? true
  );
  if (!res.ok) throw new Error(await res.text());
  profileDetailsCache.invalidate(profileId);
}
