import type { FilterList } from "./types";

/**
 * Merges duplicate user-level and system-level filter list entries sharing the same URL
 * into a single row annotated with combined scopes (e.g. ["user", "system"]).
 *
 * @param rawLists Raw filter list array returned from the profile API.
 * @returns Deduplicated user-level and system-level filter lists.
 */
export function mergeUserAndSystemLists(rawLists: FilterList[]): FilterList[] {
  const byUrl = new Map<string, FilterList>();
  for (const item of rawLists) {
    if (item.scope === "profile") continue;
    const itemScope: "user" | "system" = item.scope === "system" || item.is_system ? "system" : "user";
    const existing = byUrl.get(item.url);
    if (!existing) {
      byUrl.set(item.url, {
        ...item,
        scope: itemScope,
        scopes: [itemScope],
      });
    } else {
      const mergedScopes = new Set<"profile" | "user" | "system">([
        ...(existing.scopes || []),
        itemScope,
      ]);
      const orderedScopes: Array<"user" | "system"> = [];
      if (mergedScopes.has("user")) orderedScopes.push("user");
      if (mergedScopes.has("system")) orderedScopes.push("system");
      byUrl.set(item.url, {
        ...existing,
        enabled: existing.enabled || item.enabled,
        last_synced_at: existing.last_synced_at ?? item.last_synced_at,
        next_sync_at: existing.next_sync_at ?? item.next_sync_at,
        sync_error: existing.sync_error ?? item.sync_error,
        metadata: existing.metadata ?? item.metadata,
        scopes: orderedScopes,
      });
    }
  }
  return Array.from(byUrl.values());
}
