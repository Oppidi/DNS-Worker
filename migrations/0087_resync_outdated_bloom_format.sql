-- Migration 0087: Re-sync global lists whose stored Bloom filter predates BLMZ format v3
--
-- BLMZ v3 changed the hashing scheme, so filters written by earlier versions are rejected at load
-- time ("Unsupported bloom filter version") and the profile fails open until the list is rebuilt.
-- The cron only rebuilds a list once `last_synced_at` is older than SYNC_PROFILE_INTERVAL_SEC, so
-- after upgrading, blocking can stay off for up to a full sync interval (24h by default).
--
-- Clearing the sync validators for those lists makes the next cron cycle pick them up and rebuild
-- them in the current format. `stats` is kept so the rebuild can still right-size the filter.
-- Lists already stored as v3 are left untouched. Chunk 0 holds the 20-byte BLMZ header:
-- bytes 0-3 are the magic "BLMZ" and byte 4 is the format version.

UPDATE global_list_metadata
SET etag = NULL,
    last_modified = NULL,
    last_synced_at = NULL
WHERE (
    last_synced_at IS NOT NULL
    OR etag IS NOT NULL
    OR last_modified IS NOT NULL
  )
  AND EXISTS (
    SELECT 1
    FROM global_list_blooms b
    WHERE b.url = global_list_metadata.url
      AND b.chunk_index = 0
      AND hex(substr(b.bloom_filter_chunk, 1, 5)) <> '424C4D5A03'
  );
