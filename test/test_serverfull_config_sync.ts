/**
 * @file test_serverfull_config_sync.ts
 * @description Unit tests for Serverfull single-file env loading, block-based `.env.serverfull`
 * missing-field auto-sync, and default editor command parsing.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ENV_SERVERFULL_TEMPLATE,
  extractDefinedEnvKeys,
  parseEnvTemplateBlocks,
  syncMissingEnvFields,
} from '../src/serverfull/defaults';
import { loadEnvFiles, parseDotEnv } from '../src/serverfull/envLoader';
import { parseEditorCommand } from '../src/serverfull/commands/configCmd';

async function runTests(): Promise<void> {
  console.log('>>> [TEST] Running Serverfull Config Block Sync & Single-File Load Tests...');

  // 1. Parse canonical .env.serverfull into blocks
  console.log('1. Testing parseEnvTemplateBlocks on canonical .env.serverfull...');
  {
    const blocks = parseEnvTemplateBlocks(DEFAULT_ENV_SERVERFULL_TEMPLATE);
    const keys = blocks.map((b) => b.key);
    assert.strictEqual(keys.includes('SERVERFULL_HOST'), true);
    assert.strictEqual(keys.includes('SERVERFULL_DOT_DOMAIN'), true);
    assert.strictEqual(keys.includes('KEK_v1'), true);
    assert.strictEqual(keys.includes('PRESET_UPSTREAMS'), true);
    assert.strictEqual(keys.includes('PRESET_EXTERNAL_FILTERS'), true);
    assert.strictEqual(keys.includes('PRESET_ECH_FRONTING_DOMAINS'), true);
    assert.strictEqual(keys.includes('DEMO_DOMAIN'), true);

    const upstreamBlock = blocks.find((b) => b.key === 'PRESET_UPSTREAMS');
    assert.ok(upstreamBlock && upstreamBlock.rawBlock.includes('"""'));
    const parsedBlock = parseDotEnv(upstreamBlock.rawBlock);
    const upstreamEntries = JSON.parse(parsedBlock.PRESET_UPSTREAMS || '[]') as Array<{ url: string }>;
    assert.ok(
      upstreamEntries.some((entry) => {
        try {
          return new URL(entry.url).hostname === 'cloudflare-dns.com';
        } catch {
          return false;
        }
      }),
      'Parsed PRESET_UPSTREAMS block should contain cloudflare-dns.com hostname'
    );
    assert.strictEqual(upstreamBlock.rawBlock.startsWith('# ---'), false, 'Section header should not attach to block');
    console.log(`   ✓ Parsed ${blocks.length} template blocks cleanly.`);
  }

  // 2. extractDefinedEnvKeys handles active, commented, and multiline JSON blocks
  console.log('2. Testing extractDefinedEnvKeys...');
  {
    const sampleEnv = [
      'SERVERFULL_HOST=127.0.0.1',
      '# SERVERFULL_DOT_DOMAIN=dns.example.com',
      '# KEK_v1=placeholder',
      'PRESET_UPSTREAMS="""',
      '[{"label": "TEST=VALUE", "url": "https://1.1.1.1/dns-query"}]',
      '"""',
    ].join('\n');
    const extracted = extractDefinedEnvKeys(sampleEnv);
    assert.strictEqual(extracted.has('SERVERFULL_HOST'), true);
    assert.strictEqual(extracted.has('SERVERFULL_DOT_DOMAIN'), true);
    assert.strictEqual(extracted.has('KEK_v1'), true);
    assert.strictEqual(extracted.has('PRESET_UPSTREAMS'), true);
    assert.strictEqual(extracted.has('TEST'), false);
    console.log('   ✓ extractDefinedEnvKeys passed.');
  }

  // 3. syncMissingEnvFields appends missing blocks cleanly and stays idempotent
  console.log('3. Testing block-based syncMissingEnvFields...');
  {
    const miniTemplate = [
      '# Listening port',
      'PORT_NUM=10080',
      '',
      '# Optional token',
      '# OPT_TOKEN=secret',
      '',
      '# Preset JSON',
      'PRESETS="""',
      '["a", "b"]',
      '"""',
      '',
      '# Newly added toggle',
      'NEW_FEATURE_ENABLED=true',
    ].join('\n');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns_worker_sync_test_'));
    const envPath = path.join(tmpDir, '.env');
    try {
      fs.writeFileSync(
        envPath,
        '# Custom user header\nPORT_NUM=9090\n# OPT_TOKEN=keep-commented\n',
        'utf-8'
      );

      const dryRes = syncMissingEnvFields(envPath, { dryRun: true, templateContent: miniTemplate });
      assert.deepStrictEqual(dryRes.addedKeys, ['PRESETS', 'NEW_FEATURE_ENABLED']);
      assert.strictEqual(fs.readFileSync(envPath, 'utf-8').includes('NEW_FEATURE_ENABLED'), false);

      const applyRes = syncMissingEnvFields(envPath, { templateContent: miniTemplate });
      assert.deepStrictEqual(applyRes.addedKeys, ['PRESETS', 'NEW_FEATURE_ENABLED']);

      const updated = fs.readFileSync(envPath, 'utf-8');
      assert.strictEqual(updated.includes('PORT_NUM=9090'), true, 'Existing custom value must remain intact');
      assert.strictEqual(updated.includes('# OPT_TOKEN=keep-commented'), true, 'Commented user key must stay untouched');
      assert.strictEqual(updated.includes('PRESETS="""\n["a", "b"]\n"""'), true, 'Multiline block must sync intact');
      assert.strictEqual(updated.includes('# Newly added toggle\nNEW_FEATURE_ENABLED=true'), true);

      // Re-running is strictly idempotent
      const secondRun = syncMissingEnvFields(envPath, { templateContent: miniTemplate });
      assert.deepStrictEqual(secondRun.addedKeys, []);
      assert.strictEqual(fs.readFileSync(envPath, 'utf-8'), updated);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('   ✓ Block-based syncMissingEnvFields & idempotency passed.');
  }

  // 4. loadEnvFiles returns a single loaded file and auto-syncs missing fields before loading
  console.log('4. Testing loadEnvFiles single-file resolution & pre-load sync...');
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns_worker_loader_test_'));
    const envPath = path.join(tmpDir, '.env');
    const prevCacheSize = process.env.DNS_CACHE_SIZE;
    delete process.env.DNS_CACHE_SIZE;

    try {
      fs.writeFileSync(envPath, 'SERVERFULL_HOST=127.0.0.1\n', 'utf-8');
      const loaded = loadEnvFiles(tmpDir);

      assert.strictEqual(loaded.length, 1, `Expected exactly 1 loaded config file, got ${JSON.stringify(loaded)}`);
      assert.strictEqual(loaded[0], envPath);

      const syncedContent = fs.readFileSync(envPath, 'utf-8');
      assert.strictEqual(syncedContent.includes('SERVERFULL_HOST=127.0.0.1'), true);
      assert.strictEqual(syncedContent.includes('DNS_CACHE_SIZE=20000'), true);
      assert.strictEqual(process.env.DNS_CACHE_SIZE, '20000');
    } finally {
      if (prevCacheSize === undefined) {
        delete process.env.DNS_CACHE_SIZE;
      } else {
        process.env.DNS_CACHE_SIZE = prevCacheSize;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('   ✓ Single-file loadEnvFiles & pre-load sync passed.');
  }

  // 5. Editor command tokenization
  console.log('5. Testing parseEditorCommand...');
  {
    assert.deepStrictEqual(parseEditorCommand('nano'), { cmd: 'nano', args: [] });
    assert.deepStrictEqual(parseEditorCommand('code --wait'), { cmd: 'code', args: ['--wait'] });
    assert.deepStrictEqual(parseEditorCommand('"C:\\Tools\\Editor\\ed.exe" -n'), {
      cmd: 'C:\\Tools\\Editor\\ed.exe',
      args: ['-n'],
    });
    console.log('   ✓ parseEditorCommand passed.');
  }

  console.log('All Serverfull config sync & load tests passed!');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
