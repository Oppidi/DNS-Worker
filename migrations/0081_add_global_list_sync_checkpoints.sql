-- Migration 0081: Add segmented sync checkpoint state and staging Bloom chunks for large lists
--
-- Enables huge external filter lists to download and compile across HTTP Range
-- segments or multi-tick Worker runs without holding full payloads in memory
-- or disrupting active `global_list_blooms` reads prior to completion.

CREATE TABLE IF NOT EXISTS global_list_sync_state (
    url TEXT PRIMARY KEY,
    etag TEXT,
    last_modified INTEGER,
    next_byte_offset INTEGER NOT NULL DEFAULT 0,
    skip_rules INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    supports_range INTEGER NOT NULL DEFAULT 0,
    stats_json TEXT NOT NULL,
    adguard_payload TEXT,
    segment_index INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (url) REFERENCES global_list_metadata(url) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS global_list_blooms_staging (
    url TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    bloom_filter_chunk BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (url, chunk_index),
    FOREIGN KEY (url) REFERENCES global_list_metadata(url) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_global_list_blooms_staging_url ON global_list_blooms_staging(url);
