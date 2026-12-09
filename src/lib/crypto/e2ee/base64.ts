/**
 * @file base64.ts
 * @description Universal cross-platform Base64 encoder and decoder.
 * Supports Web Workers, Cloudflare Workers, Node.js, and browser runtimes.
 */

/**
 * Universal base64 encoder supporting Web Workers, Cloudflare Workers, Node.js, and Browsers.
 */
export function toBase64(bytes: Uint8Array | ArrayBuffer): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(u8).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < u8.length; i++) {
    binary += String.fromCharCode(u8[i]);
  }
  return btoa(binary);
}

/**
 * Universal base64 decoder supporting Web Workers, Cloudflare Workers, Node.js, and Browsers.
 */
export function fromBase64(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  const binary = atob(base64);
  const u8 = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    u8[i] = binary.charCodeAt(i);
  }
  return u8;
}

/**
 * Normalizes a SQLite/D1/Turso `kem_ct` value (binary BLOB `ArrayBuffer` / `Uint8Array` / `number[]`,
 * or legacy pre-migration Base64 `string`) into a Base64 string for JSON transport and client decryption.
 *
 * @param value - Raw column value returned by D1, node:sqlite, or Turso.
 * @returns Base64-encoded ciphertext string or `null` when absent.
 */
export function normalizeKemCtToBase64(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return toBase64(value);
  }
  if (ArrayBuffer.isView(value)) {
    return toBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) {
    return toBase64(new Uint8Array(value));
  }
  return String(value);
}

/**
 * Normalizes `kem_ct` across a batch of joined log rows in place, memoizing Base64 encoding per
 * `kem_key_id` so multiple logs sharing an active DEK only encode once.
 *
 * @param rows - Joined `logs` + `kem_keys` query result rows.
 * @returns The mutated row array with normalized Base64 `kem_ct` values.
 */
export function normalizeLogBatchKemCt<T extends { kem_key_id?: string | null; kem_ct?: unknown }>(
  rows: T[]
): T[] {
  if (!rows || rows.length === 0) return rows;
  const encodedByKeyId = new Map<string, string>();
  for (const row of rows) {
    if (row.kem_ct === null || row.kem_ct === undefined) continue;
    const keyId = row.kem_key_id;
    if (keyId && typeof row.kem_ct !== "string") {
      const cached = encodedByKeyId.get(keyId);
      if (cached !== undefined) {
        row.kem_ct = cached;
        continue;
      }
      const encoded = normalizeKemCtToBase64(row.kem_ct);
      if (encoded !== null) {
        encodedByKeyId.set(keyId, encoded);
      }
      row.kem_ct = encoded;
    } else {
      row.kem_ct = normalizeKemCtToBase64(row.kem_ct);
    }
  }
  return rows;
}
