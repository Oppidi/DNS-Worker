-- Migration 0086: Separate exact-only merged Bloom filters from subdomain (||) Bloom filters
-- Prevents exact-only lists (e.g. NRD 7d.txt) from saturating the shared subdomain Bloom
-- and eliminates multi-level ||parent false-positive amplification.
CREATE TABLE IF NOT EXISTS profile_exact_blooms (
  profile_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  bloom_filter_chunk BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, chunk_index),
  FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);
