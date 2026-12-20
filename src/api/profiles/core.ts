import { Env, User, Profile, ProfileSettings, ExecutionContext } from "../../types";
import { ProfileModel } from "../../models/profile";
import { LogModel } from "../../models/log";
import { generateId } from "../../lib/auth";
import { isSafeUrl } from "../../utils/validator";
import { buildDNSQuery, parseDNSAnswer } from "../../utils/dns";
import { resolveClientGeoCountry } from "../../utils/geoip";
import { pipeline } from "../../pipeline";
import { PROFILE_NAME_REGEX } from "../../utils/validator";
import { getDefaultUpstreamUrl, resolveLogRetentionLimits } from "../../constants/presets";
import { invalidateProfileKeyCache } from "../../pipeline/cache";
import { cacheUtils } from "../../utils/cache";
import {
  collectProfileAccessKeys,
  deleteAccessKeysInDo,
  syncProfileKeysToDo,
  syncSingleKeyFromDbToDo
} from "../../lib/accessKeyRegistry";
import { ensureDemoDataSeeded } from "../../lib/demoMode";
import { getRequestHttpVersion, resolveDohProtocol } from "../../lib/httpVersion";

/**
 * Handle requests to /api/profiles (without specific profile ID)
 */
export async function handleProfilesCoreCollectionRequest(
  request: Request,
  env: Env,
  user: User,
  pathParts: string[],
  ctx?: ExecutionContext
): Promise<Response> {
  const profileModel = new ProfileModel(env.DB);

  // GET /api/profiles
  if (request.method === 'GET') {
    await ensureDemoDataSeeded(env, user.id);
    const results = await profileModel.listByOwner(user.id);
    return new Response(JSON.stringify(results), { headers: { 'Content-Type': 'application/json' } });
  }

  // POST /api/profiles
  if (request.method === 'POST') {
    const body = await request.json() as { name?: unknown };
    const trimmedName = typeof body?.name === 'string' ? body.name.trim() : '';

    if (!trimmedName || !PROFILE_NAME_REGEX.test(trimmedName)) {
      return new Response("Invalid Profile Name format", { status: 400 });
    }

    const existingProfiles = await profileModel.listByOwner(user.id);
    const maxProfiles = Number(env.MAX_PROFILES_PER_USER) || 10;
    if (existingProfiles.length >= maxProfiles) return new Response(`Profile limit exceeded (max ${maxProfiles})`, { status: 400 });

    const existing = existingProfiles.find(p => p.name === trimmedName);
    if (existing) return new Response("The profile name already exists", { status: 400 });

    const newId = generateId(6);
    const { adminDefaultRetention, normalUserDefaultRetention } = resolveLogRetentionLimits(env);

    const defaultRetentionDays = user?.role === 'admin' ? adminDefaultRetention : normalUserDefaultRetention;
    const defaultUpstream = getDefaultUpstreamUrl(env);
    const defaultSettings: ProfileSettings = {
      upstream: [defaultUpstream],
      ecs: { enabled: true, use_client_ip: true },
      log_retention_days: defaultRetentionDays,
      skip_log_on_pass: false,
      default_policy: 'ALLOW',
      best_effort_ech: { enabled: false, fronting_domain: "cloudflare-ech.com" }
    };
    await profileModel.create({ id: newId, owner_id: user.id, name: trimmedName, settings: defaultSettings });

    if (ctx) {
      ctx.waitUntil(syncProfileKeysToDo(env.DB, env, newId));
    } else {
      await syncProfileKeysToDo(env.DB, env, newId);
    }

    // Automatically inherit active account-level E2EE keys if configured
    try {
      const existingLogKey = await env.DB.prepare(
        "SELECT public_key, is_active FROM user_log_keys WHERE profile_id IN (SELECT id FROM profiles WHERE owner_id = ?) LIMIT 1"
      )
        .bind(user.id)
        .first<{ public_key: string; is_active?: number }>();

      if (existingLogKey?.public_key) {
        const now = Math.floor(Date.now() / 1000);
        await env.DB.prepare(
          "INSERT INTO user_log_keys (profile_id, public_key, created_at, is_active) VALUES (?, ?, ?, ?)"
        )
          .bind(newId, existingLogKey.public_key, now, existingLogKey.is_active ?? 1)
          .run();

        const existingRecKey = await env.DB.prepare(
          "SELECT encrypted_sk, iv, salt FROM user_recovery_wrapped_keys WHERE profile_id IN (SELECT id FROM profiles WHERE owner_id = ?) LIMIT 1"
        )
          .bind(user.id)
          .first<{ encrypted_sk: string; iv: string; salt: string }>();

        if (existingRecKey) {
          await env.DB.prepare(
            "INSERT INTO user_recovery_wrapped_keys (profile_id, encrypted_sk, iv, salt, created_at) VALUES (?, ?, ?, ?, ?)"
          )
            .bind(newId, existingRecKey.encrypted_sk, existingRecKey.iv, existingRecKey.salt, now)
            .run();
        }
      }
    } catch (e) {
      console.error("[Profiles] Failed to inherit E2EE log key for new profile:", e);
    }

    return new Response(JSON.stringify({ id: newId }), { status: 201 });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

/**
 * Handle core requests to /api/profiles/:id
 */
export async function handleProfilesCoreRequest(
  request: Request,
  env: Env,
  user: User | null,
  profile: Profile,
  pathParts: string[],
  ctx: ExecutionContext
): Promise<Response> {
  const profileModel = new ProfileModel(env.DB);
  const logModel = new LogModel(env.DB);
  const profileId = profile.id;

  // Handles:
  // - DELETE /api/profiles/:id
  // - PATCH /api/profiles/:id (updateName)
  // - GET /api/profiles/:id
  if (pathParts.length === 3) {
    if (request.method === 'DELETE') {
      const keysToRevoke = await collectProfileAccessKeys(env.DB, profileId);
      await profileModel.delete(profileId);
      if (keysToRevoke.length > 0) {
        const cache = typeof caches !== 'undefined' ? (caches as any).default : null;
        for (const revokedKey of keysToRevoke) {
          invalidateProfileKeyCache(revokedKey);
          if (cache) {
            ctx.waitUntil(cacheUtils.delete(cache, `doh_key_v1:${revokedKey}`));
          }
        }
        ctx.waitUntil(deleteAccessKeysInDo(env, keysToRevoke));
      }
      ctx.waitUntil(pipeline.clearCache(profileId, true, env));
      return new Response(null, { status: 204 });
    }

    if (request.method === 'PATCH') {
      const body = await request.json() as { name?: unknown };
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      if (!name || !PROFILE_NAME_REGEX.test(name)) return new Response("Invalid Profile Name format", { status: 400 });
      const duplicate = await profileModel.findByName(profile.owner_id, name);
      if (duplicate && duplicate.id !== profileId) {
        return new Response("The profile name already exists", { status: 400 });
      }
      await profileModel.updateName(profileId, name);
      ctx.waitUntil(pipeline.clearCache(profileId, true, env));
      return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (request.method === 'GET') {
      return new Response(JSON.stringify(profile), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  // POST /api/profiles/:id/rotate_key
  if (pathParts[3] === 'rotate_key' && request.method === 'POST') {
    const newKey = generateId(12);
    await profileModel.rotateKey(profileId, newKey);
    if (profile.profile_key) {
      invalidateProfileKeyCache(profile.profile_key);
      const cache = typeof caches !== 'undefined' ? (caches as any).default : null;
      if (cache) {
        ctx.waitUntil(cacheUtils.delete(cache, `doh_key_v1:${profile.profile_key}`));
      }
      ctx.waitUntil(syncSingleKeyFromDbToDo(env.DB, env, profile.profile_key));
    }
    ctx.waitUntil(syncProfileKeysToDo(env.DB, env, profileId));
    ctx.waitUntil(pipeline.clearCache(profileId, false, env));
    return new Response(JSON.stringify({ profile_key: newKey }), { headers: { 'Content-Type': 'application/json' } });
  }

  // PATCH /api/profiles/:id/settings
  if (pathParts[3] === 'settings' && request.method === 'PATCH') {
    const newSettings = await request.json() as ProfileSettings;
    
    // Enforce log retention limit
    const { adminMaxRetention, normalUserMaxRetention } = resolveLogRetentionLimits(env);
    const userMaxRetention = user?.role === 'admin' ? adminMaxRetention : normalUserMaxRetention;

    if (newSettings.log_retention_days != null) {
      newSettings.log_retention_days = Math.min(Number(newSettings.log_retention_days), userMaxRetention);
    }
    
    if (newSettings.upstream && Array.isArray(newSettings.upstream)) {
      for (const url of newSettings.upstream) {
        // 允许三种格式：https://...、http://...、tcp://...、裸 IP（8.8.8.8）或 IP:port（8.8.8.8:5353）
        // resolver.ts 中裸 IP 已被视为经典 TCP DNS，API 验证层对齐此行为。
        const isHttps = url.startsWith('https://');
        const isHttp  = url.startsWith('http://');
        const isTcp   = url.startsWith('tcp://');
        const isTls   = url.startsWith('tls://');
        const isDot   = url.startsWith('dot://');
        const isUdp   = url.startsWith('udp://');
        const isSdns  = url.startsWith('sdns://');
        // 裸 host[:port]：不含 / 且不含 scheme
        const isBareHost = !url.includes('//') && !url.startsWith('/');

        if (!isHttps && !isHttp && !isTcp && !isTls && !isDot && !isUdp && !isSdns && !isBareHost) {
          return new Response("Invalid upstream URL format. Only HTTP(S), TCP, TLS (DoT), DNS Stamp (sdns://), or bare host[:port] are allowed.", { status: 400 });
        }
        // 统一规范化后做安全检查（防 SSRF）
        const normalized = isBareHost ? `tcp://${url}` : url;
        if (!isSafeUrl(normalized)) {
          return new Response("Invalid upstream URL. Private networks and localhosts are not allowed.", { status: 400 });
        }
      }
    }

    if (newSettings.ttl_override !== undefined) {
      if (!newSettings.ttl_override || typeof newSettings.ttl_override !== 'object' || Array.isArray(newSettings.ttl_override)) {
        return new Response("Invalid ttl_override configuration.", { status: 400 });
      }
      const ttlKeys: Array<keyof NonNullable<ProfileSettings['ttl_override']>> = ['pass', 'redirect', 'block'];
      for (const key of ttlKeys) {
        const entry = newSettings.ttl_override[key];
        if (entry === undefined) continue;
        if (!entry || typeof entry !== 'object' || typeof entry.enabled !== 'boolean') {
          return new Response(`Invalid ttl_override.${key} configuration.`, { status: 400 });
        }
        const ttlNum = Number(entry.ttl);
        if (!Number.isInteger(ttlNum) || ttlNum < 0 || ttlNum > 2147483647) {
          return new Response(`Invalid ttl_override.${key}.ttl value. Must be an integer between 0 and 2147483647.`, { status: 400 });
        }
        entry.ttl = ttlNum;
      }
    }

    if (newSettings.best_effort_ech !== undefined) {
      const ech = newSettings.best_effort_ech;
      if (typeof ech === 'boolean') {
        newSettings.best_effort_ech = { enabled: ech, skip_existing: false };
      } else if (!ech || typeof ech !== 'object' || Array.isArray(ech) || typeof ech.enabled !== 'boolean') {
        return new Response("Invalid best_effort_ech configuration.", { status: 400 });
      } else {
        if (ech.fronting_domain !== undefined && typeof ech.fronting_domain !== 'string') {
          return new Response("Invalid best_effort_ech.fronting_domain value.", { status: 400 });
        }
        if (ech.skip_existing !== undefined && typeof ech.skip_existing !== 'boolean') {
          return new Response("Invalid best_effort_ech.skip_existing value.", { status: 400 });
        }
      }
    }

    // 检查旧配置中的 log_retention_days 与 pause_filtering
    const oldProfile = await profileModel.getById(profileId);
    let oldDays = 30;
    let oldPause: ProfileSettings['pause_filtering'] | undefined;
    try {
      const oldSettings = JSON.parse(oldProfile?.settings || "{}");
      if (oldSettings?.log_retention_days != null) {
        oldDays = Number(oldSettings.log_retention_days);
      }
      oldPause = oldSettings?.pause_filtering;
    } catch {}

    if (newSettings.pause_filtering !== undefined) {
      const pause = newSettings.pause_filtering;
      if (!pause || typeof pause !== 'object' || Array.isArray(pause) || typeof pause.enabled !== 'boolean') {
        return new Response("Invalid pause_filtering configuration.", { status: 400 });
      }
      const durationSec = Number(pause.duration_seconds);
      if (!Number.isInteger(durationSec) || durationSec < 0 || durationSec > 360000) {
        return new Response("Invalid pause_filtering.duration_seconds value. Must be an integer between 0 and 360000.", { status: 400 });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (!pause.enabled) {
        newSettings.pause_filtering = {
          enabled: false,
          duration_seconds: durationSec,
          expires_at: 0
        };
      } else if (durationSec === 0) {
        newSettings.pause_filtering = {
          enabled: true,
          duration_seconds: 0,
          expires_at: 0
        };
      } else {
        const wasActiveSameDuration =
          Boolean(oldPause?.enabled) &&
          oldPause?.duration_seconds === durationSec &&
          Number(oldPause?.expires_at || 0) > nowSec;
        newSettings.pause_filtering = {
          enabled: true,
          duration_seconds: durationSec,
          expires_at: wasActiveSameDuration ? Number(oldPause!.expires_at) : nowSec + durationSec
        };
      }
    }

    await profileModel.updateSettings(profileId, newSettings);

    // 仅在显式缩短日志留存期时触发主动清理，避免每次保存设置无谓执行 DELETE
    const newDays = newSettings.log_retention_days;
    if (newDays != null && Number(newDays) < oldDays) {
      const dbWithVacuum = env.DB as { vacuum?: () => void; vacuumIfNeeded?: (minFreeBytes?: number, minFreeRatio?: number) => boolean };
      const isLocalSqlite = typeof dbWithVacuum.vacuum === 'function';
      if (Number(newDays) === 0) {
        // 关闭日志时彻底清空当前配置的历史日志
        ctx.waitUntil((async () => {
          try {
            await env.DB.batch([
              env.DB.prepare("DELETE FROM logs WHERE profile_id = ?").bind(profileId),
              env.DB.prepare("DELETE FROM hourly_rollups WHERE profile_id = ?").bind(profileId)
            ]);
            await logModel.kemKeys.cleanupProfileOrphans(profileId);
            if (typeof dbWithVacuum.vacuumIfNeeded === 'function') {
              dbWithVacuum.vacuumIfNeeded();
            } else if (isLocalSqlite) {
              dbWithVacuum.vacuum?.();
            }
          } catch (e: any) {
            console.error("[Profile] Failed to purge logs on retention disable:", e?.message || e);
          }
        })());
      } else {
        const threshold = Math.floor(Date.now() / 1000 - (Number(newDays) * 24 * 3600));
        // On local SQLite (Serverfull), allow a higher immediate purge cap so shortening
        // retention (e.g. 30d -> 7d) deletes backlogged logs and reclaims space right away.
        const maxImmediateDeleteRows = isLocalSqlite ? 500000 : 1000;
        ctx.waitUntil((async () => {
          try {
            const deleted = await logModel.cleanup(profileId, threshold, maxImmediateDeleteRows);
            if (deleted > 0) {
              await logModel.kemKeys.cleanupProfileOrphans(profileId);
              if (typeof dbWithVacuum.vacuumIfNeeded === 'function') {
                dbWithVacuum.vacuumIfNeeded();
              } else if (isLocalSqlite) {
                dbWithVacuum.vacuum?.();
              }
            }
          } catch (e: any) {
            console.error("[Profile] Failed to purge logs on retention reduction:", e?.message || e);
          }
        })());
      }
    }

    // 设置变更仅清除配置缓存，保留 2.5MB 布隆过滤器缓存
    ctx.waitUntil(pipeline.clearCache(profileId, false, env));
    return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
  }

  // POST /api/profiles/:id/test
  if (pathParts[3] === 'test' && request.method === 'POST') {
    let body: { domain?: unknown; type?: unknown };
    try {
      body = await request.json() as { domain?: unknown; type?: unknown };
    } catch {
      return new Response("Invalid JSON payload", { status: 400 });
    }
    const domain = typeof body?.domain === 'string' ? body.domain.trim() : '';
    const type = typeof body?.type === 'string' && body.type.trim() ? body.type.trim().toUpperCase() : 'A';
    if (!domain || domain.length > 253) {
      return new Response("Invalid or missing domain parameter", { status: 400 });
    }
    const rawQuery = buildDNSQuery(domain, type);
    const protocol = resolveDohProtocol(getRequestHttpVersion(request));
    const result = await pipeline.process(request, { name: domain, type, raw: rawQuery }, { profileId, protocol, startTime: Date.now(), env, ctx });
    return new Response(JSON.stringify({
      action: result.action,
      reason: result.reason,
      answers: result.answer.length > 0 ? parseDNSAnswer(result.answer) : [],
      diagnostics: result.diagnostics,
      latency: result.latency,
      timings: result.timings,
      client_ip: request.headers.get("CF-Connecting-IP") || "127.0.0.1",
      geo_country: await resolveClientGeoCountry(request, request.headers.get("CF-Connecting-IP") || "127.0.0.1"),
      success: true 
    }), { headers: { 'Content-Type': 'application/json' } });
  }

  return new Response("Not Found", { status: 404 });
}
