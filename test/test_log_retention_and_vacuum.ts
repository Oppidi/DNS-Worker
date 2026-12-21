import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NodeD1Database, runMigrations } from '../src/serverfull/db';
import { LogModel } from '../src/models/log';

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-worker-retention-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const rawDb = new DatabaseSync(dbPath);

  try {
    runMigrations(rawDb, path.resolve(process.cwd(), 'migrations'));
    const d1 = new NodeD1Database(rawDb, dbPath);

    const nowSec = Math.floor(Date.now() / 1000);
    const profileId = 'prof-retention-test';

    await d1.prepare(
      'INSERT INTO users (id, username, hashed_password, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('user-1', 'tester', 'hash', 'admin', nowSec).run();

    await d1.prepare(
      'INSERT INTO profiles (id, owner_id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(profileId, 'user-1', 'Default', JSON.stringify({ log_retention_days: 7 }), nowSec, nowSec).run();

    const logModel = new LogModel(d1);

    // Insert 2,500 expired logs (10 days old) and 20 recent logs (1 day old)
    const oldTs = nowSec - 10 * 24 * 3600;
    const recentTs = nowSec - 1 * 24 * 3600;
    const padding = 'x'.repeat(256);

    const insertStmts = [];
    for (let i = 0; i < 2500; i++) {
      insertStmts.push(
        logModel.createInsertStatement({
          profile_id: profileId,
          timestamp: oldTs - i,
          id: oldTs * 1000 + i,
          client_ip: '1.2.3.4',
          geo_country: 'US',
          domain: `expired-${i}.example.com`,
          record_type: 'A',
          action: 'PASS',
          answer: padding,
        })
      );
    }
    for (let i = 0; i < 20; i++) {
      insertStmts.push(
        logModel.createInsertStatement({
          profile_id: profileId,
          timestamp: recentTs - i,
          id: recentTs * 1000 + i,
          client_ip: '1.2.3.4',
          geo_country: 'US',
          domain: `recent-${i}.example.com`,
          record_type: 'A',
          action: 'PASS',
          answer: '1.1.1.1',
        })
      );
    }
    for (let i = 0; i < insertStmts.length; i += 200) {
      await d1.batch(insertStmts.slice(i, i + 200));
    }

    // 1. Verify cleanupGlobal with dailyBudget = 0 deletes all 2,500 expired logs (exceeding old 1,000 batchLimit)
    const deletedCount = await logModel.cleanupGlobal(30, 50000, 0);
    assert.equal(deletedCount, 2500, 'Expected cleanupGlobal to delete all 2,500 expired logs');

    const remainingRow = await d1.prepare('SELECT COUNT(*) AS cnt FROM logs WHERE profile_id = ?')
      .bind(profileId)
      .first<{ cnt: number }>();
    assert.equal(Number(remainingRow?.cnt), 20, 'Expected all 20 recent logs to be preserved');

    // 2. Verify vacuumIfNeeded reclaims free pages after bulk deletion
    const vacuumed = d1.vacuumIfNeeded(64 * 1024 * 1024, 0.1);
    assert.equal(vacuumed, true, 'Expected vacuumIfNeeded to execute VACUUM when freelist exceeds 10%');

    const freelistAfter = rawDb.prepare('PRAGMA freelist_count;').get() as { freelist_count?: number };
    assert.equal(Number(freelistAfter?.freelist_count || 0), 0, 'Expected freelist_count to be 0 after VACUUM');

    // 3. Verify vacuumIfNeeded skips VACUUM when there are no free pages
    const secondVacuum = d1.vacuumIfNeeded(64 * 1024 * 1024, 0.1);
    assert.equal(secondVacuum, false, 'Expected vacuumIfNeeded to skip when freelist is empty');

    // 4. Verify deleteByProfile removes logs in chunks and leaves WAL empty/truncated
    const moreStmts = [];
    for (let i = 0; i < 6000; i++) {
      moreStmts.push(
        logModel.createInsertStatement({
          profile_id: profileId,
          timestamp: recentTs - i,
          id: (recentTs + 100) * 1000 + i,
          client_ip: '1.2.3.4',
          geo_country: 'US',
          domain: `chunk-${i}.example.com`,
          record_type: 'A',
          action: 'PASS',
          answer: padding,
        })
      );
    }
    for (let i = 0; i < moreStmts.length; i += 200) {
      await d1.batch(moreStmts.slice(i, i + 200));
    }
    const deletedOk = await logModel.deleteByProfile(profileId);
    assert.equal(deletedOk, true, 'Expected deleteByProfile to succeed');
    const afterDeleteRow = await d1.prepare('SELECT COUNT(*) AS cnt FROM logs WHERE profile_id = ?')
      .bind(profileId)
      .first<{ cnt: number }>();
    assert.equal(Number(afterDeleteRow?.cnt), 0, 'Expected all profile logs to be deleted');
    d1.vacuum();
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      assert.equal(fs.statSync(walPath).size, 0, 'Expected WAL file to be truncated to 0 bytes after vacuum');
    }

    // 5. Verify low-disk eviction deletes oldest rows matching last 24h volume and leaves zero orphans
    const oldKeyTs = nowSec - 3 * 86400;
    const recentKeyTs = nowSec - 3600;
    await d1.prepare(
      'INSERT INTO kem_keys (id, profile_id, kem_ct, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('kem-old', profileId, Buffer.from([1, 2, 3]), oldKeyTs, oldKeyTs + 3600).run();
    await d1.prepare(
      'INSERT INTO kem_keys (id, profile_id, kem_ct, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('kem-recent', profileId, Buffer.from([4, 5, 6]), recentKeyTs, recentKeyTs + 3600).run();

    // Insert an orphan hourly_rollup row belonging to a non-existent profile
    await d1.prepare(
      'INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind('deleted-prof', 'action', oldKeyTs, 'PASS', '', '', 5).run();

    const evictSeed = [];
    for (let i = 0; i < 300; i++) {
      evictSeed.push(
        logModel.createInsertStatement({
          profile_id: profileId,
          timestamp: oldKeyTs + i,
          id: (oldKeyTs + i) * 1000 + i,
          client_ip: '1.2.3.4',
          geo_country: 'US',
          domain: `evict-old-${i}.example.com`,
          record_type: 'A',
          action: 'PASS',
          kem_key_id: 'kem-old',
        })
      );
    }
    for (let i = 0; i < 120; i++) {
      evictSeed.push(
        logModel.createInsertStatement({
          profile_id: profileId,
          timestamp: recentKeyTs + i,
          id: (recentKeyTs + i) * 1000 + i,
          client_ip: '1.2.3.4',
          geo_country: 'US',
          domain: `evict-recent-${i}.example.com`,
          record_type: 'A',
          action: 'PASS',
          kem_key_id: 'kem-recent',
        })
      );
    }
    for (let i = 0; i < evictSeed.length; i += 200) {
      await d1.batch(evictSeed.slice(i, i + 200));
    }

    const evict1 = await logModel.evictOldestForLowDisk();
    assert.equal(evict1.rowsLast24h, 120, 'Expected rowsLast24h to count 120 logs from last 24h');
    assert.equal(evict1.deletedLogs, 120, 'Expected first eviction to remove 120 oldest logs');
    assert.equal(evict1.deletedOrphanRollups, 1, 'Expected orphan hourly_rollup row to be cleaned up');
    assert.equal(evict1.deletedOrphanKeys, 0, 'Expected kem-old to be preserved while 180 old logs still reference it');

    // Evict the remaining 180 old logs -> kem-old should now be cleaned up with zero orphans
    const evict2 = await logModel.evictOldestForLowDisk(180);
    assert.equal(evict2.deletedLogs, 180, 'Expected second eviction to remove remaining 180 old logs');
    assert.equal(evict2.deletedOrphanKeys, 1, 'Expected kem-old to be purged once zero logs reference it');

    const kemOldRow = await d1.prepare('SELECT id FROM kem_keys WHERE id = ?').bind('kem-old').first<{ id: string } | null>();
    const kemRecentRow = await d1.prepare('SELECT id FROM kem_keys WHERE id = ?').bind('kem-recent').first<{ id: string } | null>();
    assert.equal(kemOldRow, null, 'Expected kem-old to be deleted');
    assert.ok(kemRecentRow, 'Expected kem-recent to be preserved');

    console.log('[PASS] test_log_retention_and_vacuum.ts');
  } finally {
    rawDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] test_log_retention_and_vacuum.ts:', err);
  process.exit(1);
});
