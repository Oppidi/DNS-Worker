import { Env } from "../../types";
import { AccessPointModel } from "../../models/accessPoint";
import { ListModel } from "../../models/list";
import { LogModel } from "../../models/log";
import { ProfileModel } from "../../models/profile";
import { RuleModel } from "../../models/rule";
import {
  DEFAULT_DEMO_DOMAIN,
  DEMO_KIDS_RULES,
  DEMO_PRIMARY_RULES,
  getDemoDomain,
  isDemoMode,
} from "../demoConfig";
import { ensureDemoPasskeysAndE2ee } from "../demoSecuritySeed";
import {
  ensureDemoAccessPoints,
  ensureDemoLists,
  ensureDemoProfiles,
  ensureDemoRules,
} from "./resources";
import { ensureDemoLogs, ensureDemoLogsForWindow } from "./logs";

export { DEFAULT_DEMO_DOMAIN, isDemoMode, getDemoDomain, ensureDemoLogsForWindow };

/** In-memory per-isolate guard preventing redundant demo-seeding queries across requests. */
const seededUsersInIsolate = new Set<string>();
const pendingSeedsInIsolate = new Map<string, Promise<void>>();

/**
 * Idempotently populates realistic demo data (Profiles, device Access Points, Custom Rules,
 * External Lists, and 24h DNS logs for `/stats` & `/logs`) when `DEMO_MODE` is enabled.
 *
 * @param env - Worker or Serverfull environment bindings.
 * @param userId - Authenticated user ID.
 */
export async function ensureDemoDataSeeded(env: Env, userId: string): Promise<void> {
  if (!isDemoMode(env) || !env.DB || !userId) return;
  if (seededUsersInIsolate.has(userId)) return;

  const existingPromise = pendingSeedsInIsolate.get(userId);
  if (existingPromise) {
    await existingPromise;
    return;
  }

  const runSeed = (async () => {
    try {
      const profileModel = new ProfileModel(env.DB);
      const apModel = new AccessPointModel(env.DB);
      const ruleModel = new RuleModel(env.DB);
      const listModel = new ListModel(env.DB);
      const logModel = new LogModel(env.DB);

      const profiles = await ensureDemoProfiles(env, userId, profileModel);
      const accessPoints = await ensureDemoAccessPoints(env, userId, profiles, apModel);
      const demoDomain = getDemoDomain(env);

      const uniqueProfiles = [profiles.primary, profiles.office, profiles.kids].filter(
        (p, idx, arr) => arr.findIndex((x) => x.id === p.id) === idx
      );

      await Promise.all([
        ensureDemoRules(ruleModel, profiles.primary.id, DEMO_PRIMARY_RULES, demoDomain),
        profiles.kids.id !== profiles.primary.id
          ? ensureDemoRules(ruleModel, profiles.kids.id, DEMO_KIDS_RULES, demoDomain)
          : Promise.resolve(),
        ensureDemoLists(env, listModel, profiles.primary.id),
        ensureDemoLogs(env, logModel, profiles.primary.id, accessPoints),
        ensureDemoPasskeysAndE2ee(env, userId, uniqueProfiles),
      ]);

      seededUsersInIsolate.add(userId);
    } catch (err) {
      console.warn(
        `[DemoMode] Failed seeding demo data for user ${userId}:`,
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      pendingSeedsInIsolate.delete(userId);
    }
  })();

  pendingSeedsInIsolate.set(userId, runSeed);
  await runSeed;
}
