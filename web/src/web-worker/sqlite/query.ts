/**
 * @file query.ts
 * @description Dynamic query compilation, parameter binding, multi-column search,
 * action categorization stats, and paginated log retrieval for local SQLite storage.
 */

import { getDatabase } from './database';
import { resolveEffectiveLogsSource } from './querySource';
import type {
  WorkerQueryLogsParams,
  WorkerQueryResult,
  WorkerLogEntry,
  ActionSummaryStats,
} from './types';

/**
 * Executes a filtered, paginated query against local_logs (merged with volatile `mem_plain` under E2EE)
 * with total counts and action breakdown.
 *
 * @param params - Search, filter, boundary, and pagination options.
 * @returns WorkerQueryResult containing matched log records, total count, and action summary stats.
 */
export function handleQueryLogs(params: WorkerQueryLogsParams): WorkerQueryResult {
  const db = getDatabase();
  const {
    profileId,
    search,
    action,
    accessPointId,
    destCountry,
    isp,
    since,
    until,
    before,
    limit,
    offset = 0
  } = params;

  const src = resolveEffectiveLogsSource(db, profileId);
  const tsCol = src.col('timestamp');
  const idCol = src.col('id');
  const actionCol = src.col('action');
  const domainCol = src.col('domain');
  const clientIpCol = src.col('client_ip');
  const reasonCol = src.col('reason');
  const destCountryCol = src.col('dest_country');
  const destIspCol = src.col('dest_isp');

  const conditions: string[] = [`${src.col('profile_id')} = ?`];
  const binds: (string | number)[] = [...src.cteBinds, profileId];

  if (since !== undefined) {
    conditions.push(`${tsCol} >= ?`);
    binds.push(since);
  }
  if (until !== undefined) {
    conditions.push(`${tsCol} <= ?`);
    binds.push(until);
  }
  if (before !== undefined) {
    conditions.push(`${tsCol} < ?`);
    binds.push(before);
  }
  if (action && action !== 'ALL') {
    conditions.push(`${actionCol} = ?`);
    binds.push(action);
  }
  if (accessPointId) {
    conditions.push(`${src.col('access_point_id')} = ?`);
    binds.push(accessPointId);
  }
  if (destCountry) {
    conditions.push(`${destCountryCol} = ?`);
    binds.push(destCountry);
  }
  if (isp) {
    conditions.push(`${destIspCol} = ?`);
    binds.push(isp);
  }
  if (search && search.trim()) {
    conditions.push(`(${domainCol} LIKE ? OR ${clientIpCol} LIKE ? OR ${reasonCol} LIKE ?)`);
    const likePattern = `%${search.trim()}%`;
    binds.push(likePattern, likePattern, likePattern);
  }

  const whereClause = conditions.join(' AND ');

  // 1. Get total count
  const countObj = db.selectObject(
    `${src.ctePrefix} SELECT count(*) as total FROM ${src.fromClause} WHERE ${whereClause};`,
    binds
  ) as { total?: number } | undefined;
  const total = countObj?.total ? Number(countObj.total) : 0;

  // 2. Calculate action summary stats (PASS, BLOCK, REDIRECT)
  const stats: ActionSummaryStats = { total: 0, pass: 0, block: 0, redirect: 0 };
  const statStmt = db.prepare(
    `${src.ctePrefix} SELECT ${actionCol} as action, count(*) as count FROM ${src.fromClause} WHERE ${whereClause} GROUP BY ${actionCol};`
  );
  try {
    statStmt.bind(binds);
    while (statStmt.step()) {
      const row = statStmt.get<{ action: string; count: number }>({});
      const cnt = Number(row.count) || 0;
      stats.total += cnt;
      if (row.action === 'PASS') stats.pass = cnt;
      else if (row.action === 'BLOCK') stats.block = cnt;
      else if (row.action === 'REDIRECT') stats.redirect = cnt;
    }
  } finally {
    statStmt.finalize();
  }

  // 3. Get paginated rows
  const queryBinds: (string | number)[] = [...binds, limit, offset];
  const rows: WorkerLogEntry[] = [];

  const stmt = db.prepare(`
    ${src.ctePrefix}
    SELECT ${src.selectAllColumns} FROM ${src.fromClause}
    WHERE ${whereClause}
    ORDER BY ${tsCol} DESC, ${idCol} DESC
    LIMIT ? OFFSET ?;
  `);

  try {
    stmt.bind(queryBinds);
    while (stmt.step()) {
      rows.push(stmt.get<WorkerLogEntry>({}));
    }
  } finally {
    stmt.finalize();
  }

  return { rows, total, stats };
}
