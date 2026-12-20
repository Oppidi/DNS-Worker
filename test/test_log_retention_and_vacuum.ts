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
