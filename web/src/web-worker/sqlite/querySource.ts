/**
 * @file querySource.ts
 * @description Shared SQL source builder uniting persistent OPFS ciphertext (`main.local_logs`)
 * with volatile in-memory decrypted rows (`mem_plain.decrypted_logs`) for `query.ts` and `analytics.ts`.
 */

import { isCiphertextAtRestMode } from './database';
import type { SqliteDatabase } from './types';

export interface EffectiveLogsSource {
  ctePrefix: string;
  cteBinds: (string | number)[];
  fromClause: string;
  selectAllColumns: string;
  col: (column: string) => string;
}

const SENSITIVE_COLUMNS = new Set([
  'domain',
  'client_ip',
  'geo_country',
  'answer',
  'dest_geoip',
  'dest_country_code',
  'dest_country',
  'dest_isp',
  'ecs',
  'upstream',
  'reason',
]);

const EFFECTIVE_CTE_SQL = `
  WITH effective_logs AS (
    SELECT
      m.profile_id,
      m.timestamp,
      m.id,
      COALESCE(d.domain, m.domain) AS domain,
      m.record_type,
      m.protocol,
      m.action,
      COALESCE(d.reason, m.reason) AS reason,
      COALESCE(d.client_ip, m.client_ip) AS client_ip,
      COALESCE(d.geo_country, m.geo_country) AS geo_country,
      COALESCE(d.answer, m.answer) AS answer,
      COALESCE(d.dest_geoip, m.dest_geoip) AS dest_geoip,
      COALESCE(d.ecs, m.ecs) AS ecs,
      COALESCE(d.upstream, m.upstream) AS upstream,
      m.upstream_protocol,
      m.latency,
      m.ttl,
      m.access_point_id,
      m.access_point_name,
      COALESCE(d.dest_country_code, m.dest_country_code) AS dest_country_code,
      COALESCE(d.dest_country, m.dest_country) AS dest_country,
      COALESCE(d.dest_isp, m.dest_isp) AS dest_isp,
      CASE WHEN d.id IS NOT NULL THEN 0 ELSE m.encrypt_version END AS encrypt_version,
      m.kem_key_id,
      m.kem_ct,
      m.encrypted_payload
    FROM main.local_logs m
    LEFT JOIN mem_plain.decrypted_logs d
      ON d.profile_id = m.profile_id AND d.timestamp = m.timestamp AND d.id = m.id
    WHERE m.profile_id = ?
    UNION ALL
    SELECT
      profile_id,
      timestamp,
      id,
      domain,
      record_type,
      protocol,
      action,
      reason,
      client_ip,
      geo_country,
      answer,
      dest_geoip,
      ecs,
      upstream,
      upstream_protocol,
      latency,
      ttl,
      access_point_id,
      access_point_name,
      dest_country_code,
      dest_country,
      dest_isp,
      0 AS encrypt_version,
      kem_key_id,
      kem_ct,
      NULL AS encrypted_payload
    FROM mem_plain.decrypted_logs
    WHERE profile_id = ? AND has_ciphertext = 0
  )
`;

/**
 * Resolves the unified query relation merging persistent L1 OPFS ciphertext (`main.local_logs`)
 * and volatile L0 RAM plaintext (`mem_plain.decrypted_logs`).
 *
 * Uses direct `LEFT JOIN` when no session-only legacy unencrypted rows exist so SQLite
 * preserves full index scan performance on `main.local_logs`.
 *
 * @param db - Active SQLite database connection.
 * @param profileId - Profile identifier being queried.
 * @returns Structured SQL source clauses and column resolver.
 */
export function resolveEffectiveLogsSource(
  db: SqliteDatabase,
  profileId: string
): EffectiveLogsSource {
  if (!isCiphertextAtRestMode()) {
    return {
      ctePrefix: '',
      cteBinds: [],
      fromClause: 'local_logs',
      selectAllColumns: '*',
      col: (column: string): string => column,
    };
  }

  const sessionPlainObj = db.selectObject(
    'SELECT 1 AS hit FROM mem_plain.decrypted_logs WHERE profile_id = ? AND has_ciphertext = 0 LIMIT 1;',
    [profileId]
  ) as { hit?: number } | undefined;

  if (sessionPlainObj?.hit) {
    return {
      ctePrefix: EFFECTIVE_CTE_SQL,
      cteBinds: [profileId, profileId],
      fromClause: 'effective_logs',
      selectAllColumns: '*',
      col: (column: string): string => column,
    };
  }

  return {
    ctePrefix: '',
    cteBinds: [],
    fromClause:
      'main.local_logs m LEFT JOIN mem_plain.decrypted_logs d ON d.profile_id = m.profile_id AND d.timestamp = m.timestamp AND d.id = m.id',
    selectAllColumns: `
      m.profile_id,
      m.timestamp,
      m.id,
      COALESCE(d.domain, m.domain) AS domain,
      m.record_type,
      m.protocol,
      m.action,
      COALESCE(d.reason, m.reason) AS reason,
      COALESCE(d.client_ip, m.client_ip) AS client_ip,
      COALESCE(d.geo_country, m.geo_country) AS geo_country,
      COALESCE(d.answer, m.answer) AS answer,
      COALESCE(d.dest_geoip, m.dest_geoip) AS dest_geoip,
      COALESCE(d.ecs, m.ecs) AS ecs,
      COALESCE(d.upstream, m.upstream) AS upstream,
      m.upstream_protocol,
      m.latency,
      m.ttl,
      m.access_point_id,
      m.access_point_name,
      COALESCE(d.dest_country_code, m.dest_country_code) AS dest_country_code,
      COALESCE(d.dest_country, m.dest_country) AS dest_country,
      COALESCE(d.dest_isp, m.dest_isp) AS dest_isp,
      CASE WHEN d.id IS NOT NULL THEN 0 ELSE m.encrypt_version END AS encrypt_version,
      m.kem_key_id,
      m.kem_ct,
      m.encrypted_payload
    `,
    col: (column: string): string => {
      if (column === 'encrypt_version') {
        return 'CASE WHEN d.id IS NOT NULL THEN 0 ELSE m.encrypt_version END';
      }
      if (SENSITIVE_COLUMNS.has(column)) {
        return `COALESCE(d.${column}, m.${column})`;
      }
      return `m.${column}`;
    },
  };
}
