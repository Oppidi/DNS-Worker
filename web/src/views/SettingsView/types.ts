import { OverlayToaster } from "@blueprintjs/core";
import React from "react";
import type { UserInfo } from "../../types/auth";

export interface TtlOverrideRule {
  enabled: boolean;
  ttl: number;
}

export interface TtlOverrideSettings {
  pass?: TtlOverrideRule;
  redirect?: TtlOverrideRule;
  block?: TtlOverrideRule;
}

export interface PauseFilteringSettings {
  enabled: boolean;
  duration_seconds: number;
  expires_at: number;
}

export interface ProfileSettings {
  upstream: string[]; // DoH URLs or Classic DNS
  ecs: {
    enabled: boolean;
    use_client_ip: boolean;
    ipv4_cidr?: string;
    ipv6_cidr?: string;
  };
  log_retention_days: number;
  skip_log_on_pass?: boolean;
  default_policy: "ALLOW" | "BLOCK";
  block_mode?: "NULL_IP" | "NXDOMAIN" | "NODATA" | "CUSTOM_IP";
  custom_block_ipv4?: string;
  custom_block_ipv6?: string;
  best_effort_ech?: {
    enabled: boolean;
    fronting_domain?: string;
    skip_existing?: boolean;
  };
  ttl_override?: TtlOverrideSettings;
  pause_filtering?: PauseFilteringSettings;
}

export interface Profile {
  id: string; // 6-char ID
  profile_key?: string;
  owner_id: string;
  name: string;
  settings: string; // JSON string of ProfileSettings
  created_at: number;
  updated_at: number;
}

export interface SettingsViewProps {
  profileId: string;
  toasterRef?: React.RefObject<OverlayToaster | null>;
  currentUser: UserInfo | null;
  onSavingChange?: (saving: boolean) => void;
}

export interface ResolutionResult {
  answer: any;
  ttl: number;
  action: "PASS" | "BLOCK" | "REDIRECT" | "FAIL";
  reason?: string;
  latency?: number;
  timings?: Record<string, number>;
  diagnostics?: {
    upstream_url: string;
    method: string;
    status: number;
    status_text?: string;
    error_detail?: string;
    response_body?: string;
    cf_ray?: string;
    response_text?: string;
    sent_dns_param?: string;
  };
}

export interface TestResponse extends ResolutionResult {
  client_ip: string;
  geo_country: string;
  answers: { type: string; data: string; ttl: number }[];
}
