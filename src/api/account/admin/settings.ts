/**
 * @file settings.ts
 * @description Admin REST API handler for system settings (`/api/admin/settings`)
 * with allowlisting, strict type/range validation, and environment-backed defaults.
 */

import { Env } from "../../../types";
import { SystemSettingsModel } from "../../../models/systemSettings";
import {
  ALLOWED_ADMIN_SETTINGS_KEYS,
  buildSystemSettingDefaults,
  validateAndNormalizeAdminSetting,
} from "../../../lib/runtimeSettings";

/**
 * Handles `/api/admin/settings` and `/api/admin/settings/defaults`.
 * - `GET /api/admin/settings`: returns persisted DB settings map (`Record<string, string>`).
 * - `GET /api/admin/settings/defaults`: returns `{ settings, defaults }` showing env/built-in defaults.
 * - `PATCH /api/admin/settings`: validates and upserts overrides; empty string clears override back to env default.
 */
export async function handleAdminSettingsRequest(
  request: Request,
  env: Env,
  pathParts?: string[]
): Promise<Response> {
  const systemSettings = new SystemSettingsModel(env.DB);
  const subResource = pathParts?.[3];

  if (request.method === 'GET' && subResource === 'defaults') {
    const settings = await systemSettings.getAll();
    delete settings.jwt_secret;
    const defaults = buildSystemSettingDefaults(env);
    return new Response(JSON.stringify({ settings, defaults }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (request.method === 'GET') {
    const settings = await systemSettings.getAll();
    delete settings.jwt_secret;
    return new Response(JSON.stringify(settings), { headers: { 'Content-Type': 'application/json' } });
  }

  if (request.method === 'PATCH') {
    let body: Record<string, unknown> = {};
    try {
      body = await request.json() as Record<string, unknown>;
    } catch {
      return new Response("Invalid JSON payload", { status: 400 });
    }

    const toSet: Record<string, string> = {};
    const toDelete: string[] = [];

    for (const [key, value] of Object.entries(body)) {
      if (!ALLOWED_ADMIN_SETTINGS_KEYS.has(key)) continue;
      const result = validateAndNormalizeAdminSetting(key, value);
      if (!result.ok) {
        return new Response(JSON.stringify({ error: result.error }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (result.action === "delete") {
        toDelete.push(key);
      } else {
        toSet[key] = result.value;
      }
    }

    if (Object.keys(toSet).length > 0) {
      await systemSettings.setMany(toSet);
    }
    if (toDelete.length > 0) {
      await systemSettings.deleteMany(toDelete);
    }
    return new Response(JSON.stringify({ success: true }));
  }

  return new Response("Not Found", { status: 404 });
}
