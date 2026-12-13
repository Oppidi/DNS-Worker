import { OverlayToaster } from "@blueprintjs/core";

/** Normalized inbound DNS transport protocol label recorded on resolution logs. */
export type DnsRequestProtocol = "DoH" | "DoH3" | "DoT" | "DoQ" | "Classic";

export interface LogEntry {
  id: number;
  timestamp: number;
  domain: string;
  record_type: string;
  protocol?: DnsRequestProtocol | string | null;
  action: "PASS" | "BLOCK" | "REDIRECT" | "FAIL";
  reason?: string;
  client_ip: string;
  geo_country?: string;
  answer?: string;
  dest_geoip?: string; // JSON string
  ecs?: string;
  profile_name?: string;
  access_point_id?: string;
  access_point_name?: string;
  upstream?: string;
  upstream_protocol?: DnsRequestProtocol | string | null;
  latency?: number;
  ttl?: number | null;
  dest_country_code?: string | null;
  dest_country?: string | null;
  dest_isp?: string | null;
  encrypt_version?: number;
  kem_key_id?: string | null;
  kem_ct?: string | null;
  encrypted_payload?: string | null;
}

export interface LogsViewProps {
  profileId: string;
  onQuickAction?: (
    domain: string,
    type: "ALLOW" | "BLOCK" | "REDIRECT",
    recordType?: string
  ) => void;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

export type PresetTimeRange = "10m" | "1h" | "24h" | "7d" | "30d";

export type TimeRange = PresetTimeRange | "custom";
