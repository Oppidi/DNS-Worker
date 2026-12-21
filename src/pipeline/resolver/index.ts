import { Context, DNSQuery, ProfileSettings, ResolutionResult } from "../../types";
import {
  DEFAULT_EDNS_UDP_PAYLOAD,
  applyInboundDnssecResponsePolicy,
  createServFail,
  parseDNSAnswer,
  parseEdns0,
  rewriteDNSPacketTTL,
  upsertEdns0Opt,
  type DnssecValidationStatus
} from "../../utils/dns";
import { isSafeUrl } from "../../utils/validator";
import { isForcePqcEnabled } from "../../utils/tlsConfig";
import { resolveTtlOverride } from "./types";
import {
  fetchFromUpstream,
  resolveUpstreamEndpoint,
  resolveNormalizedUpstreamProtocol,
  UpstreamEndpointInfo
} from "./transport";
import { validateDnsResponseDnssec } from "./dnssec";
import { applyEcs } from "./ecs";
import { processBestEffortEch } from "./ech";
import { handleBlockOrRedirect } from "./block";
import { recordSuccessAndCache, recordFailure } from "./observability";
import { enqueueLog } from "../logBatcher";
import { resolveClientGeoCountry } from "../../utils/geoip";
import { getDefaultUpstreamUrl } from "../../constants/presets";
import { zeroizeBuffer } from "../../utils/memory";

export * from "./types";
export * from "./transport";
export * from "./dnssec";
export * from "./ecs";
export * from "./ech";
export * from "./block";
export * from "./observability";

/**
 * High-level DNS resolution coordinator for the DNS Worker pipeline.
 *
 * Orchestrates:
 * - Upstream URL safety validation
 * - RFC 7871 EDNS Client Subnet (ECS) application
 * - Multi-protocol upstream transmission (DoH, DoT, TCP, DNS Stamps)
 * - Best-effort Cloudflare ECH injection
 * - Success/Failure asynchronous observability and memory caching
 * - Synthesis of Block and Redirect responses
 */
export const pipelineResolver = {
  /**
   * Resolves a DNS query against the configured upstream server.
   *
   * @param request - Inbound HTTP Request.
   * @param query - Parsed incoming DNS query.
   * @param context - Request context containing DB, timings, and credentials.
   * @param settings - Current profile settings.
   * @param action - Action status ('PASS').
   * @param reason - Optional rule explanation.
   * @returns ResolutionResult containing answer wire bytes, TTL, timings, and diagnostics.
   */
  async resolve(
    request: Request,
    query: DNSQuery,
    context: Context,
    settings: ProfileSettings,
    action: "PASS",
    reason?: string,
    track?: (name: string) => void
  ): Promise<ResolutionResult> {
    const rawUpstreamUrl =
      settings.upstream[0] || getDefaultUpstreamUrl(context.env);

    if (!isSafeUrl(rawUpstreamUrl)) {
      track?.("upstream_prepare");
      return {
        answer: new Uint8Array(),
        ttl: 0,
        action: "FAIL",
        reason: "Unsafe upstream URL",
        diagnostics: {
          upstream_url: rawUpstreamUrl,
          method: "BLOCKED",
          status: 0
        },
        latency: Date.now() - context.startTime
      };
    }

    const { queryRaw, ecs } = applyEcs(request, query, settings);
    const queryEdns = parseEdns0(query.raw);
    const dnssecSetting = String((context.env as Record<string, unknown> | undefined)?.DNSSEC_VALIDATION ?? "").toLowerCase();
    const dnssecValidationEnabled = dnssecSetting !== "false" && dnssecSetting !== "0";

    let endpoint: UpstreamEndpointInfo | undefined;
    let upstreamQueryRaw = queryRaw;
    let fetchStarted = false;
    try {
      endpoint = resolveUpstreamEndpoint(rawUpstreamUrl);
      const isClassicTransport =
        context.protocol === "Classic" ||
        endpoint.diagMethod === "TCP" ||
        endpoint.diagMethod === "UDP";
      const shouldUseDnssec =
        dnssecValidationEnabled &&
        (isClassicTransport || queryEdns.dnssecOk || queryEdns.authenticData);

      if (shouldUseDnssec) {
        upstreamQueryRaw = upsertEdns0Opt(queryRaw, {
          dnssecOk: true,
          udpPayloadSize: DEFAULT_EDNS_UDP_PAYLOAD,
        });
      }

      const strictPqc = isForcePqcEnabled(context.env);
      const transportRes = await fetchFromUpstream(endpoint, upstreamQueryRaw, () => {
        fetchStarted = true;
        track?.("upstream_prepare");
      }, strictPqc);
      track?.("upstream_fetch");

      const upstreamProtocol = resolveNormalizedUpstreamProtocol(
        transportRes.diagMethod,
        rawUpstreamUrl
      );

      let dnssecStatus: DnssecValidationStatus = "INDETERMINATE";
      let dnssecNote: string | undefined;

      if (shouldUseDnssec) {
        let validationTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const validationRes = await Promise.race([
            validateDnsResponseDnssec(
              query.name,
              transportRes.answer,
              async (auxQueryRaw) => {
                const auxRes = await fetchFromUpstream(endpoint!, auxQueryRaw, undefined, strictPqc);
                return auxRes.answer;
              },
              undefined,
              endpoint.diagTarget
            ),
            new Promise<{ status: DnssecValidationStatus; reason?: string }>((resolve) => {
              validationTimer = setTimeout(
                () => resolve({ status: "INDETERMINATE", reason: "DNSSEC validation timeout" }),
                4000
              );
            }),
          ]);
          dnssecStatus = validationRes.status;
          dnssecNote = validationRes.reason;
        } finally {
          if (validationTimer !== undefined) clearTimeout(validationTimer);
        }

        if (dnssecStatus === "BOGUS") {
          if (!queryEdns.checkingDisabled) {
            const servFailPacket = applyInboundDnssecResponsePolicy({
              queryRaw: query.raw,
              queryType: query.type,
              responseRaw: createServFail(query.raw),
              status: "BOGUS",
            });
            const bogusReason = `DNSSEC Bogus${dnssecNote ? `: ${dnssecNote}` : ""}`;
            const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";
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
                      action: "BLOCK",
                      reason: bogusReason,
                      answer: "SERVFAIL",
                      dest_geoip: "",
                      dest_country_code: null,
                      dest_country: null,
                      dest_isp: null,
                      upstream: rawUpstreamUrl,
                      upstream_protocol: upstreamProtocol,
                      latency: Date.now() - context.startTime,
                      ttl: 0,
                      ecs,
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
            track?.("post_process");
            return {
              answer: servFailPacket,
              ttl: 0,
              action: "BLOCK",
              reason: bogusReason,
              latency: Date.now() - context.startTime,
              diagnostics: {
                upstream_url: rawUpstreamUrl.startsWith("sdns://")
                  ? `${rawUpstreamUrl} (${transportRes.diagTarget})`
                  : transportRes.diagTarget,
                method: transportRes.diagMethod,
                status: 200,
                status_text: "DNSSEC Bogus (SERVFAIL)",
              },
            };
          }
          dnssecNote = `DNSSEC Bogus (CD=1 Bypass)${dnssecNote ? `: ${dnssecNote}` : ""}`;
        }
      }

      const initialParsedAnswers = parseDNSAnswer(transportRes.answer);

      const echRes = await processBestEffortEch(
        query,
        initialParsedAnswers,
        transportRes.answer,
        context,
        settings,
        request,
        pipelineResolver.resolve,
        reason
      );

      const wasEchRewritten = echRes.effectiveReason === "ECH Rewritten";
      const overrideTtl = resolveTtlOverride(settings, action);
      const answerBeforePolicy =
        overrideTtl !== undefined
          ? rewriteDNSPacketTTL(echRes.answer, overrideTtl)
          : echRes.answer;

      const effectiveDnssecStatus: DnssecValidationStatus = wasEchRewritten
        ? "LOCAL"
        : dnssecStatus;

      const answer = applyInboundDnssecResponsePolicy({
        queryRaw: query.raw,
        queryType: query.type,
        responseRaw: answerBeforePolicy,
        status: effectiveDnssecStatus,
      });

      const parsedAnswers =
        overrideTtl !== undefined || wasEchRewritten || answer !== answerBeforePolicy
          ? parseDNSAnswer(answer)
          : echRes.parsedAnswers;

      const effectiveReason =
        echRes.effectiveReason ||
        (dnssecStatus === "BOGUS" && queryEdns.checkingDisabled ? dnssecNote : undefined);

      const minTTL =
        overrideTtl !== undefined
          ? overrideTtl
          : parsedAnswers.length > 0
            ? Math.max(10, Math.min(...parsedAnswers.map((a) => a.ttl)))
            : 60;

      recordSuccessAndCache(
        request,
        query,
        context,
        settings,
        action,
        effectiveReason,
        parsedAnswers,
        answer,
        minTTL,
        rawUpstreamUrl,
        ecs,
        upstreamProtocol
      );

      track?.("post_process");

      return {
        answer,
        ttl: minTTL,
        action,
        reason: effectiveReason,
        latency: Date.now() - context.startTime,
        ...(track ? {} : { timings: { upstream_fetch: transportRes.latency } }),
        diagnostics: {
          upstream_url: rawUpstreamUrl.startsWith("sdns://")
            ? `${rawUpstreamUrl} (${transportRes.diagTarget})`
            : transportRes.diagTarget,
          method: transportRes.diagMethod,
          status: 200,
          status_text: "OK"
        }
      };
    } catch (e: unknown) {
      track?.(fetchStarted ? "upstream_fetch" : "upstream_prepare");
      return recordFailure(
        request,
        query,
        context,
        settings,
        rawUpstreamUrl,
        e,
        ecs,
        endpoint?.diagTarget,
        endpoint?.diagMethod,
        resolveNormalizedUpstreamProtocol(endpoint?.diagMethod, rawUpstreamUrl)
      );
    } finally {
      if (upstreamQueryRaw !== queryRaw && upstreamQueryRaw !== query.raw) {
        zeroizeBuffer(upstreamQueryRaw);
      }
      if (queryRaw !== query.raw) {
        zeroizeBuffer(queryRaw);
      }
    }
  },

  /**
   * Synthesizes DNS responses for blocked or redirected queries.
   *
   * @param request - Inbound HTTP Request.
   * @param query - The incoming DNS query.
   * @param context - Request context.
   * @param settings - Current profile settings.
   * @param action - Action status ('BLOCK' | 'REDIRECT').
   * @param reason - Explanation for the action.
   * @param customAnswer - Optional custom answer payload (IP or CNAME domain).
   * @param responseType - Optional DNS record type for the answer.
   * @param track - Optional high-resolution stage timing callback.
   * @returns ResolutionResult.
   */
  async block(
    request: Request,
    query: DNSQuery,
    context: Context,
    settings: ProfileSettings,
    action: "BLOCK" | "REDIRECT",
    reason: string,
    customAnswer?: string,
    responseType?: string,
    track?: (name: string) => void
  ): Promise<ResolutionResult> {
    const result = await handleBlockOrRedirect(
      request,
      query,
      context,
      settings,
      action,
      reason,
      customAnswer,
      responseType,
      pipelineResolver.resolve
    );
    track?.("block_response");
    return result;
  }
};
