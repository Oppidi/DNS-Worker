---
title: Local-First Architecture (OPFS)
description: How DNS Worker runs WebAssembly SQLite inside a Web Worker backed by Origin Private File System (OPFS) for fast local log queries and incremental sync.
---

**DNS Worker** implements a **Local-First** analytics architecture in its Web Dashboard using an in-browser **WebAssembly SQLite engine (`sqlite.worker.ts`) backed by the Origin Private File System (OPFS)**. High-frequency log filtering and chart aggregations execute locally inside the browser worker rather than hitting the remote database on every filter change.

## Cloud Querying vs. Local-First OPFS

| Dimension | Traditional Cloud-Only Querying | DNS Worker Local-First (WASM + OPFS) |
| :--- | :--- | :--- |
| **Execution Location** | Round-trip SQL query on every UI filter | Dedicated in-browser SQLite Web Worker |
| **Local Persistence** | None (re-fetched per session) | Browser **Origin Private File System (OPFS)** |
| **Filter Latency** | Bounded by WAN RTT and remote DB scan time | **Local SQL queries in browser memory/OPFS** without network round-trips |
| **Database Read Quota** | Consumed on every chart toggle or scroll | Minimized via cursor-based incremental delta sync |

## Core Mechanisms

1. **Worker-Thread Isolation**: SQLite WASM (`sqlite.worker.ts`) executes off the main UI thread so multi-dimensional aggregations (client IP, status code, block reason, destination country) avoid stalling scrolling or charts.
2. **OPFS Local Persistence & Zero-Plaintext E2EE Mode**: For standard accounts, synced query records persist in the browser's Origin Private File System (OPFS) across reloads. When post-quantum E2EE is enabled, the worker scrubs prior OPFS files, operates strictly in **volatile in-memory SQLite RAM** so decrypted plaintext logs never touch disk, and purges local memory/caches upon locking, idle timeout, or page exit (`pagehide`).
3. **Incremental Delta Sync & Client-Side Decryption**: The dashboard fetches only newly recorded entries since the latest synced timestamp (`syncLogFetcher.ts`); when post-quantum E2EE is enabled, ciphertexts are unwrapped in a dedicated cryptography Web Worker (`e2eeCrypto.worker.ts` via `logDecryption.ts`) before in-memory indexing or table rendering.

## Frequently Asked Questions

### Does clearing browser site data permanently erase DNS logs?
No. Your backend database (Cloudflare D1, Turso, or Serverfull SQLite) remains the persistent source of truth within your configured log retention window; logging back in re-syncs retained logs into OPFS.
