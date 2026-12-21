import { Env, User, Profile, ProfileSettings, ExecutionContext } from "../../types";
import { LogModel } from "../../models/log";
import { cacheUtils } from "../../utils/cache";
import { handleProfileLogsWs } from "./logsWs";
import {
  buildDemoAnalyticsIspsPayload,
  buildDemoAnalyticsPayload,
  getDemoDomain,
  isDemoMode,
} from "../../lib/demoConfig";
import { ensureDemoLogsForWindow } from "../../lib/demoMode";
import { resolveLogRetentionLimits } from "../../constants/presets";

/**
 * Handle logs and analytics requests to /api/profiles/:id/logs and /api/profiles/:id/analytics
 */
export async function handleProfileLogsAndAnalyticsRequest(
  request: Request,
  env: Env,
  user: User,
  profile: Profile,
  pathParts: string[],
  ctx: ExecutionContext
): Promise<Response> {
  const logModel = new LogModel(env.DB);
  const profileId = profile.id;

  // Handle Logs endpoint: /api/profiles/:id/logs
  if (pathParts[3] === 'logs') {
    // Issue a short-lived, single-use WebSocket ticket so Bearer JWTs never appear in URLs
    if (pathParts[4] === 'ws-ticket' && request.method === 'POST') {
      const ticket = crypto.randomUUID();
      const cache = (caches as any).default;
      await cacheUtils.set(cache, `ws_ticket:${ticket}`, {
        userId: user.id,
        sessionId: user.sessionId,
        profileId,
        createdAt: Math.floor(Date.now() / 1000),
      }, 30);
      return new Response(JSON.stringify({ ticket }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    // Handle WebSocket real-time streaming endpoint: /api/profiles/:id/logs/ws or Upgrade: websocket
    if (pathParts[4] === 'ws' || request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return handleProfileLogsWs(request, env, user, profile, ctx);
    }

    // Handle DELETE /api/profiles/:id/logs (Clear all logs and rollups for this profile)
    if (request.method === 'DELETE') {
      await logModel.deleteByProfile(profileId);
      await logModel.kemKeys.cleanupProfileOrphans(profileId, 300);
      const dbAny = env.DB as unknown as { vacuum?: () => void };
      if (typeof dbAny?.vacuum === 'function') {
        dbAny.vacuum();
      }
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (request.method !== 'GET') {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const urlParams = new URL(request.url).searchParams;
    const range = urlParams.get('range') || '1h';
    const before = urlParams.get('before');
    const status = urlParams.get('status');
    const search = urlParams.get('search');
    const accessPointId = urlParams.get('access_point_id');
    const destCountry = urlParams.get('dest_country');
    const isp = urlParams.get('isp');
    const domain = urlParams.get('domain') || undefined;
    const recordType = urlParams.get('record_type') || undefined;
    const geoCountry = urlParams.get('geo_country') || undefined;
    const reason = urlParams.get('reason') || undefined;
    const startParam = urlParams.get('start');
    const endParam = urlParams.get('end');
    
    let since: number;
    let until = Math.floor(Date.now() / 1000);
    const { globalMaxRetention } = resolveLogRetentionLimits(env);
    const settings: ProfileSettings = JSON.parse(profile.settings);
    const logRetentionDays = settings.log_retention_days !== undefined
      ? Math.min(Number(settings.log_retention_days), globalMaxRetention)
      : globalMaxRetention;

    if (logRetentionDays === 0) {
      if (pathParts.length > 4 && pathParts[4] !== 'export') {
        return new Response("Log Not Found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { headers: { 'Content-Type': 'application/json' } });
    }

    const retentionThreshold = Math.floor(until - (logRetentionDays * 24 * 3600));

    if (startParam && endParam) {
      since = Math.max(parseInt(startParam), retentionThreshold);
      until = parseInt(endParam);
    } else {
      since = until;
      switch (range) {
        case '10m': since -= 600; break;
        case '1h': since -= 3600; break;
        case '24h': since -= 86400; break;
        case '7d': since -= 604800; break;
        case '30d': since -= 2592000; break;
        default: since -= 3600; break;
      }
      since = Math.max(since, retentionThreshold);
    }

    if (pathParts.length > 4) {
      if (pathParts[4] === 'export') {
        const results = await logModel.getLogs(profileId, {
          since,
          until,
          status: status || undefined,
          search: search || undefined,
          access_point_id: accessPointId || undefined,
          dest_country: destCountry || undefined,
          isp: isp || undefined,
          domain,
          record_type: recordType,
          geo_country: geoCountry,
          reason,
          export: true
        });
        return new Response(JSON.stringify(results), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' }
    });
      }

      const logId = parseInt(pathParts[4], 10);
      if (isNaN(logId)) {
        return new Response("Invalid Log ID", { status: 400 });
      }

      const timestampParam = urlParams.get('timestamp');
      const timestamp = timestampParam ? parseInt(timestampParam, 10) : undefined;

      const logDetail = await logModel.getLog(profileId, logId, timestamp);
      if (!logDetail) {
        return new Response("Log Not Found", { status: 404 });
      }
      return new Response(JSON.stringify(logDetail), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' }
      });
    }

    let limit = parseInt(urlParams.get('limit') || '50', 10);
    if (isNaN(limit) || limit <= 0) {
      limit = 50;
    } else if (limit > 1000) {
      limit = 1000;
    }

    if (isDemoMode(env) && !before && until >= Math.floor(Date.now() / 1000) - 3600) {
      await ensureDemoLogsForWindow(env, user.id, profileId);
    }

    const results = await logModel.getLogs(profileId, {
      since,
      until,
      status: status || undefined,
      search: search || undefined,
      before: before ? parseInt(before) : undefined,
      limit,
      access_point_id: accessPointId || undefined,
      dest_country: destCountry || undefined,
      isp: isp || undefined,
      domain,
      record_type: recordType,
      geo_country: geoCountry,
      reason
    });
    return new Response(JSON.stringify(results), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' }
    });
  }

  // Handle Analytics endpoint: /api/profiles/:id/analytics
  if (pathParts[3] === 'analytics') {
    if (request.method !== 'GET') {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const urlParams = new URL(request.url).searchParams;
    const range = urlParams.get('range');
    const startParam = urlParams.get('start');
    const endParam = urlParams.get('end');
    const accessPointId = urlParams.get('access_point_id') || undefined;
    let since: number; let until = Math.floor(Date.now() / 1000); let interval: string;

    if (startParam && endParam) { since = parseInt(startParam); until = parseInt(endParam); interval = "(timestamp/3600)*3600"; }
    else {
      switch (range) {
        case '10m': since = until - 600; interval = "(timestamp/60)*60"; break;
        case '1h': since = until - 3600; interval = "(timestamp/60)*60"; break;
        case '24h': since = until - 86400; interval = "(timestamp/3600)*3600"; break;
        case '7d': since = until - 604800; interval = "(timestamp/86400)*86400"; break;
        case '30d': since = until - 2592000; interval = "(timestamp/86400)*86400"; break;
        default: since = until - 3600; interval = "(timestamp/60)*60"; break;
      }
    }

    const subResource = pathParts[4];
    if (isDemoMode(env)) {
      const demoDomain = getDemoDomain(env);
      const demoAnalytics = buildDemoAnalyticsPayload({
        profileId,
        range,
        since,
        until,
        accessPointId,
        demoDomain,
      });

      if (subResource) {
        let subData: unknown = null;
        if (subResource === "summary") subData = demoAnalytics.summary;
        else if (subResource === "trend") subData = demoAnalytics.trend;
        else if (subResource === "top_allowed") subData = demoAnalytics.top_allowed;
        else if (subResource === "top_blocked") subData = demoAnalytics.top_blocked;
        else if (subResource === "clients") subData = demoAnalytics.clients;
        else if (subResource === "destinations") {
          const limitParam = urlParams.get("limit");
          const limit = limitParam ? parseInt(limitParam, 10) : undefined;
          subData =
            limit !== undefined && !isNaN(limit) && limit > 0
              ? demoAnalytics.destinations.slice(0, limit)
              : demoAnalytics.destinations;
        } else if (subResource === "isps") {
          const countryCode = urlParams.get("country_code") || undefined;
          const limitParam = urlParams.get("limit");
          const limit = limitParam ? parseInt(limitParam, 10) : undefined;
          subData = buildDemoAnalyticsIspsPayload({
            countryCode,
            profileId,
            range,
            since,
            until,
            accessPointId,
            limit: limit !== undefined && !isNaN(limit) ? limit : undefined,
          });
        } else {
          return new Response("Not Found", { status: 404 });
        }

        return new Response(JSON.stringify(subData), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, no-cache",
          },
        });
      }

      return new Response(JSON.stringify(demoAnalytics), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-cache",
        },
      });
    }

    if (subResource) {
      const exact = urlParams.get('exact') === 'true';
      const cache = (caches as any).default;
      const subCacheKey = `analytics_sub:${profileId}:${subResource}:${urlParams.toString()}`;
      if (!exact) {
        const cached = await cacheUtils.get<any>(cache, subCacheKey);
        if (cached) {
          return new Response(JSON.stringify(cached), {
            headers: {
              'Content-Type': 'application/json',
              'X-Cache': 'HIT',
              'Cache-Control': 'private, no-cache'
            }
          });
        }
      }

      let data: any = null;
      if (subResource === 'summary') {
        const search = urlParams.get('search') || undefined;
        const destCountry = urlParams.get('dest_country') || undefined;
        const isp = urlParams.get('isp') || undefined;
        const status = urlParams.get('status') || undefined;
        data = await logModel.getSummary(profileId, since, until, search, accessPointId, destCountry, isp, status, exact);
      } else if (subResource === 'trend') {
        data = await logModel.getTrend(profileId, since, until, interval, accessPointId);
      } else if (subResource === 'top_allowed') {
        data = await logModel.getTopAllowed(profileId, since, until, accessPointId);
      } else if (subResource === 'top_blocked') {
        data = await logModel.getTopBlocked(profileId, since, until, accessPointId);
      } else if (subResource === 'clients') {
        data = await logModel.getClients(profileId, since, until, accessPointId);
      } else if (subResource === 'destinations') {
        const limitParam = urlParams.get('limit');
        const limit = limitParam ? parseInt(limitParam, 10) : undefined;
        data = await logModel.getDestinations(profileId, since, until, accessPointId, limit !== undefined && !isNaN(limit) ? limit : undefined);
      } else if (subResource === 'isps') {
        const countryCode = urlParams.get('country_code') || undefined;
        const limitParam = urlParams.get('limit');
        const limit = limitParam ? parseInt(limitParam, 10) : undefined;
        data = await logModel.getISPByCountry(profileId, countryCode, since, until, accessPointId, limit !== undefined && !isNaN(limit) ? limit : undefined);
      } else {
        return new Response("Not Found", { status: 404 });
      }

      if (!exact) {
        await cacheUtils.set(cache, subCacheKey, data, 300);
      }
      return new Response(JSON.stringify(data), {
        headers: {
          'Content-Type': 'application/json',
          'X-Cache': 'MISS',
          'Cache-Control': exact ? 'no-cache, no-store' : 'private, no-cache'
        }
      });
    }
    
    const cache = (caches as any).default;
    const cacheKey = `analytics:${profileId}:${since}:${until}:${interval}:${accessPointId || 'all'}`;
    const cached = await cacheUtils.get<any>(cache, cacheKey);
    if (cached) {
      return new Response(JSON.stringify(cached), {
        headers: {
          'Content-Type': 'application/json',
          'X-Cache': 'HIT',
          'Cache-Control': 'private, no-cache'
        }
      });
    }

    const analytics = await logModel.getAnalytics(profileId, since, until, interval, accessPointId);
    await cacheUtils.set(cache, cacheKey, analytics, 60);

    return new Response(JSON.stringify(analytics), {
      headers: {
        'Content-Type': 'application/json',
        'X-Cache': 'MISS',
        'Cache-Control': 'private, no-cache'
      }
    });
  }

  return new Response("Not Found", { status: 404 });
}
