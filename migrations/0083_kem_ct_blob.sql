-- Migration 0083: Change kem_keys.kem_ct column type affinity from TEXT to BLOB
-- New encrypted DEK encapsulations store raw binary KEM ciphertext (1,568 bytes for ML-KEM-1024),
-- reducing D1/SQLite storage overhead by 25% compared to 2,092-byte Base64 TEXT.
-- Pre-existing Base64 TEXT rows remain readable via SQLite dynamic typing and runtime normalization.

PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS kem_keys_v3 (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    kem_ct BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
) WITHOUT ROWID;

INSERT INTO kem_keys_v3 (id, profile_id, kem_ct, created_at, expires_at)
SELECT id, profile_id, kem_ct, created_at, expires_at FROM kem_keys;

DROP TABLE kem_keys;
ALTER TABLE kem_keys_v3 RENAME TO kem_keys;

CREATE INDEX IF NOT EXISTS idx_kem_keys_profile_time ON kem_keys(profile_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kem_keys_created_at ON kem_keys(created_at);

PRAGMA foreign_keys = ON;
