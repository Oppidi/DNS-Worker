/**
 * @file types.ts
 * @description Shared types and timing/capacity constants for TLS 1.3 ECH acceptance probing.
 */

/**
 * Callback signature for overriding TLS ECH probing in unit tests or custom runtimes.
 */
export type EchAcceptanceProbeFn = (
  targetIp: string,
  innerHostname: string,
  frontingDomain: string
) => Promise<boolean | null>;

/**
 * Cached domain-level ECH acceptance decision with expiration timestamp in milliseconds.
 */
export interface CachedEchSupportEntry {
  supported: boolean | null;
  expiresAtMs: number;
}

/**
 * Parsed draft-13 ECH configuration fields required to construct an outer ClientHello probe.
 */
export interface ParsedEchProbeConfig {
  echConfig: Uint8Array;
  configId: number;
  pk: Uint8Array;
  publicName: string;
}

/**
 * Result returned from a single TLS 1.3 ECH handshake probe attempt.
 */
export interface SingleProbeOutcome {
  accepted: boolean;
  retryConfigBase64?: string;
}

export const ECH_ACCEPT_TTL_MS = 6 * 3600 * 1000;
export const ECH_ERROR_COOLDOWN_MS = 60 * 1000;
export const ECH_PROBE_TIMEOUT_MS = 1500;
export const MAX_PROBE_CACHE_SIZE = 2048;
