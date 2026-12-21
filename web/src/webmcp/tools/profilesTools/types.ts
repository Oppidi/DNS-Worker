/**
 * @file types.ts
 * @description Shared types, dependency interfaces, and validation constants
 * for the `profiles` WebMCP tool group.
 */

import type { GlobalProfileSettings, Profile, ProfileFetchOptions } from "../../../services";

export const BLOCK_MODES = new Set(["NULL_IP", "NXDOMAIN", "NODATA", "CUSTOM_IP"] as const);
export const DEFAULT_POLICIES = new Set(["ALLOW", "BLOCK"] as const);
export const MAX_PAUSE_SECONDS = 86_400;
export const MIN_PAUSE_SECONDS = 60;

export interface ProfilesToolDeps {
  getProfileDetails: (profileId: string, options?: ProfileFetchOptions) => Promise<Profile>;
  updateProfileSettings: (
    profileId: string,
    settings: GlobalProfileSettings,
    options?: ProfileFetchOptions
  ) => Promise<void>;
  renameProfile: (
    profileId: string,
    name: string,
    options?: ProfileFetchOptions
  ) => Promise<void>;
}

export interface GetProfileSettingsInput extends Record<string, unknown> {
  profileId?: string;
}

export interface UpdateProfileSettingsInput extends Record<string, unknown> {
  profileId?: string;
  name?: string;
  default_policy?: "ALLOW" | "BLOCK";
  block_mode?: "NULL_IP" | "NXDOMAIN" | "NODATA" | "CUSTOM_IP";
  custom_block_ipv4?: string;
  custom_block_ipv6?: string;
  log_retention_days?: number;
  skip_log_on_pass?: boolean;
  upstream?: string[];
  ecs_enabled?: boolean;
  ecs_use_client_ip?: boolean;
  best_effort_ech_enabled?: boolean;
  best_effort_ech_fronting_domain?: string;
  best_effort_ech_skip_existing?: boolean;
}

export interface TogglePauseFilteringInput extends Record<string, unknown> {
  profileId?: string;
  enabled: boolean;
  duration_seconds?: number;
}
