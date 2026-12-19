/**
 * @file cache.ts
 * @description Domain probe caching, in-flight deduplication, test override hooks, and retry-config orchestration.
 */

import { buildCloudflareEchConfig } from "../codec";
import { refreshActiveCfEchConfigIfStale, setActiveCfEchConfig } from "../sync";
import { isForcePqcEnabled } from "../../tlsConfig";
import { probeEchHandshakeOnce } from "./handshake";
import {
  ECH_ACCEPT_TTL_MS,
  ECH_ERROR_COOLDOWN_MS,
  ECH_PROBE_TIMEOUT_MS,
  MAX_PROBE_CACHE_SIZE,
  type CachedEchSupportEntry,
  type EchAcceptanceProbeFn,
} from "./types";

const echSupportCache = new Map<string, CachedEchSupportEntry>();
const inFlightProbes = new Map<string, Promise<boolean | null>>();
let probeOverride: EchAcceptanceProbeFn | null = null;

/**
 * Checks whether a hostname belongs to RFC 2606 / local reserved suffixes that must not
 * trigger live Internet TLS probes during synthetic tests or local resolution.
 *
 * @param hostname - Hostname to test.
 * @returns `true` if the hostname is a reserved test or local domain.
 */
export function isReservedTestDomain(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  const reservedRoots = [
    "example",
    "example.com",
    "example.net",
    "example.org",
    "test",
    "invalid",
    "localhost",
    "local",
  ];
  return reservedRoots.some((root) => normalized === root || normalized.endsWith(`.${root}`));
}

/**
 * Installs a custom ECH acceptance probe hook (intended for deterministic unit tests).
 * Pass `null` to restore default live probing.
 *
 * @param fn - Custom probe callback or `null`.
 */
export function setEchAcceptanceProbeOverride(fn: EchAcceptanceProbeFn | null): void {
  probeOverride = fn;
}

/**
 * Clears all cached ECH domain acceptance decisions (useful for tests or manual cache flushes).
 */
export function clearEchSupportCache(): void {
  echSupportCache.clear();
  inFlightProbes.clear();
}

function writeProbeCache(domain: string, supported: boolean | null): void {
  if (echSupportCache.size >= MAX_PROBE_CACHE_SIZE) {
    const oldestKey = echSupportCache.keys().next().value;
    if (oldestKey !== undefined) {
      echSupportCache.delete(oldestKey);
    }
  }
  const ttlMs = supported === null ? ECH_ERROR_COOLDOWN_MS : ECH_ACCEPT_TTL_MS;
  echSupportCache.set(domain, {
    supported,
    expiresAtMs: Date.now() + ttlMs,
  });
}

/**
 * Verifies whether a Cloudflare-proxied domain whose upstream HTTPS/SVCB record omits `ech=`
 * actually accepts ECH at Cloudflare's edge (`targetIp:443`). Caches outcomes in memory to avoid
 * repeated probes and automatically rotates the cached Cloudflare ECH key if `retry_configs` is returned.
 *
 * @param domain - Target query domain name.
 * @param targetIp - Cloudflare edge IPv4/IPv6 resolved for `domain`.
 * @param frontingDomain - Configured ECH outer SNI fronting domain.
 * @param forcePqc - Optional override for whether strict PQC mode disables raw TLS probes.
 * @returns `true` if ECH is accepted, `false` if rejected (`ERR_ECH_NOT_NEGOTIATED` risk), or `null` if probe was inconclusive.
 */
export async function verifyCloudflareDomainEchSupport(
  domain: string,
  targetIp: string,
  frontingDomain: string,
  forcePqc: boolean = isForcePqcEnabled()
): Promise<boolean | null> {
  const normalized = domain.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized || !targetIp) return null;

  if (probeOverride) {
    return probeOverride(targetIp, normalized, frontingDomain);
  }

  if (forcePqc) {
    return null;
  }

  if (isReservedTestDomain(normalized)) {
    return true;
  }

  const cached = echSupportCache.get(normalized);
  if (cached && Date.now() < cached.expiresAtMs) {
    return cached.supported;
  }

  const pending = inFlightProbes.get(normalized);
  if (pending) {
    return pending;
  }

  const task = (async (): Promise<boolean | null> => {
    try {
      await refreshActiveCfEchConfigIfStale();
      const initialConfig = buildCloudflareEchConfig(frontingDomain);
      const firstTry = await probeEchHandshakeOnce(targetIp, normalized, initialConfig, ECH_PROBE_TIMEOUT_MS, forcePqc);

      if (!firstTry) {
        writeProbeCache(normalized, null);
        return null;
      }

      if (firstTry.accepted) {
        writeProbeCache(normalized, true);
        return true;
      }

      // If Cloudflare rejected due to rotated HPKE key and returned retry_configs, update and verify once
      if (firstTry.retryConfigBase64) {
        setActiveCfEchConfig(firstTry.retryConfigBase64);
        const refreshedConfig = buildCloudflareEchConfig(frontingDomain, firstTry.retryConfigBase64);
        const secondTry = await probeEchHandshakeOnce(targetIp, normalized, refreshedConfig, ECH_PROBE_TIMEOUT_MS, forcePqc);
        if (secondTry) {
          writeProbeCache(normalized, secondTry.accepted);
          return secondTry.accepted;
        }
      }

      writeProbeCache(normalized, false);
      return false;
    } catch {
      writeProbeCache(normalized, null);
      return null;
    } finally {
      inFlightProbes.delete(normalized);
    }
  })();

  inFlightProbes.set(normalized, task);
  return task;
}
