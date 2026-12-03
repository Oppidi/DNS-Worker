import { D1Database } from "@cloudflare/workers-types";
import { AdGuardPayload } from "../../lib/adguard/types";
import { ListMetadataStats } from "./types";
import { normalizeListUrl, parseListStats, parseUnixTimestamp } from "./utils";

/**
 * Persistent checkpoint record stored in `global_list_sync_state` for segmented
 * and resumable external list synchronization across Worker invocations.
 */
export interface GlobalListSyncStateRecord {
  url: string;
  etag: string | null;
  last_modified: number | null;
  next_byte_offset: number;
  skip_rules: number;
  total_bytes: number;
  supports_range: boolean;
  stats: ListMetadataStats;
  adguard_payload: AdGuardPayload;
  segment_index: number;
  updated_at: number;
}

const MAX_CHECKPOINT_PAYLOAD_BYTES = 1_800_000;
const textEncoder = new TextEncoder();

function sanitizeStats(raw: unknown): ListMetadataStats {
  const parsed = parseListStats(raw);
  return (
    parsed ?? {
      total_rules: 0,
      exact_rules: 0,
      subdomain_rules: 0,
      wildcard_rules: 0,
      regex_rules: 0,
      exception_rules: 0,
      rewrite_rules: 0,
      comment_lines: 0,
      unsupported_lines: 0,
      total_bytes: 0,
      truncated: false,
    }
  );
}

function parseAdGuardPayload(raw: string | null): AdGuardPayload {
  const empty: AdGuardPayload = { exceptions: [], rewrites: {}, patterns: [] };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Partial<AdGuardPayload>;
    return {
      exceptions: Array.isArray(parsed.exceptions) ? parsed.exceptions : [],
      rewrites:
        parsed.rewrites && typeof parsed.rewrites === "object" && !Array.isArray(parsed.rewrites)
          ? parsed.rewrites
          : {},
      patterns: Array.isArray(parsed.patterns) ? parsed.patterns : [],
    };
  } catch {
    return empty;
  }
}

function serializePayloadWithinLimit(payload: AdGuardPayload): string {
  const full = JSON.stringify(payload);
  if (textEncoder.encode(full).length <= MAX_CHECKPOINT_PAYLOAD_BYTES) {
    return full;
  }
  const compactRewrites: AdGuardPayload["rewrites"] = {};
  for (const [domain, entry] of Object.entries(payload.rewrites)) {
    const { raw: _raw, ...rest } = entry;
    compactRewrites[domain] = rest;
  }
  const compacted: AdGuardPayload = {
    exceptions: payload.exceptions.map(({ raw: _raw, ...rest }) => rest),
    rewrites: compactRewrites,
    patterns: payload.patterns.map(({ raw: _raw, ...rest }) => rest),
  };
  return JSON.stringify(compacted);
}

/**
 * Manages resumable segmented sync checkpoints in `global_list_sync_state`.
 */
export class ListSyncStateModel {
  constructor(private readonly db: D1Database) {}

  /**
   * Retrieves any saved segmented sync checkpoint for a canonical list URL.
   * Gracefully returns null if the migration table is absent in legacy/mocked DBs.
   *
   * @param url - Filter list URL.
   * @returns Checkpoint record or null.
   */
  async getSyncState(url: string): Promise<GlobalListSyncStateRecord | null> {
    const canonicalUrl = normalizeListUrl(url);
    try {
      const row = await this.db
        .prepare("SELECT * FROM global_list_sync_state WHERE url = ?")
        .bind(canonicalUrl)
        .first<{
          url: string;
          etag: string | null;
          last_modified: number | string | null;
          next_byte_offset: number;
          skip_rules: number;
          total_bytes: number;
          supports_range: number;
          stats_json: string;
          adguard_payload: string | null;
          segment_index: number;
          updated_at: number;
        }>();
      if (!row) return null;

      return {
        url: row.url,
        etag: row.etag ?? null,
        last_modified: parseUnixTimestamp(row.last_modified),
        next_byte_offset: Number(row.next_byte_offset) || 0,
        skip_rules: Number(row.skip_rules) || 0,
        total_bytes: Number(row.total_bytes) || 0,
        supports_range: Boolean(row.supports_range),
        stats: sanitizeStats(row.stats_json),
        adguard_payload: parseAdGuardPayload(row.adguard_payload),
        segment_index: Number(row.segment_index) || 0,
        updated_at: Number(row.updated_at) || 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Persists or updates a segmented sync checkpoint for a canonical list URL.
   *
   * @param state - Checkpoint state to store.
   * @returns True when persisted successfully.
   */
  async saveSyncState(state: GlobalListSyncStateRecord): Promise<boolean> {
    const canonicalUrl = normalizeListUrl(state.url);
    const normalizedLastModified = parseUnixTimestamp(state.last_modified);
    const statsJson = JSON.stringify(state.stats);
    const payloadJson = serializePayloadWithinLimit(state.adguard_payload);

    await this.db
      .prepare("INSERT OR IGNORE INTO global_list_metadata (url, created_at) VALUES (?, ?)")
      .bind(canonicalUrl, state.updated_at)
      .run();

    const res = await this.db
      .prepare(
        `INSERT INTO global_list_sync_state (
           url, etag, last_modified, next_byte_offset, skip_rules,
           total_bytes, supports_range, stats_json, adguard_payload, segment_index, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           next_byte_offset = excluded.next_byte_offset,
           skip_rules = excluded.skip_rules,
           total_bytes = excluded.total_bytes,
           supports_range = excluded.supports_range,
           stats_json = excluded.stats_json,
           adguard_payload = excluded.adguard_payload,
           segment_index = excluded.segment_index,
           updated_at = excluded.updated_at`
      )
      .bind(
        canonicalUrl,
        state.etag || null,
        normalizedLastModified,
        state.next_byte_offset,
        state.skip_rules,
        state.total_bytes,
        state.supports_range ? 1 : 0,
        statsJson,
        payloadJson,
        state.segment_index,
        state.updated_at
      )
      .run();

    return res.success;
  }

  /**
   * Clears any saved checkpoint for a canonical list URL.
   * Safe against mocked DBs without the checkpoint table.
   *
   * @param url - Filter list URL.
   * @returns True if deleted or absent.
   */
  async clearSyncState(url: string): Promise<boolean> {
    const canonicalUrl = normalizeListUrl(url);
    try {
      const res = await this.db
        .prepare("DELETE FROM global_list_sync_state WHERE url = ?")
        .bind(canonicalUrl)
        .run();
      return res.success;
    } catch {
      return false;
    }
  }
}
