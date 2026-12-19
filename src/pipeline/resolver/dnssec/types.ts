import type { DnssecValidationStatus } from "../../../utils/dns";

/**
 * Official IANA Root Zone (`.`) Trust Anchors (from `root-anchors.xml`).
 * Includes KSK-2017 (20326) and KSK-2024 (38696).
 */
export const ROOT_TRUST_ANCHORS: ReadonlyArray<{
  keyTag: number;
  algorithm: number;
  digestType: number;
  digestHex: string;
}> = [
  {
    keyTag: 20326,
    algorithm: 8,
    digestType: 2,
    digestHex: "e06d44b80b8f1d39a95c0b0d7c65d08458e880409bbc683457104237c7f8ec8d",
  },
  {
    keyTag: 38696,
    algorithm: 8,
    digestType: 2,
    digestHex: "683d2d0acb8c9b712a1948b27f741219298d0a450d612c483af444a4c0fb2b16",
  },
];

export const RR_TYPE_DS = 43;
export const RR_TYPE_RRSIG = 46;
export const RR_TYPE_NSEC = 47;
export const RR_TYPE_DNSKEY = 48;
export const RR_TYPE_NSEC3 = 50;
export const RR_TYPE_SOA = 6;
export const RR_TYPE_OPT = 41;

export const DNSKEY_FLAG_ZONE_KEY = 0x0100;
export const DNSKEY_FLAG_REVOKE = 0x0080;

/** Allowed clock skew in seconds for RRSIG inception/expiration checks. */
export const RRSIG_CLOCK_SKEW_SEC = 300;
export const MAX_ZONE_CACHE_ENTRIES = 512;
export const MIN_ZONE_CACHE_TTL_SEC = 30;
export const MAX_ZONE_CACHE_TTL_SEC = 3600;
export const MAX_CHAIN_LABELS = 10;

export interface DnskeyRecord {
  flags: number;
  protocol: number;
  algorithm: number;
  publicKey: Uint8Array;
  keyTag: number;
  rawRdata: Uint8Array;
  ttl: number;
}

export interface DsRecord {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digestHex: string;
  ttl: number;
}

export interface RrsigRecord {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature: Uint8Array;
  rrsigPrefixWithoutSig: Uint8Array;
}

export interface DnssecValidationResult {
  status: DnssecValidationStatus;
  reason?: string;
}

export type DnsWireQueryFn = (queryRaw: Uint8Array) => Promise<Uint8Array>;

export interface ZoneTrustCacheEntry {
  status: "SECURE" | "INSECURE" | "BOGUS";
  dnskeys: DnskeyRecord[];
  reason?: string;
  expiresAtMs: number;
}
