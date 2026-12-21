import { Env, Profile, ProfileSettings } from "../../types";
import { AccessPointModel } from "../../models/accessPoint";
import { ListModel } from "../../models/list";
import { ProfileModel } from "../../models/profile";
import { RuleModel } from "../../models/rule";
import { generateId } from "../auth";
import { syncProfileKeysToDo, upsertAccessKeysInDo } from "../accessKeyRegistry";
import { getDefaultUpstreamUrl } from "../../constants/presets";
import {
  DEFAULT_DEMO_DOMAIN,
  DEMO_ACCESS_POINT_SPECS,
  DEMO_EXTERNAL_LISTS,
  DemoRuleSpec,
} from "../demoConfig";

/**
 * Resolves or creates the companion secondary demo Profiles ("Office Network" & "Kids Safe")
 * alongside the primary Profile.
 */
export async function ensureDemoProfiles(
  env: Env,
  userId: string,
  profileModel: ProfileModel
): Promise<{ primary: Profile; office: Profile; kids: Profile }> {
  let profiles = await profileModel.listByOwner(userId);
  const defaultUpstream = getDefaultUpstreamUrl(env);
  const baseSettings: ProfileSettings = {
    upstream: [defaultUpstream],
    ecs: { enabled: true, use_client_ip: true },
    log_retention_days: 7,
    skip_log_on_pass: false,
    default_policy: "ALLOW",
    best_effort_ech: { enabled: false, fronting_domain: "cloudflare-ech.com" },
  };

  if (profiles.length === 0) {
    const newId = generateId(6);
    await profileModel.create({
      id: newId,
      owner_id: userId,
      name: "Default",
      settings: baseSettings,
    });
    await syncProfileKeysToDo(env.DB, env, newId);
    profiles = await profileModel.listByOwner(userId);
  }

  const maxProfiles = Math.max(1, Number(env.MAX_PROFILES_PER_USER) || 10);
  const primary = profiles.find((p) => p.name === "Default") || profiles[0];
  let office = profiles.find((p) => p.name === "Office Network");
  let kids = profiles.find((p) => p.name === "Kids Safe");

  if (!office && profiles.length < maxProfiles) {
    const officeId = generateId(6);
    await profileModel.create({
      id: officeId,
      owner_id: userId,
      name: "Office Network",
      settings: { ...baseSettings, upstream: ["https://cloudflare-dns.com/dns-query"] },
    });
    await env.DB.prepare("UPDATE profiles SET created_at = ? WHERE id = ?")
      .bind(Math.max(1, primary.created_at - 120), officeId)
      .run();
    await syncProfileKeysToDo(env.DB, env, officeId);
    office = (await profileModel.getById(officeId)) || undefined;
    profiles = await profileModel.listByOwner(userId);
  }

  if (!kids && profiles.length < maxProfiles) {
    const kidsId = generateId(6);
    await profileModel.create({
      id: kidsId,
      owner_id: userId,
      name: "Kids Safe",
      settings: { ...baseSettings, upstream: ["https://family.cloudflare-dns.com/dns-query"] },
    });
    await env.DB.prepare("UPDATE profiles SET created_at = ? WHERE id = ?")
      .bind(Math.max(1, primary.created_at - 240), kidsId)
      .run();
    await syncProfileKeysToDo(env.DB, env, kidsId);
    kids = (await profileModel.getById(kidsId)) || undefined;
  }

  return {
    primary,
    office: office || primary,
    kids: kids || primary,
  };
}

/**
 * Seeds diverse device-type Access Points across user Profiles (plus an unbound Smart TV AP).
 */
export async function ensureDemoAccessPoints(
  env: Env,
  userId: string,
  profiles: { primary: Profile; office: Profile; kids: Profile },
  apModel: AccessPointModel
) {
  let currentAps = await apModel.getAccessPointsByOwner(userId);
  const maxAps = Math.max(1, Number(env.MAX_ACCESS_POINTS_PER_PROFILE) || 100);
  const existingNames = new Set(currentAps.map((ap) => ap.name.toLowerCase()));
  const missingSpecs = DEMO_ACCESS_POINT_SPECS.filter(
    (spec) => !existingNames.has(spec.name.toLowerCase())
  );

  if (missingSpecs.length > 0 && currentAps.length < maxAps) {
    const availableSlots = maxAps - currentAps.length;
    const specsToCreate = missingSpecs.slice(0, availableSlots);
    const createdForDo: {
      accessKey: string;
      profileId: string;
      ownerId: string;
      accessPointId: string;
      accessPointName: string;
      updatedAt: number;
    }[] = [];

    for (const spec of specsToCreate) {
      let targetProfileId: string | null = profiles.primary.id;
      if (spec.targetProfileRole === "office") targetProfileId = profiles.office.id;
      else if (spec.targetProfileRole === "kids") targetProfileId = profiles.kids.id;
      else if (spec.targetProfileRole === "unbound") targetProfileId = null;

      const created = await apModel.addAccessPointForOwner(
        userId,
        spec.name,
        targetProfileId,
        spec.deviceType
      );
      createdForDo.push({
        accessKey: created.token,
        profileId: targetProfileId || "default",
        ownerId: userId,
        accessPointId: created.id,
        accessPointName: created.name,
        updatedAt: created.updated_at,
      });
    }

    if (createdForDo.length > 0) {
      await upsertAccessKeysInDo(env, createdForDo);
    }
    currentAps = await apModel.getAccessPointsByOwner(userId);
  }
  // Backfill device_type on previously seeded Demo APs upgraded across migration 0075
  const specByName = new Map(DEMO_ACCESS_POINT_SPECS.map((s) => [s.name.toLowerCase(), s]));
  let updatedExistingDeviceType = false;
  for (const ap of currentAps) {
    const matched = specByName.get(ap.name.toLowerCase());
    if (matched && (!ap.device_type || ap.device_type === "other_device") && matched.deviceType !== "other_device") {
      await apModel.updateAccessPointByOwner(ap.id, userId, { device_type: matched.deviceType });
      updatedExistingDeviceType = true;
    }
  }
  if (updatedExistingDeviceType) {
    currentAps = await apModel.getAccessPointsByOwner(userId);
  }

  return currentAps;
}

/**
 * Seeds representative Custom Rules if the target Profile has no rules yet.
 */
export async function ensureDemoRules(
  ruleModel: RuleModel,
  profileId: string,
  specs: readonly DemoRuleSpec[],
  demoDomain: string
): Promise<void> {
  const existing = await ruleModel.getRules(profileId);
  if (existing.length > 0) return;

  const baseTs = Math.floor(Date.now() / 1000) - 3600;
  await ruleModel.addRulesBulk(
    profileId,
    specs.map((spec, idx) => ({
      type: spec.type,
      pattern: spec.pattern.replace(DEFAULT_DEMO_DOMAIN, demoDomain),
      include_subdomains: spec.include_subdomains,
      v_a: spec.v_a ?? undefined,
      v_aaaa: spec.v_aaaa ?? undefined,
      v_cname: spec.v_cname ? spec.v_cname.replace(DEFAULT_DEMO_DOMAIN, demoDomain) : undefined,
      v_txt: spec.v_txt ?? undefined,
      created_at: baseTs + idx * 60,
    }))
  );
}

/**
 * Seeds External Blocklist subscriptions and pre-populated metadata counts for FilteringView.
 */
export async function ensureDemoLists(
  env: Env,
  listModel: ListModel,
  primaryProfileId: string
): Promise<void> {
  const existing = await listModel.getLists(primaryProfileId);
  const existingProfileLists = existing.filter((l) => l.scope === "profile");
  if (existingProfileLists.length > 0) return;

  const nowSec = Math.floor(Date.now() / 1000);
  const syncedAt = nowSec - 1800;

  for (const spec of DEMO_EXTERNAL_LISTS) {
    const added = await listModel.addList(primaryProfileId, spec.url, false);
    if (added.id && !spec.enabled) {
      await env.DB.prepare("UPDATE lists SET enabled = 0 WHERE id = ?").bind(added.id).run();
    }
    await listModel.metadata.updateGlobalListMetadata(
      spec.url,
      syncedAt,
      `"demo-etag"`,
      syncedAt - 3600,
      null,
      spec.stats
    );
  }
}
