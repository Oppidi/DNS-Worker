/**
 * @file projections.ts
 * @description Sanitized output projection helpers for filter list records.
 */

import type { FilterList, UserList } from "../../../services";
import { sanitizeUntrustedString } from "../../sanitize";

export function projectProfileFilterList(list: FilterList): Record<string, unknown> {
  return {
    id: list.id,
    url: sanitizeUntrustedString(list.url, 512),
    enabled: Boolean(list.enabled),
    scope: list.scope ?? "profile",
    scopes: list.scopes,
    is_system: Boolean(list.is_system),
    user_list_id: list.user_list_id,
    last_synced_at: list.last_synced_at ?? null,
    sync_error: list.sync_error ? sanitizeUntrustedString(list.sync_error, 256) : null,
    metadata: list.metadata ?? null,
  };
}

export function projectUserFilterList(list: UserList): Record<string, unknown> {
  return {
    id: list.id,
    url: sanitizeUntrustedString(list.url, 512),
    enabled: Boolean(list.enabled),
    scope: list.is_system ? "system" : "user",
    is_system: Boolean(list.is_system),
    created_at: list.created_at,
    last_synced_at: list.last_synced_at ?? null,
    sync_error: list.sync_error ? sanitizeUntrustedString(list.sync_error, 256) : null,
  };
}
