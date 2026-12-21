/**
 * @file wire.ts
 * @description Binary byte helpers, TLS extension builders, and ECH wire-format parsers.
 */

import { extractEchPublicName } from "../codec";
import type { ParsedEchProbeConfig } from "./types";

/**
 * Concatenates multiple byte arrays into a single contiguous `Uint8Array`.
 *
 * @param chunks - Ordered byte slices to concatenate.
 * @returns Combined byte array.
 */
export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Encodes a non-negative integer as a big-endian byte array of fixed width.
 *
 * @param value - Integer value to encode.
 * @param width - Output byte length.
 * @returns Big-endian byte representation.
 */
export function intToBytes(value: number, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let remaining = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  return out;
}

/**
 * Reads an unsigned 16-bit big-endian integer from a byte array.
 *
 * @param buf - Source buffer.
 * @param offset - Starting byte offset.
 * @returns Decoded 16-bit integer.
 */
export function readUint16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

/**
 * Wraps a TLS extension body with its 2-byte type and 2-byte length prefix.
 *
 * @param type - TLS extension code point.
 * @param body - Serialized extension payload.
 * @returns Encoded TLS extension bytes.
 */
export function buildTlsExtension(type: number, body: Uint8Array): Uint8Array {
  return concatBytes(intToBytes(type, 2), intToBytes(body.length, 2), body);
}

/**
 * Builds a TLS Server Name Indication (SNI, `0x0000`) extension for a hostname.
 *
 * @param hostname - Target SNI hostname.
 * @returns Encoded SNI extension bytes.
 */
export function buildSniExtension(hostname: string): Uint8Array {
  const hostBytes = new TextEncoder().encode(hostname);
  const entry = concatBytes(new Uint8Array([0x00]), intToBytes(hostBytes.length, 2), hostBytes);
  return buildTlsExtension(0x0000, concatBytes(intToBytes(entry.length, 2), entry));
}

/**
 * Parses the first draft-13 (`0xfe0d`) X25519 ECHConfig entry from a base64-encoded ECHConfigList.
 *
 * @param echBase64 - Base64-encoded ECHConfigList.
 * @returns Parsed configuration fields, or `null` if unavailable or unsupported.
 */
export function parseFirstDraft13EchConfig(echBase64: string): ParsedEchProbeConfig | null {
  try {
    const rawStr = atob(echBase64);
    const listBytes = new Uint8Array(rawStr.length);
    for (let i = 0; i < rawStr.length; i++) {
      listBytes[i] = rawStr.charCodeAt(i);
    }
    if (listBytes.length < 16) return null;

    const listLen = readUint16BE(listBytes, 0);
    let offset = 2;
    const listEnd = Math.min(listBytes.length, 2 + listLen);

    while (offset + 4 <= listEnd) {
      const version = readUint16BE(listBytes, offset);
      const contentLen = readUint16BE(listBytes, offset + 2);
      const entryEnd = offset + 4 + contentLen;
      if (entryEnd > listEnd) break;

      if (version === 0xfe0d && contentLen >= 10) {
        const contents = listBytes.subarray(offset + 4, entryEnd);
        const configId = contents[0];
        const kemId = readUint16BE(contents, 1);
        const pkLen = readUint16BE(contents, 3);
        const pkEnd = 5 + pkLen;
        if (kemId === 0x0020 && pkLen === 32 && pkEnd + 4 <= contents.length) {
          const pk = contents.subarray(5, pkEnd);
          const csLen = readUint16BE(contents, pkEnd);
          let pos = pkEnd + 2 + csLen;
          if (pos + 2 <= contents.length) {
            pos += 1; // max_name_length
            const pnLen = contents[pos++];
            if (pos + pnLen <= contents.length) {
              const publicName = new TextDecoder().decode(contents.subarray(pos, pos + pnLen)).toLowerCase();
              return {
                echConfig: listBytes.subarray(offset, entryEnd),
                configId,
                pk,
                publicName,
              };
            }
          }
        }
      }
      offset = entryEnd;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts base64-encoded ECH `retry_configs` from decrypted TLS 1.3 EncryptedExtensions plaintext.
 *
 * @param pt - Decrypted TLS 1.3 inner handshake plaintext.
 * @returns Base64-encoded `retry_configs` if a valid entry is present, otherwise `undefined`.
 */
export function extractRetryConfigsFromPlaintext(pt: Uint8Array): string | undefined {
  // Decrypted TLS 1.3 handshake inner plaintext may hold EncryptedExtensions (msg_type = 0x08)
  let offset = 0;
  while (offset + 4 <= pt.length) {
    const msgType = pt[offset];
    const msgLen = (pt[offset + 1] << 16) | (pt[offset + 2] << 8) | pt[offset + 3];
    const msgStart = offset + 4;
    const msgEnd = msgStart + msgLen;
    if (msgEnd > pt.length) break;

    if (msgType === 0x08 && msgLen >= 2) {
      const extsLen = readUint16BE(pt, msgStart);
      let extPos = msgStart + 2;
      const extsEnd = Math.min(msgEnd, extPos + extsLen);
      while (extPos + 4 <= extsEnd) {
        const extType = readUint16BE(pt, extPos);
        const extLen = readUint16BE(pt, extPos + 2);
        const bodyStart = extPos + 4;
        const bodyEnd = bodyStart + extLen;
        if (bodyEnd > extsEnd) break;
        if (extType === 0xfe0d && extLen >= 16) {
          let binary = "";
          for (let i = bodyStart; i < bodyEnd; i++) {
            binary += String.fromCharCode(pt[i]);
          }
          const b64 = btoa(binary);
          if (extractEchPublicName(b64)) {
            return b64;
          }
        }
        extPos = bodyEnd;
      }
    }
    offset = msgEnd;
  }
  return undefined;
}
