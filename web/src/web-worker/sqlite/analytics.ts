/**
 * @file analytics.ts
 * @description Analytical aggregation service extracting time-bucketed trends,
 * top allowed/blocked domain rankings, active clients, and geographic destinations from local SQLite.
 */

import { getDatabase } from './database';
import { resolveEffectiveLogsSource } from './querySource';
import type { WorkerAnalyticsParams, WorkerAnalyticsResult, WorkerQueryParamsISPs } from './types';

/**
 * Computes multi-dimensional analytics for a specific time range and profile,
 * seamlessly reading non-sensitive fields from L1 OPFS and decrypted details from volatile `mem_plain`.
 *
 * @param params - Analytics boundaries, bucket size, and optional access point filter.
 * @returns WorkerAnalyticsResult with summary, trend, top domains, clients, and destinations.
 */
export function handleQueryAnalytics(params: WorkerAnalyticsParams): WorkerAnalyticsResult {
  const db = getDatabase();
  const { profileId, since, until, bucketSec, accessPointId } = params;
  const src = resolveEffectiveLogsSource(db, profileId);

  const tsCol = src.col('timestamp');
  const actionCol = src.col('action');
  const domainCol = src.col('domain');
  const clientIpCol = src.col('client_ip');
  const geoCountryCol = src.col('geo_country');
  const destCountryCodeCol = src.col('dest_country_code');
  const destCountryCol = src.col('dest_country');
  const destGeoipCol = src.col('dest_geoip');

  let baseWhere = `${src.col('profile_id')} = ? AND ${tsCol} BETWEEN ? AND ?`;
  const baseBinds: (string | number)[] = [...src.cteBinds, profileId, since, until];
  if (accessPointId) {
    baseWhere += ` AND ${src.col('access_point_id')} = ?`;
    baseBinds.push(accessPointId);
  }

  // 1. Summary by Action
  const summaryRows: { action: string; count: number }[] = [];
  const summaryStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT ${actionCol} as action, count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere} 
    GROUP BY ${actionCol};
  `);
  try {
    summaryStmt.bind(baseBinds);
    while (summaryStmt.step()) {
      summaryRows.push(summaryStmt.get<{ action: string; count: number }>({}));
    }
  } finally {
    summaryStmt.finalize();
  }

  // 2. Timeline Trend
  const trendRows: { timestamp: number; action: string; count: number }[] = [];
  const trendStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT (${tsCol} / ?) * ? as bucket_ts, ${actionCol} as action, count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere} 
    GROUP BY bucket_ts, ${actionCol}
    ORDER BY bucket_ts ASC;
  `);
  try {
    trendStmt.bind([...src.cteBinds, bucketSec, bucketSec, profileId, since, until, ...(accessPointId ? [accessPointId] : [])]);
    while (trendStmt.step()) {
      const row = trendStmt.get<{ bucket_ts: number; action: string; count: number }>({});
      trendRows.push({ timestamp: row.bucket_ts, action: row.action, count: row.count });
    }
  } finally {
    trendStmt.finalize();
  }

  // 3. Top Allowed Domains (exclude un-decrypted placeholders)
  const topAllowed: { domain: string; count: number }[] = [];
  const allowedStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT ${domainCol} as domain, count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere}
      AND ${actionCol} IN ('PASS', 'REDIRECT')
      AND ${domainCol} IS NOT NULL AND ${domainCol} != '' AND ${domainCol} != '[Encrypted]'
    GROUP BY ${domainCol}
    ORDER BY count DESC 
    LIMIT 10;
  `);
  try {
    allowedStmt.bind(baseBinds);
    while (allowedStmt.step()) {
      topAllowed.push(allowedStmt.get<{ domain: string; count: number }>({}));
    }
  } finally {
    allowedStmt.finalize();
  }

  // 4. Top Blocked Domains (exclude un-decrypted placeholders)
  const topBlocked: { domain: string; count: number }[] = [];
  const blockedStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT ${domainCol} as domain, count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere}
      AND ${actionCol} = 'BLOCK'
      AND ${domainCol} IS NOT NULL AND ${domainCol} != '' AND ${domainCol} != '[Encrypted]'
    GROUP BY ${domainCol}
    ORDER BY count DESC 
    LIMIT 10;
  `);
  try {
    blockedStmt.bind(baseBinds);
    while (blockedStmt.step()) {
      topBlocked.push(blockedStmt.get<{ domain: string; count: number }>({}));
    }
  } finally {
    blockedStmt.finalize();
  }

  // 5. Client IPs (exclude un-decrypted placeholders)
  const clients: { client_ip: string; geo_country: string; count: number }[] = [];
  const clientStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT ${clientIpCol} as client_ip, COALESCE(NULLIF(${geoCountryCol}, ''), 'Unknown') as geo_country, count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere}
      AND ${clientIpCol} IS NOT NULL AND ${clientIpCol} != '' AND ${clientIpCol} != '[Encrypted]'
    GROUP BY ${clientIpCol}
    ORDER BY count DESC 
    LIMIT 10;
  `);
  try {
    clientStmt.bind(baseBinds);
    while (clientStmt.step()) {
      clients.push(clientStmt.get<{ client_ip: string; geo_country: string; count: number }>({}));
    }
  } finally {
    clientStmt.finalize();
  }

  // 6. Destinations
  const destinations: { country_code: string; country: string; count: number }[] = [];
  const destStmt = db.prepare(`
    ${src.ctePrefix}
    SELECT 
      UPPER(COALESCE(${destCountryCodeCol}, json_extract(${destGeoipCol}, '$.country_code'))) as country_code,
      MAX(COALESCE(${destCountryCol}, json_extract(${destGeoipCol}, '$.country'), 'Unknown')) as country,
      count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere} 
      AND (
        (${destCountryCodeCol} IS NOT NULL AND ${destCountryCodeCol} != '')
        OR
        (${destGeoipCol} IS NOT NULL AND ${destGeoipCol} LIKE '{%' AND json_extract(${destGeoipCol}, '$.country_code') IS NOT NULL AND json_extract(${destGeoipCol}, '$.country_code') != '')
      )
    GROUP BY country_code 
    ORDER BY count DESC 
    LIMIT 250;
  `);
  try {
    destStmt.bind(baseBinds);
    while (destStmt.step()) {
      const row = destStmt.get<{ country_code: string; country: string; count: number }>({});
      if (row && row.country_code) {
        destinations.push(row);
      }
    }
  } finally {
    destStmt.finalize();
  }

  return {
    summary: summaryRows,
    trend: trendRows,
    top_allowed: topAllowed,
    top_blocked: topBlocked,
    clients,
    destinations
  };
}

/**
 * Computes ISP distribution optionally filtered by country code from local SQLite.
 *
 * @param params - ISP query parameters.
 * @returns Array of ISP items with name and query count.
 */
export function handleQueryISPs(params: WorkerQueryParamsISPs): { name: string; count: number }[] {
  const db = getDatabase();
  const { profileId, countryCode, since, until, accessPointId, limit = 250 } = params;
  const src = resolveEffectiveLogsSource(db, profileId);

  const tsCol = src.col('timestamp');
  const destCountryCodeCol = src.col('dest_country_code');
  const destGeoipCol = src.col('dest_geoip');
  const destIspCol = src.col('dest_isp');

  let baseWhere = `${src.col('profile_id')} = ? AND ${tsCol} BETWEEN ? AND ?`;
  const baseBinds: (string | number)[] = [...src.cteBinds, profileId, since, until];

  if (accessPointId) {
    baseWhere += ` AND ${src.col('access_point_id')} = ?`;
    baseBinds.push(accessPointId);
  }

  if (countryCode) {
    baseWhere += ` AND (
      UPPER(COALESCE(NULLIF(${destCountryCodeCol}, ''), json_extract(${destGeoipCol}, '$.country_code'))) = ?
    )`;
    baseBinds.push(countryCode.toUpperCase());
  }

  baseWhere += ` AND (
    (${destIspCol} IS NOT NULL AND ${destIspCol} != '')
    OR
    (${destGeoipCol} IS NOT NULL AND ${destGeoipCol} LIKE '{%' AND (
      (json_extract(${destGeoipCol}, '$.isp') IS NOT NULL AND json_extract(${destGeoipCol}, '$.isp') != '')
      OR
      (json_extract(${destGeoipCol}, '$.org') IS NOT NULL AND json_extract(${destGeoipCol}, '$.org') != '')
    ))
  )`;

  const rows: { name: string; count: number }[] = [];
  const stmt = db.prepare(`
    ${src.ctePrefix}
    SELECT 
      COALESCE(NULLIF(${destIspCol}, ''), NULLIF(json_extract(${destGeoipCol}, '$.isp'), ''), NULLIF(json_extract(${destGeoipCol}, '$.org'), ''), 'Unknown') as name,
      count(*) as count 
    FROM ${src.fromClause}
    WHERE ${baseWhere}
    GROUP BY name 
    ORDER BY count DESC 
    LIMIT ?;
  `);

  try {
    stmt.bind([...baseBinds, limit]);
    while (stmt.step()) {
      const row = stmt.get<{ name: string; count: number }>({});
      if (row && row.name) {
        rows.push(row);
      }
    }
  } finally {
    stmt.finalize();
  }

  return rows;
}

