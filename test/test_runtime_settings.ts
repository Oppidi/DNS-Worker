import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NodeD1Database, runMigrations } from '../src/serverfull/db';
import {
  ALLOWED_ADMIN_SETTINGS_KEYS,
  applySystemSettingsOverlay,
  buildSystemSettingDefaults,
  getBaseEnv,
  resolveEffectiveEnv,
  validateAndNormalizeAdminSetting,
} from '../src/lib/runtimeSettings';
import { handleAdminSettingsRequest } from '../src/api/account/admin/settings';
import { SystemSettingsModel } from '../src/models/systemSettings';
import type { Env } from '../src/types';

async function main(): Promise<void> {
  console.log('>>> [TEST] Running Runtime System Settings Tests...');

  // 1. FAIL_OPEN_UPSTREAM must NEVER be editable via /system DB settings
  assert.equal(ALLOWED_ADMIN_SETTINGS_KEYS.has('fail_open_upstream'), false);
  assert.equal(ALLOWED_ADMIN_SETTINGS_KEYS.has('jwt_secret'), false);
  assert.equal(ALLOWED_ADMIN_SETTINGS_KEYS.has('kek_v1'), false);

  // 2. Validation rules (ranges, enums, booleans, JSON presets, empty-string reset)
  assert.deepEqual(validateAndNormalizeAdminSetting('max_profiles_per_user', '25'), {
    ok: true,
    action: 'set',
    value: '25',
  });
  assert.deepEqual(validateAndNormalizeAdminSetting('max_profiles_per_user', ''), {
    ok: true,
    action: 'delete',
  });
  assert.equal(validateAndNormalizeAdminSetting('max_profiles_per_user', '0').ok, false);
  assert.equal(validateAndNormalizeAdminSetting('min_http_version', '2').ok, true);
  assert.equal(validateAndNormalizeAdminSetting('min_http_version', '9').ok, false);
  assert.deepEqual(validateAndNormalizeAdminSetting('dnssec_validation', '0'), {
    ok: true,
    action: 'set',
    value: 'false',
  });
  assert.equal(validateAndNormalizeAdminSetting('preset_upstreams', 'not-json').ok, false);
  assert.equal(validateAndNormalizeAdminSetting('preset_upstreams', '[{"label":"OnlyLabel"}]').ok, false);
  assert.equal(
    validateAndNormalizeAdminSetting('preset_upstreams', '[{"label":"Quad9","url":"https://dns.quad9.net/dns-query"}]').ok,
    true
  );
  assert.equal(
    validateAndNormalizeAdminSetting('preset_ech_fronting_domains', '["cloudflare-ech.com"]').ok,
    true
  );
  assert.equal(
    validateAndNormalizeAdminSetting('preset_ech_fronting_domains', '[123]').ok,
    false
  );

  // 3. Overlay keeps FAIL_OPEN_UPSTREAM untouched and preserves raw baseEnv lookup
  const baseEnv = {
    FAIL_OPEN_UPSTREAM: 'tls://emergency.example',
    MAX_PROFILES_PER_USER: '10',
    SUBSTITUTE_DOMAIN: 'env-default.example',
  } as unknown as Env;
  const overlaid = applySystemSettingsOverlay(baseEnv, {
    max_profiles_per_user: '42',
    substitute_domain: 'db-override.example',
    fail_open_upstream: 'tls://attacker.example',
  });
  assert.equal(overlaid.MAX_PROFILES_PER_USER, '42');
  assert.equal(overlaid.SUBSTITUTE_DOMAIN, 'db-override.example');
  assert.equal(overlaid.FAIL_OPEN_UPSTREAM, 'tls://emergency.example', 'FAIL_OPEN_UPSTREAM must never be overridden');
  assert.equal(getBaseEnv(overlaid), baseEnv);
  assert.equal(buildSystemSettingDefaults(overlaid).max_profiles_per_user, '10');
  assert.equal(buildSystemSettingDefaults(overlaid).substitute_domain, 'env-default.example');

  // 4. End-to-end DB + /api/admin/settings PATCH / GET /defaults / delete-reset
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-worker-runtime-settings-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  try {
    runMigrations(rawDb, path.resolve(process.cwd(), 'migrations'));
    const d1 = new NodeD1Database(rawDb, dbPath);
    SystemSettingsModel.clearMemoryCache();

    const env = {
      DB: d1,
      FAIL_OPEN_UPSTREAM: 'tls://emergency.example',
      MAX_PROFILES_PER_USER: '12',
      DNSSEC_VALIDATION: 'true',
      LOG_CLEANUP_BATCH_LIMIT: '50000',
    } as unknown as Env;

    const patchRes = await handleAdminSettingsRequest(
      new Request('https://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          max_profiles_per_user: '30',
          dnssec_validation: 'false',
          preset_ech_fronting_domains: '["custom-ech.example"]',
          fail_open_upstream: 'tls://ignored.example',
        }),
      }),
      env,
      ['api', 'admin', 'settings']
    );
    assert.equal(patchRes.status, 200);

    const eff = await resolveEffectiveEnv(env);
    assert.equal(eff.MAX_PROFILES_PER_USER, '30');
    assert.equal(eff.DNSSEC_VALIDATION, 'false');
    assert.equal(eff.PRESET_ECH_FRONTING_DOMAINS, '["custom-ech.example"]');
    assert.equal(eff.FAIL_OPEN_UPSTREAM, 'tls://emergency.example');

    const defaultsRes = await handleAdminSettingsRequest(
      new Request('https://localhost/api/admin/settings/defaults'),
      eff,
      ['api', 'admin', 'settings', 'defaults']
    );
    assert.equal(defaultsRes.status, 200);
    const body = (await defaultsRes.json()) as {
      settings: Record<string, string>;
      defaults: Record<string, string>;
    };
    assert.equal(body.settings.max_profiles_per_user, '30');
    assert.equal(body.defaults.max_profiles_per_user, '12', 'Defaults endpoint must return raw env fallback');

    // Reset max_profiles_per_user via empty string -> reverts back to env default 12
    const resetRes = await handleAdminSettingsRequest(
      new Request('https://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_profiles_per_user: '' }),
      }),
      env,
      ['api', 'admin', 'settings']
    );
    assert.equal(resetRes.status, 200);
    const effAfterReset = await resolveEffectiveEnv(env);
    assert.equal(effAfterReset.MAX_PROFILES_PER_USER, '12');

    // Reject invalid JSON preset with HTTP 400
    const badRes = await handleAdminSettingsRequest(
      new Request('https://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset_upstreams: '{bad' }),
      }),
      env,
      ['api', 'admin', 'settings']
    );
    assert.equal(badRes.status, 400);

    console.log('[PASS] test_runtime_settings.ts');
  } finally {
    SystemSettingsModel.clearMemoryCache();
    rawDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] test_runtime_settings.ts:', err);
  process.exit(1);
});
