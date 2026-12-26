/**
 * @file exactSet.ts
 * @description Serverfull-only SQLite 64-bit hash store for zero-false-positive
 * confirmation of Bloom filter hits.
 */

import { Buffer } from "node:buffer";
import type { DatabaseSync } from "node:sqlite";
import { computeEntryHash64, EXACT_HASH_BYTES } from "../utils/exactHash";

const INSERT_CHUNK_ENTRIES = 5000;
const DELETE_CHUNK_ENTRIES = 10000;

/**
 * Ensures the Serverfull-only exact domain hash tables exist.
 * Stored as `WITHOUT ROWID` with 8-byte BLOB hashes (~45–60 MiB for 3.66M entries).
 */
export function ensureExactDomainTables(rawDb: DatabaseSync): void {
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS exact_domain_hashes (
      list_url TEXT NOT NULL,
      domain_hash BLOB NOT NULL,
      PRIMARY KEY (list_url, domain_hash)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS exact_domain_hash_meta (
      list_url TEXT PRIMARY KEY,
      rule_count INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
}

/**
 * Atomically replaces all 64-bit exact hashes stored for `listUrl` using bounded
 * transactions and periodic WAL truncation so large lists (e.g. 3.66M NRDs)
 * never cause massive WAL growth.
 */
export function replaceExactDomainHashes(
  rawDb: DatabaseSync,
  checkpoint: (mode?: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE") => void,
  listUrl: string,
  flatHashes: Uint8Array,
  ruleCount: number,
  updatedAt: number
): void {
  ensureExactDomainTables(rawDb);

  // 1. Delete previous rows for this URL in bounded chunks
  while (true) {
    const res = rawDb
      .prepare(
        `DELETE FROM exact_domain_hashes
         WHERE list_url = ? AND domain_hash IN (
           SELECT domain_hash FROM exact_domain_hashes WHERE list_url = ? LIMIT ?
         )`
      )
      .run(listUrl, listUrl, DELETE_CHUNK_ENTRIES);
    const changes = Number(res.changes || 0);
    if (changes > 0) {
      checkpoint("TRUNCATE");
    }
    if (changes < DELETE_CHUNK_ENTRIES) {
      break;
    }
  }

  // 2. Insert new 8-byte hash rows in bounded transactions
  const totalEntries = Math.floor(flatHashes.byteLength / EXACT_HASH_BYTES);
  const insertStmt = rawDb.prepare(
    "INSERT OR IGNORE INTO exact_domain_hashes (list_url, domain_hash) VALUES (?, ?)"
  );
  for (let start = 0; start < totalEntries; start += INSERT_CHUNK_ENTRIES) {
    const end = Math.min(totalEntries, start + INSERT_CHUNK_ENTRIES);
    rawDb.exec("BEGIN IMMEDIATE");
    try {
      for (let i = start; i < end; i++) {
        const offset = i * EXACT_HASH_BYTES;
        const hashSlice = Buffer.from(flatHashes.buffer, flatHashes.byteOffset + offset, EXACT_HASH_BYTES);
        insertStmt.run(listUrl, hashSlice);
      }
      rawDb.exec("COMMIT");
    } catch (err) {
      rawDb.exec("ROLLBACK");
      throw err;
    }
    checkpoint("TRUNCATE");
  }

  // 3. Record completion metadata so exact verification knows this URL is indexed
  rawDb
    .prepare(
      `INSERT INTO exact_domain_hash_meta (list_url, rule_count, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(list_url) DO UPDATE SET
         rule_count = excluded.rule_count,
         updated_at = excluded.updated_at`
    )
    .run(listUrl, ruleCount, updatedAt);
  checkpoint("TRUNCATE");
}

/**
 * Verifies whether a candidate rule entry (`"domain"` or `"||domain"`) genuinely exists
 * in the exact hash store across the provided `listUrls`.
 *
 * Returns:
 * - `true`: confirmed true positive (found in at least one indexed list)
 * - `false`: confirmed Bloom false positive (ALL `listUrls` are indexed and NONE contain the entry)
 * - `null`: inconclusive (no `listUrls`, or at least one list is not yet indexed) — caller keeps Bloom verdict
 */
export function verifyExactRuleHit(
  rawDb: DatabaseSync,
  listUrls: readonly string[],
  candidateEntry: string
): boolean | null {
  if (!listUrls || listUrls.length === 0) {
    return null;
  }

  try {
    const metaStmt = rawDb.prepare("SELECT 1 FROM exact_domain_hash_meta WHERE list_url = ? LIMIT 1");
    const hitStmt = rawDb.prepare(
      "SELECT 1 FROM exact_domain_hashes WHERE list_url = ? AND domain_hash = ? LIMIT 1"
    );
    const hashBuf = Buffer.from(computeEntryHash64(candidateEntry));

    let allIndexed = true;
    for (const url of listUrls) {
      const metaRow = metaStmt.get(url);
      if (!metaRow) {
        allIndexed = false;
        continue;
      }
      if (hitStmt.get(url, hashBuf)) {
        return true;
      }
    }

    return allIndexed ? false : null;
  } catch (err) {
    console.warn("[ExactSet] Verification lookup warning:", err);
    return null;
  }
}
