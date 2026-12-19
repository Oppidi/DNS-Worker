/**
 * @file sync.ts
 * @description Backward-compatible re-export barrel for SQLite synchronization,
 * batch ingestion, E2EE decryption batch updates, and sync watermark tracking.
 */

export {
  handleSyncBatch,
  handleGetWatermark,
  handleUpdateLogsBatch,
  handleGetEncryptedLogs,
  handleUpdateWatermarkBounds,
} from './sync/index';
