/**
 * @file index.ts
 * @description Barrel re-exporting all SQLite sync, watermark, and decryption handlers.
 */

export { handleSyncBatch } from './batchIngest';
export { handleGetWatermark, handleUpdateWatermarkBounds } from './watermarks';
export { handleUpdateLogsBatch, handleGetEncryptedLogs } from './decryption';
