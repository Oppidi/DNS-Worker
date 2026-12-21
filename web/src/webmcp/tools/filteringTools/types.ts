/**
 * @file types.ts
 * @description Shared types, dependency interfaces, and constants for filtering WebMCP tools.
 */

import type { FilterList, ProfileFetchOptions, SyncProgress, UserList } from "../../../services";

export const MAX_LISTS_LIMIT = 50;

export interface PresetFilterItem {
  label?: string;
  name?: string;
  url?: string;
  description?: string;
  category?: string;
}

export interface FilteringToolDeps {
  getProfileLists: (profileId: string, options?: ProfileFetchOptions) => Promise<FilterList[]>;
  getProfileSyncStatus: (profileId: string, options?: ProfileFetchOptions) => Promise<SyncProgress>;
  toggleProfileList: (
    profileId: string,
    listId: number,
    enabled: boolean,
    options?: ProfileFetchOptions
  ) => Promise<void>;
  addCustomProfileList: (
    profileId: string,
    url: string,
    options?: ProfileFetchOptions
  ) => Promise<{ id?: number }>;
  syncProfileLists: (profileId: string, options?: ProfileFetchOptions) => Promise<void>;
  syncSingleProfileList: (
    profileId: string,
    listId: number,
    options?: ProfileFetchOptions
  ) => Promise<void>;
  getUserLists: () => Promise<UserList[]>;
  addUserList: (url: string) => Promise<{ id?: number; list?: Pick<UserList, "id"> }>;
  toggleUserList: (id: number, enabled: boolean) => Promise<void>;
  getPresetFilters: () => Promise<PresetFilterItem[]>;
}

export interface ListSubscriptionsInput extends Record<string, unknown> {
  profileId?: string;
  scope?: "all" | "profile" | "user" | "system";
  enabledOnly?: boolean;
  limit?: number;
}

export interface ListPresetFiltersInput extends Record<string, unknown> {
  limit?: number;
}

export interface GetSyncStatusInput extends Record<string, unknown> {
  profileId?: string;
}

export interface ToggleFilterListInput extends Record<string, unknown> {
  scope: "profile" | "user";
  profileId?: string;
  listId: number;
  enabled: boolean;
}

export interface SubscribeFilterListInput extends Record<string, unknown> {
  scope: "profile" | "user";
  profileId?: string;
  url: string;
}

export interface SyncFilterListsInput extends Record<string, unknown> {
  profileId?: string;
  listId?: number;
}
