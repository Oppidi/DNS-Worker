import { Context, DNSQuery, ProfileSettings, ResolutionResult } from "../../types";
import { fetchGeoIP, resolveClientGeoCountry } from "../../utils/geoip";
import {
  buildDnsQueryVariantKey,
  computeDnsCacheKey,
  MAX_DNS_CACHE_TTL_SEC,
  setCachedDnsEntry
} from "../cache";
import { enqueueLog, hasProfileE2eeConfigured } from "../logBatcher";
import { UpstreamHttpError, ParsedDNSAnswerRecord } from "./types";

/**
 * Asynchronously enriches successful DNS resolution logs with GeoIP,
 * flushes the log entry into the log batcher, and caches the result in memory.
 *
 * @param request - Inbound HTTP Request.
 * @param query - The incoming DNS query.
 * @param context - Request context.
 * @param settings - Current profile settings.
 * @param action - Action status ('PASS').
 * @param effectiveReason - Resolution reason note.
 * @param parsedAnswers - Decoded DNS answer records.
 * @param answer - Raw wire-format DNS answer.
 * @param minTTL - Minimum TTL across answers (bounded between 10 and 3600 seconds).
 * @param rawUpstreamUrl - Upstream URL or stamp string.
 * @param ecs - Normalized ECS string if applied.
 */
export function recordSuccessAndCache(
  request: Request,
  query: DNSQuery,
  context: Context,
  settings: ProfileSettings,
  action: "PASS",
  effectiveReason: string | undefined,
  parsedAnswers: ParsedDNSAnswerRecord[],
  answer: Uint8Array,
  minTTL: number,
  rawUpstreamUrl: string,
  ecs?: string,
  upstreamProtocol?: string
): void {
  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";

  context.ctx.waitUntil(
    (async () => {
      try {
        const clientCountryPromise = resolveClientGeoCountry(request, clientIp);
        let firstIp = parsedAnswers.find(
          (a) => a.type === "A" || a.type === "AAAA"
        )?.data;
        if (!firstIp) {
          // HTTPS (Type 65) / SVCB (Type 64) records often carry ipv4hint / ipv6hint in RDATA
          const svcbAnswer = parsedAnswers.find(
            (a) => (a.type === "HTTPS" || a.type === "SVCB") && typeof a.data === "string"
          );
          if (svcbAnswer) {
            const hintMatch = svcbAnswer.data.match(/\b(?:ipv4hint|ipv6hint)=([^\s,]+)/);
            if (hintMatch?.[1]) {
              firstIp = hintMatch[1];
            }
          }
        }
        let destGeoJson = "";
        let destCountryCode: string | null = null;
        let destCountry: string | null = null;
        let destIsp: string | null = null;

        if (firstIp) {
          const geo = await fetchGeoIP(firstIp);
          if (geo) {
            destGeoJson = JSON.stringify(geo);
            destCountryCode = geo.country_code ? geo.country_code.toUpperCase() : null;
            destCountry = geo.country || null;
            destIsp = geo.isp || geo.org || (geo.as ? geo.as.replace(/^AS\d+\s+/, "") : null);
          }
        }

        const clientCountry = await clientCountryPromise;
        const latency = Date.now() - context.startTime;
        enqueueLog(
          {
            profile_id: context.profileId,
            access_point_id: context.accessPointId,
            timestamp: Math.floor(Date.now() / 1000),
            client_ip: clientIp,
            geo_country: clientCountry,
            domain: query.name,
            record_type: query.type,
            protocol: context.protocol ?? null,
            action,
            reason: effectiveReason,
            answer: parsedAnswers.map((a) => a.data).join(", "),
            dest_geoip: destGeoJson,
            dest_country_code: destCountryCode,
            dest_country: destCountry,
            dest_isp: destIsp,
            upstream: rawUpstreamUrl,
            upstream_protocol: upstreamProtocol ?? null,
            latency,
            ecs
          },
          settings,
          context.env,
          context.ctx
        );

        const rcode = answer.length >= 12 ? answer[3] & 0x0f : -1;
        const isZeroRetention = Number(settings.log_retention_days) === 0;
        const hasE2ee = await hasProfileE2eeConfigured(context.env.DB, context.profileId);

        // Zero-retention and E2EE profiles skip Worker in-memory DNS caching completely
        if (!isZeroRetention && !hasE2ee) {
          const maxCacheTtlSec = Math.max(
            1,
            Math.min(minTTL, MAX_DNS_CACHE_TTL_SEC)
          );
          const pauseExpiresMs =
            settings.pause_filtering?.enabled &&
            settings.pause_filtering?.expires_at &&
            settings.pause_filtering.expires_at > 0
              ? settings.pause_filtering.expires_at * 1000
              : Infinity;
          const cacheExpiresAt = Math.min(Date.now() + maxCacheTtlSec * 1000, pauseExpiresMs);

          if (answer.length >= 12 && cacheExpiresAt > Date.now() && (rcode === 0 || rcode === 3)) {
            const cacheVariant = buildDnsQueryVariantKey(request, query.raw);
            const cacheKey = await computeDnsCacheKey(context.profileId, query.name, query.type, cacheVariant);
            setCachedDnsEntry(cacheKey, {
              profileId: context.profileId,
              answer,
              ttl: maxCacheTtlSec,
              action,
              reason: effectiveReason,
              expiresAt: cacheExpiresAt
            });
          }
        }
      } catch {
        // Ignore non-critical background caching errors
      }
    })()
  );
}

/**
 * Handles upstream resolution failures, records diagnostic failure logs,
 * and formats the failure ResolutionResult.
 *
 * @param request - Inbound HTTP Request.
 * @param query - The incoming DNS query.
 * @param context - Request context.
 * @param settings - Current profile settings.
 * @param rawUpstreamUrl - Configured upstream URL or stamp.
 * @param error - The error caught during resolution.
 * @param ecs - Normalized ECS string if applied.
 * @param diagTarget - Diagnostic target address.
 * @param diagMethod - Diagnostic protocol method.
 * @returns ResolutionResult populated with FAIL status and diagnostic metadata.
 */
export function recordFailure(
  request: Request,
  query: DNSQuery,
  context: Context,
  settings: ProfileSettings,
  rawUpstreamUrl: string,
  error: unknown,
  ecs?: string,
  diagTarget?: string,
  diagMethod?: string,
  upstreamProtocol?: string
): ResolutionResult {
  let status = 0;
  let statusText: string | undefined;
  let errorDetail =
    error instanceof Error ? error.message : String(error);
  let responseBodySnippet: string | undefined;
  let cfRay: string | undefined;

  if (error instanceof UpstreamHttpError) {
    status = error.status;
    statusText = error.statusText || undefined;
    responseBodySnippet = error.responseBodySnippet || undefined;
    cfRay = error.cfRay;
  } else if (
    error &&
    typeof error === "object" &&
    "cause" in error &&
    error.cause
  ) {
    const cause = error.cause;
    const causeMsg =
      typeof cause === "object" && cause && "message" in cause
        ? String((cause as { message: unknown }).message)
        : String(cause);
    errorDetail += ` (Cause: ${causeMsg})`;
  }

  const failReason =
    status > 0
      ? `Upstream HTTP ${status}${statusText ? ` ${statusText}` : ""}`
      : `Upstream Error: ${errorDetail}`;

  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";

  // Asynchronously persist failure log for upstream troubleshooting
  context.ctx.waitUntil(
    (async () => {
      try {
        const clientCountry = await resolveClientGeoCountry(request, clientIp);
        enqueueLog(
          {
            profile_id: context.profileId,
            access_point_id: context.accessPointId,
            timestamp: Math.floor(Date.now() / 1000),
            client_ip: clientIp,
            geo_country: clientCountry,
            domain: query.name,
            record_type: query.type,
            protocol: context.protocol ?? null,
            action: "FAIL",
            reason: failReason,
            answer: "",
            dest_geoip: "",
            dest_country_code: null,
            dest_country: null,
            dest_isp: null,
            upstream: rawUpstreamUrl,
            upstream_protocol: upstreamProtocol ?? null,
            latency: Date.now() - context.startTime,
            ecs
          },
          settings,
          context.env,
          context.ctx
        );
      } catch {
        // Ignore background logging failures
      }
    })()
  );

  const effectiveDiagTarget = diagTarget || rawUpstreamUrl;
  const effectiveDiagMethod = diagMethod || "POST";

  return {
    answer: new Uint8Array(),
    ttl: 0,
    action: "FAIL",
    reason: failReason,
    latency: Date.now() - context.startTime,
    diagnostics: {
      upstream_url: rawUpstreamUrl.startsWith("sdns://")
        ? `${rawUpstreamUrl} (${effectiveDiagTarget})`
        : effectiveDiagTarget,
      method: effectiveDiagMethod,
      status,
      status_text: statusText,
      error_detail: errorDetail,
      response_body: responseBodySnippet,
      cf_ray: cfRay
    }
  };
}
