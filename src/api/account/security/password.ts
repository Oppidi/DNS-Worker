import { Env, User, ExecutionContext } from "../../../types";
import { hashPassword, generateSessionHash } from "../../../utils/crypto";
import { UserModel } from "../../../models/user";
import { SessionModel } from "../../../models/session";
import { ActivityLogModel } from "../../../models/activityLog";
import { PASSWORD_REGEX, hasLeakedCredentialHeader } from "../../../utils/validator";
import { verifyUserReauth, ReauthPayload } from "./reauth";
import { invalidateAuthUserCache } from "../../../lib/middleware";

/**
 * Handles password management endpoints:
 * - POST /api/account/password (password change with multi-credential reauth)
 * - POST /api/account/migrate-password (password hash upgrade from v1 to v2)
 *
 * @param request - Inbound HTTP Request.
 * @param env - Cloudflare Worker environment bindings.
 * @param user - Current authenticated user.
 * @param pathParts - URL pathname components.
 * @param ctx - Execution context.
 * @returns Response indicating operation outcome.
 */
export async function handlePasswordRequest(
  request: Request,
  env: Env,
  user: User,
  pathParts: string[],
  _ctx: ExecutionContext
): Promise<Response> {
  const userModel = new UserModel(env.DB, env);
  const activityLog = new ActivityLogModel(env.DB);
  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";
  const userAgent = request.headers.get("User-Agent");
  const action = pathParts[2];
  const sessionHash = user.sessionId ? await generateSessionHash(user.sessionId, user.id) : null;

  // POST /api/account/password (password change supporting Old Password, Passkey, or TOTP)
  if (action === "password" && request.method === "POST") {
    if (hasLeakedCredentialHeader(request)) {
      return new Response("password_leaked", { status: 400 });
    }
    const body = (await request.json()) as { newPassword?: string } & ReauthPayload;
    const { newPassword } = body;
    if (!newPassword || !PASSWORD_REGEX.test(newPassword)) {
      return new Response("Password format error", { status: 400 });
    }
    const dbUser = await userModel.getById(user.id);
    if (!dbUser) return new Response("User not found", { status: 404 });

    const authResult = await verifyUserReauth(dbUser, body, env, request, { sessionId: user.sessionId });
    if (!authResult.success) {
      await activityLog.record(user.id, "password_change_fail", clientIp, userAgent, { reason: authResult.reason }, sessionHash);
      return new Response(authResult.error || "Authentication failed", { status: 400 });
    }

    const hashedPassword = await hashPassword(newPassword, 3);
    await userModel.updatePassword(user.id, hashedPassword, 3);
    // Revoke all other sessions on password change so stolen tokens cannot persist
    const sessionModel = new SessionModel(env.DB);
    const sessions = await sessionModel.getSessionsByUser(user.id);
    for (const s of sessions) {
      if (s.id !== user.sessionId) {
        await sessionModel.deleteSession(s.id);
        invalidateAuthUserCache(s.id);
      }
    }
    await activityLog.record(user.id, "password_change_success", clientIp, userAgent, { method: authResult.method }, sessionHash);
    return new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  // POST /api/account/migrate-password (password migration to v3)
  if (action === "migrate-password" && request.method === "POST") {
    if (hasLeakedCredentialHeader(request)) {
      return new Response("password_leaked", { status: 400 });
    }
    const body = (await request.json()) as { newPassword?: string; clientHash?: string } & ReauthPayload;
    const rawCandidate = body.newPassword || body.clientHash;
    if (!rawCandidate) {
      return new Response("Missing password", { status: 400 });
    }
    const dbUser = await userModel.getById(user.id);
    if (!dbUser) return new Response("User not found", { status: 404 });

    // Enforce re-authentication verification: must provide valid credentials (e.g. oldPassword)
    const authResult = await verifyUserReauth(dbUser, body, env, request, { sessionId: user.sessionId });
    if (!authResult.success) {
      await activityLog.record(user.id, "password_change_fail", clientIp, userAgent, { reason: authResult.reason, flow: "migration" }, sessionHash);
      return new Response(authResult.error || "Authentication failed", { status: 400 });
    }

    if ((dbUser.password_version ?? 1) < 3) {
      const targetPassword = body.newPassword || body.oldPassword || body.password || rawCandidate;
      const hashedPassword = await hashPassword(targetPassword, 3);
      await userModel.updatePassword(user.id, hashedPassword, 3);
      await activityLog.record(user.id, "password_change_success", clientIp, userAgent, { method: "migration" }, sessionHash);
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  return new Response("Not Found", { status: 404 });
}
