import { Env, ExecutionContext, User } from '../types';
import { getOrCreateJwtSecret, readCsrfCookie } from './auth';
import { verifyJWT } from './jwt';
import { SessionModel } from '../models/session';
import { getAbsoluteSessionExpiry } from './session';
import { cacheUtils } from '../utils/cache';
import { buildAltSvcHeader } from './httpVersion';

/**
 * Applies standard security headers and Content-Security-Policy (CSP) with a nonce.
 */
export function applySecurityHeaders(response: Response, nonce: string): Response {
  const newHeaders = new Headers(response.headers);
  newHeaders.set('X-Content-Type-Options', 'nosniff');
  newHeaders.set('X-Frame-Options', 'DENY');
  newHeaders.set('X-XSS-Protection', '1; mode=block');
  newHeaders.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  newHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
  newHeaders.set('Cross-Origin-Embedder-Policy', 'credentialless');
  
  if (!newHeaders.has('Content-Security-Policy')) {
    newHeaders.set(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'nonce-${nonce}' https://challenges.cloudflare.com https://static.cloudflareinsights.com 'wasm-unsafe-eval'; worker-src 'self' blob:; script-src-attr 'none'; object-src 'none'; base-uri 'self'; frame-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: https://icons.duckduckgo.com; connect-src 'self' https://icons.duckduckgo.com https://challenges.cloudflare.com https://cloudflare-dns.com https://1.1.1.1;`
    );
  }

  if (!newHeaders.has('Alt-Svc')) {
    newHeaders.set('Alt-Svc', buildAltSvcHeader(443));
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders
  });
}

/**
 * Parses authorization header and verifies JWT to get the current authenticated user.
 */
interface CachedAuthUser {
  user: User;
  expiresAt: number;
  sessionExpiresAt: number;
  absoluteExpiresAt: number;
  hasPin: boolean;
  inactivityTimeoutSec: number;
}
const authUserMemoryCache = new Map<string, CachedAuthUser>();

/**
 * In-memory activity tracking to prevent premature PIN locking
 * and throttle D1 writes even when DB writes fail or are delayed.
 */
interface SessionActivityRecord {
  lastObserved: number;
  lastWriteAttempt: number;
}
const sessionActivityMemory = new Map<string, SessionActivityRecord>();

type AuthCacheInvalidatePublisher = (payload: { sessionId?: string; userId?: string }) => void;
let authCacheInvalidatePublisher: AuthCacheInvalidatePublisher | null = null;

/**
 * Registers a cluster IPC publisher to propagate auth cache invalidations across workers.
 */
export function registerAuthCacheInvalidatePublisher(publisher: AuthCacheInvalidatePublisher): void {
  authCacheInvalidatePublisher = publisher;
}

export function invalidateAuthUserCache(sessionId: string, broadcast: boolean = true): void {
  authUserMemoryCache.delete(sessionId);
  sessionActivityMemory.delete(sessionId);
  if (broadcast && authCacheInvalidatePublisher) {
    authCacheInvalidatePublisher({ sessionId });
  }
}

/**
 * Invalidates all cached auth entries belonging to a specific user ID.
 * Used on password change/reset, account deletion, and admin user deletion.
 *
 * @param userId - Target user ID whose cached sessions should be evicted.
 * @param broadcast - Whether to propagate invalidation to cluster peer workers.
 */
export function invalidateAuthUserCacheByUserId(userId: string, broadcast: boolean = true): void {
  for (const [sessionId, entry] of authUserMemoryCache.entries()) {
    if (entry.user.id === userId) {
      authUserMemoryCache.delete(sessionId);
      sessionActivityMemory.delete(sessionId);
    }
  }
  if (broadcast && authCacheInvalidatePublisher) {
    authCacheInvalidatePublisher({ userId });
  }
}

export async function getCurrentUser(request: Request, env: Env, ctx?: ExecutionContext): Promise<User | null> {
  const authHeader = request.headers.get("Authorization") || "";
  let accessToken = "";
  let wsTicket = "";
  let snapshotDownloadTicket = "";
  let requestedSnapshotFilename = "";
  let requestedWsProfileId = "";
  if (authHeader.startsWith("Bearer ")) {
    accessToken = authHeader.slice(7);
  } else {
    const url = new URL(request.url);
    const wsMatch =
      request.method === "GET"
        ? /^\/api\/profiles\/([^/]+)\/logs\/ws$/.exec(url.pathname)
        : null;
    if (wsMatch) {
      wsTicket = url.searchParams.get("ticket") || "";
      try {
        requestedWsProfileId = decodeURIComponent(wsMatch[1]);
      } catch {
        return null;
      }
    } else if (request.method === "GET") {
      const snapMatch = /^\/api\/admin\/database\/snapshots\/([^/]+)\/download$/.exec(url.pathname);
      if (snapMatch) {
        snapshotDownloadTicket = url.searchParams.get("ticket") || "";
        try {
          requestedSnapshotFilename = decodeURIComponent(snapMatch[1]);
        } catch {
          return null;
        }
      }
    }
  }

  if (snapshotDownloadTicket) {
    try {
      const secret = await getOrCreateJwtSecret(env);
      const payload = await verifyJWT<{
        purpose?: string;
        filename?: string;
        userId?: string;
        sessionId?: string;
        exp?: number;
      }>(snapshotDownloadTicket, secret);

      const now = Math.floor(Date.now() / 1000);
      if (
        !payload ||
        payload.purpose !== "snapshot_download" ||
        !payload.filename ||
        payload.filename !== requestedSnapshotFilename ||
        !payload.userId ||
        !payload.sessionId ||
        !payload.exp ||
        payload.exp <= now
      ) {
        return null;
      }

      const sessionModel = new SessionModel(env.DB);
      const session = await sessionModel.getSessionWithUser(payload.sessionId);
      if (!session || session.user_id !== payload.userId || session.role !== "admin") {
        return null;
      }
      const sessionId = session.id || session.session_id || payload.sessionId;
      const absoluteExpiresAt = getAbsoluteSessionExpiry(
        { id: sessionId, created_at: session.created_at },
        env
      );
      if (now >= session.expires_at || now >= absoluteExpiresAt || session.is_paused === 1) {
        return null;
      }

      const lastActive = session.last_active_at || session.created_at;
      const activityRecord = sessionActivityMemory.get(sessionId);
      const effectiveLastActive = Math.max(lastActive, activityRecord?.lastObserved ?? 0);
      if (session.pin_hash) {
        const timeoutSeconds = (session.session_lock_timeout || 15) * 60;
        if (now - effectiveLastActive > timeoutSeconds) {
          try {
            await sessionModel.pauseSession(sessionId);
          } catch (e) {
            console.error("[Auth] Failed to update pauseSession in D1:", e);
          }
          return null;
        }
      }

      return {
        id: session.user_id,
        username: session.username,
        role: "admin",
        sessionId,
      };
    } catch {
      return null;
    }
  }

  if (wsTicket) {
    try {
      const cache = (caches as any).default;
      const ticketKey = `ws_ticket:${wsTicket}`;
      const ticketData = await cacheUtils.get<{ userId: string; sessionId: string; profileId: string }>(cache, ticketKey);
      if (
        !ticketData?.sessionId ||
        !ticketData?.userId ||
        !ticketData?.profileId ||
        ticketData.profileId !== requestedWsProfileId
      ) {
        return null;
      }
      // Single-use ticket: consume immediately
      await cacheUtils.delete(cache, ticketKey);

      const sessionModel = new SessionModel(env.DB);
      const session = await sessionModel.getSessionWithUser(ticketData.sessionId);
      if (!session || session.user_id !== ticketData.userId) {
        return null;
      }
      const sessionId = session.id || session.session_id || ticketData.sessionId;
      const now = Math.floor(Date.now() / 1000);
      const absoluteExpiresAt = getAbsoluteSessionExpiry(
        { id: sessionId, created_at: session.created_at },
        env
      );
      if (now >= session.expires_at || now >= absoluteExpiresAt || session.is_paused === 1) {
        return null;
      }
      const lastActive = session.last_active_at || session.created_at;
      const activityRecord = sessionActivityMemory.get(sessionId);
      const effectiveLastActive = Math.max(lastActive, activityRecord?.lastObserved ?? 0);
      if (session.pin_hash) {
        const timeoutSeconds = (session.session_lock_timeout || 15) * 60;
        if (now - effectiveLastActive > timeoutSeconds) {
          try {
            await sessionModel.pauseSession(sessionId);
          } catch (e) {
            console.error("[Auth] Failed to update pauseSession in D1:", e);
          }
          return null;
        }
      }
      return {
        id: session.user_id,
        username: session.username,
        role: session.role as "admin" | "user",
        sessionId,
      };
    } catch {
      return null;
    }
  }

  if (!accessToken) {
    return null;
  }

  try {
    const secret = await getOrCreateJwtSecret(env);
    const payload = await verifyJWT<{ userId: string; role: string; sessionId: string; exp: number; purpose?: string }>(
      accessToken,
      secret
    );
    if (payload && !payload.purpose) {
      // Check short-lived micro-cache to collapse parallel dashboard requests into 1 D1 read
      const cached = authUserMemoryCache.get(payload.sessionId);
      if (cached && cached.expiresAt > Date.now()) {
        const nowSec = Math.floor(Date.now() / 1000);
        const activity = sessionActivityMemory.get(payload.sessionId);
        const expired = nowSec >= cached.sessionExpiresAt || nowSec >= cached.absoluteExpiresAt;
        const inactive =
          cached.hasPin &&
          activity !== undefined &&
          nowSec - activity.lastObserved > cached.inactivityTimeoutSec;
        if (expired || inactive) {
          authUserMemoryCache.delete(payload.sessionId);
        } else {
          if (activity) {
            activity.lastObserved = nowSec;
          }
          return cached.user;
        }
      }

      // Validate session & user in database via single atomic JOIN query (halves D1 reads)
      const sessionModel = new SessionModel(env.DB);
      const session = await sessionModel.getSessionWithUser(payload.sessionId);
      if (!session) {
        authUserMemoryCache.delete(payload.sessionId);
        sessionActivityMemory.delete(payload.sessionId);
        return null;
      }

      const sessionId = session.id || session.session_id || payload.sessionId;
      const now = Math.floor(Date.now() / 1000);
      const absoluteExpiresAt = getAbsoluteSessionExpiry(
        { id: sessionId, created_at: session.created_at },
        env
      );
      if (now >= session.expires_at || now >= absoluteExpiresAt) {
        try {
          await sessionModel.deleteSession(sessionId);
        } catch (e) {
          console.error("[Auth] Failed to delete expired session in D1:", e);
        }
        authUserMemoryCache.delete(payload.sessionId);
        sessionActivityMemory.delete(payload.sessionId);
        return null;
      }
      const lastActive = session.last_active_at || session.created_at;
      const activityRecord = sessionActivityMemory.get(payload.sessionId);
      const effectiveLastActive = Math.max(lastActive, activityRecord?.lastObserved ?? 0);

      // Single Source of Truth inactivity check on server (fields from JOINed users table)
      if (session.pin_hash && !session.is_paused) {
        const timeoutSeconds = (session.session_lock_timeout || 15) * 60;
        if (now - effectiveLastActive > timeoutSeconds) {
          try {
            await sessionModel.pauseSession(sessionId);
          } catch (e) {
            console.error("[Auth] Failed to update pauseSession in D1:", e);
          }
          session.is_paused = 1;
        }
      }

      if (session.is_paused) {
        const pausedUser: User = { id: payload.userId, username: session.username || "", role: (session.role || payload.role) as any, isPaused: true, sessionId: payload.sessionId };
        return pausedUser;
      }

      // Throttle DB updates: only update if at least intervalSec have elapsed since last write attempt
      const lastWriteAttempt = activityRecord?.lastWriteAttempt ?? lastActive;
      const intervalSec = parseInt(String(env.SESSION_LAST_ACTIVE_UPDATE_INTERVAL || "60"), 10) || 60;

      let newWriteAttempt = lastWriteAttempt;
      if (now - lastWriteAttempt > intervalSec) {
        newWriteAttempt = now;
        const writePromise = sessionModel
          .updateLastActive(sessionId, now)
          .catch((e) => console.error("[Auth] session last-active write failed:", e));

        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(writePromise);
        }
      }

      // Update in-memory activity tracking (cap size at 1000)
      if (sessionActivityMemory.size > 1000) {
        const oldestKey = sessionActivityMemory.keys().next().value;
        if (oldestKey) sessionActivityMemory.delete(oldestKey);
      }
      sessionActivityMemory.set(payload.sessionId, {
        lastObserved: now,
        lastWriteAttempt: newWriteAttempt
      });

      const validatedUser: User = { id: payload.userId, username: session.username || "", role: (session.role || payload.role) as any, sessionId: payload.sessionId };

      // Micro-cache user authentication (default 30 seconds, configurable via AUTH_CACHE_TTL_SEC)
      const cacheTtlSec = parseInt(String(env.AUTH_CACHE_TTL_SEC || "30"), 10) || 30;
      if (authUserMemoryCache.size > 100) {
        const oldestKey = authUserMemoryCache.keys().next().value;
        if (oldestKey) authUserMemoryCache.delete(oldestKey);
      }
      authUserMemoryCache.set(payload.sessionId, {
        user: validatedUser,
        expiresAt: Date.now() + cacheTtlSec * 1000,
        sessionExpiresAt: session.expires_at,
        absoluteExpiresAt,
        hasPin: Boolean(session.pin_hash),
        inactivityTimeoutSec: (session.session_lock_timeout || 15) * 60,
      });

      return validatedUser;
    }
  } catch (e) {
    // Ignore verification errors and return null
  }
  return null;
}

/**
 * Validates CSRF double submit cookie against the request header.
 */
export function validateCsrf(request: Request): boolean {
  const cookieHeader = request.headers.get("Cookie") || "";
  const csrfCookie = readCsrfCookie(cookieHeader);
  const csrfHeader = request.headers.get("X-CSRF-Token");
  return !!csrfCookie && !!csrfHeader && csrfCookie === csrfHeader;
}
