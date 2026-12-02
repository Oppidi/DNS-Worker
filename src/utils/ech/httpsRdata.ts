import { decodeName } from "../dns/decoder";

/**
 * Encodes a domain name into wire-format DNS labels (0x00 for root ".").
 */
function encodeDnsNameBytes(name: string): number[] {
  const normalized = name.replace(/\.+$/, "");
  if (!normalized || normalized === ".") {
    return [0x00];
  }
  const bytes: number[] = [];
  for (const label of normalized.split(".")) {
    bytes.push(label.length);
    for (let i = 0; i < label.length; i++) {
      bytes.push(label.charCodeAt(i));
    }
  }
  bytes.push(0x00);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Parses an IPv6 address string into an array of 16 bytes.
 */
export function parseIPv6Bytes(ip: string): number[] {
  const bytes = new Uint8Array(16);
  if (ip.includes("::")) {
    const [left, right] = ip.split("::");
    const leftParts = left ? left.split(":").filter(Boolean) : [];
    const rightParts = right ? right.split(":").filter(Boolean) : [];

    let i = 0;
    for (const part of leftParts) {
      const v = parseInt(part, 16);
      bytes[i++] = (v >> 8) & 0xff;
      bytes[i++] = v & 0xff;
    }

    i = 16 - rightParts.length * 2;
    for (const part of rightParts) {
      const v = parseInt(part, 16);
      bytes[i++] = (v >> 8) & 0xff;
      bytes[i++] = v & 0xff;
    }
  } else {
    const parts = ip.split(":");
    let i = 0;
    for (const part of parts) {
      const v = parseInt(part, 16);
      bytes[i++] = (v >> 8) & 0xff;
      bytes[i++] = v & 0xff;
    }
  }
  return Array.from(bytes);
}

/**
 * Encodes structured HTTPS/SVCB parameters into standard RFC 9460 RDATA byte sequence.
 */
export function encodeHttpsRDataFromParams(options: {
  priority?: number;
  target?: string;
  alpn?: string[];
  port?: number;
  ipv4hints?: string[];
  ipv6hints?: string[];
  echBase64?: string;
}): number[] {
  const {
    priority = 1,
    target = ".",
    alpn = ["h3", "h2"],
    port,
    ipv4hints = [],
    ipv6hints = [],
    echBase64 = null
  } = options;

  const bytes: number[] = [];

  // 1. Priority (uint16)
  bytes.push((priority >> 8) & 0xff, priority & 0xff);

  // 2. Target Name (wire format DNS name, 0x00 for root ".")
  bytes.push(...encodeDnsNameBytes(target));

  // 3. SvcParams strictly ordered by key in ascending order (RFC 9460 Section 2.2):
  // Key 1: alpn
  if (alpn && alpn.length > 0) {
    const alpnVal: number[] = [];
    for (const proto of alpn) {
      alpnVal.push(proto.length);
      for (let i = 0; i < proto.length; i++) {
        alpnVal.push(proto.charCodeAt(i));
      }
    }
    bytes.push(0x00, 0x01); // Key 1
    bytes.push((alpnVal.length >> 8) & 0xff, alpnVal.length & 0xff);
    bytes.push(...alpnVal);
  }

  // Key 3: port (uint16)
  if (port !== undefined && port > 0) {
    bytes.push(0x00, 0x03); // Key 3
    bytes.push(0x00, 0x02); // Length 2
    bytes.push((port >> 8) & 0xff, port & 0xff);
  }

  // Key 4: ipv4hint
  if (ipv4hints && ipv4hints.length > 0) {
    const ipBytes: number[] = [];
    for (const ip of ipv4hints) {
      const parts = ip.split(".").map(Number);
      if (parts.length === 4 && parts.every((p) => !isNaN(p) && p >= 0 && p <= 255)) {
        ipBytes.push(...parts);
      }
    }
    if (ipBytes.length > 0) {
      bytes.push(0x00, 0x04); // Key 4
      bytes.push((ipBytes.length >> 8) & 0xff, ipBytes.length & 0xff);
      bytes.push(...ipBytes);
    }
  }

  // Key 5: ech
  if (echBase64) {
    try {
      const binaryStr = atob(echBase64);
      const echBytes: number[] = [];
      for (let i = 0; i < binaryStr.length; i++) {
        echBytes.push(binaryStr.charCodeAt(i));
      }
      bytes.push(0x00, 0x05); // Key 5
      bytes.push((echBytes.length >> 8) & 0xff, echBytes.length & 0xff);
      bytes.push(...echBytes);
    } catch (e) {
      console.error("Failed to decode base64 ech config:", e);
    }
  }

  // Key 6: ipv6hint
  if (ipv6hints && ipv6hints.length > 0) {
    const ip6Bytes: number[] = [];
    for (const ip of ipv6hints) {
      const raw16 = parseIPv6Bytes(ip);
      if (raw16 && raw16.length === 16) {
        ip6Bytes.push(...raw16);
      }
    }
    if (ip6Bytes.length > 0) {
      bytes.push(0x00, 0x06); // Key 6
      bytes.push((ip6Bytes.length >> 8) & 0xff, ip6Bytes.length & 0xff);
      bytes.push(...ip6Bytes);
    }
  }

  return bytes;
}

/**
 * Encodes a standard textual HTTPS/SVCB presentation string (e.g. "1 . alpn=h3,h2 ipv4hint=... ech=...")
 * into RFC 9460 RDATA binary bytes.
 *
 * @param value - The textual presentation string.
 * @returns Array of RDATA bytes.
 */
export function encodeHttpsRDataFromString(value: string): number[] {
  const tokens = value.trim().split(/\s+/);
  const priority = parseInt(tokens[0], 10) || 1;
  const target = tokens[1] || ".";

  let alpn: string[] | undefined;
  let port: number | undefined;
  let ipv4hints: string[] | undefined;
  let echBase64: string | undefined;
  let ipv6hints: string[] | undefined;

  for (let i = 2; i < tokens.length; i++) {
    const token = tokens[i];
    const eqIdx = token.indexOf("=");
    if (eqIdx === -1) continue;
    const k = token.substring(0, eqIdx);
    const v = token.substring(eqIdx + 1);
    if (k === "alpn") {
      alpn = v.split(",");
    } else if (k === "port") {
      port = parseInt(v, 10) || undefined;
    } else if (k === "ipv4hint") {
      ipv4hints = v.split(",");
    } else if (k === "ech") {
      echBase64 = v;
    } else if (k === "ipv6hint") {
      ipv6hints = v.split(",");
    }
  }

  return encodeHttpsRDataFromParams({
    priority,
    target,
    alpn,
    port,
    ipv4hints,
    ipv6hints,
    echBase64
  });
}

/**
 * Surgically injects or replaces SvcParam Key 5 (`ech`) inside existing ServiceMode (`priority > 0`)
 * HTTPS (Type 65) / SVCB (Type 64) records of a DNS wire packet, preserving all other records, TTLs,
 * priority/target fields, and SvcParams (such as `alpn`, `port`, `ipv4hint`, `ipv6hint`, and extensions).
 *
 * @param rawPacket - Upstream raw DNS response wire buffer.
 * @param resolveEchBase64 - Callback given any existing Base64 `ech` param; returns replacement Base64 or null to keep untouched.
 * @returns Rewritten packet and `modified` flag, or null if the packet cannot be safely parsed.
 */
export function injectEchIntoHttpsPacket(
  rawPacket: Uint8Array,
  resolveEchBase64: (existingEchBase64?: string) => string | null
): { packet: Uint8Array; modified: boolean } | null {
  if (!rawPacket || rawPacket.length < 12) return null;

  const qCount = (rawPacket[4] << 8) | rawPacket[5];
  const anCount = (rawPacket[6] << 8) | rawPacket[7];
  if (qCount === 0 || anCount === 0) return null;

  let offset = 12;
  let primaryQName = "";
  for (let i = 0; i < qCount; i++) {
    if (offset >= rawPacket.length) return null;
    const decoded = decodeName(rawPacket, offset);
    if (decoded.read === 0) return null;
    if (i === 0) primaryQName = decoded.name;
    offset += decoded.read + 4;
    if (offset > rawPacket.length) return null;
  }

  const questionSection = rawPacket.slice(12, offset);
  const rebuiltAnswers: Uint8Array[] = [];
  let modified = false;

  for (let i = 0; i < anCount; i++) {
    if (offset >= rawPacket.length) return null;
    const ownerDecoded = decodeName(rawPacket, offset);
    if (ownerDecoded.read === 0) return null;
    offset += ownerDecoded.read;

    if (offset + 10 > rawPacket.length) return null;
    const typeCode = (rawPacket[offset] << 8) | rawPacket[offset + 1];
    const classCode0 = rawPacket[offset + 2];
    const classCode1 = rawPacket[offset + 3];
    const ttl0 = rawPacket[offset + 4];
    const ttl1 = rawPacket[offset + 5];
    const ttl2 = rawPacket[offset + 6];
    const ttl3 = rawPacket[offset + 7];
    const rdLength = (rawPacket[offset + 8] << 8) | rawPacket[offset + 9];
    offset += 10;

    if (offset + rdLength > rawPacket.length) return null;
    const rdataStart = offset;
    const rdataEnd = offset + rdLength;
    offset = rdataEnd;

    const ownerBytes =
      primaryQName && ownerDecoded.name.toLowerCase() === primaryQName.toLowerCase()
        ? [0xc0, 0x0c]
        : encodeDnsNameBytes(ownerDecoded.name);

    let rdataBytes: Uint8Array = rawPacket.slice(rdataStart, rdataEnd);

    if (typeCode === 5 || typeCode === 2 || typeCode === 12) {
      // CNAME / NS / PTR RDATA may contain compression pointers referencing offsets in the original packet
      const targetDecoded = decodeName(rawPacket, rdataStart);
      if (targetDecoded.read === 0) return null;
      rdataBytes = new Uint8Array(encodeDnsNameBytes(targetDecoded.name));
    } else if ((typeCode === 65 || typeCode === 64) && rdLength >= 3) {
      const priority = (rawPacket[rdataStart] << 8) | rawPacket[rdataStart + 1];
      const targetDecoded = decodeName(rawPacket, rdataStart + 2);
      if (targetDecoded.read === 0) return null;
      const targetBytes = encodeDnsNameBytes(targetDecoded.name);

      if (priority === 0) {
        // AliasMode: preserve trailing bytes verbatim with decompressed target
        const rest = rawPacket.slice(rdataStart + 2 + targetDecoded.read, rdataEnd);
        const aliasBytes = new Uint8Array(2 + targetBytes.length + rest.length);
        aliasBytes[0] = (priority >> 8) & 0xff;
        aliasBytes[1] = priority & 0xff;
        aliasBytes.set(targetBytes, 2);
        aliasBytes.set(rest, 2 + targetBytes.length);
        rdataBytes = aliasBytes;
      } else {
        // ServiceMode (priority > 0): parse all SvcParams and selectively update Key 5 (ech)
        const paramMap = new Map<number, Uint8Array>();
        let pCurr = rdataStart + 2 + targetDecoded.read;
        while (pCurr + 4 <= rdataEnd) {
          const pKey = (rawPacket[pCurr] << 8) | rawPacket[pCurr + 1];
          const pLen = (rawPacket[pCurr + 2] << 8) | rawPacket[pCurr + 3];
          pCurr += 4;
          if (pCurr + pLen > rdataEnd) return null;
          paramMap.set(pKey, rawPacket.slice(pCurr, pCurr + pLen));
          pCurr += pLen;
        }
        if (pCurr !== rdataEnd) return null;

        const existingEchBytes = paramMap.get(5);
        const existingEchBase64 = existingEchBytes ? bytesToBase64(existingEchBytes) : undefined;
        const replacementBase64 = resolveEchBase64(existingEchBase64);

        if (replacementBase64 !== null && replacementBase64 !== existingEchBase64) {
          const replacementBytes = base64ToUint8Array(replacementBase64);
          if (replacementBytes) {
            paramMap.set(5, replacementBytes);
            modified = true;
          }
        }

        const svcBytes: number[] = [
          (priority >> 8) & 0xff,
          priority & 0xff,
          ...targetBytes,
        ];
        const sortedKeys = Array.from(paramMap.keys()).sort((a, b) => a - b);
        for (const key of sortedKeys) {
          const val = paramMap.get(key)!;
          svcBytes.push((key >> 8) & 0xff, key & 0xff);
          svcBytes.push((val.length >> 8) & 0xff, val.length & 0xff);
          for (let k = 0; k < val.length; k++) {
            svcBytes.push(val[k]);
          }
        }
        rdataBytes = new Uint8Array(svcBytes);
      }
    }

    const rr = new Uint8Array(ownerBytes.length + 10 + rdataBytes.length);
    rr.set(ownerBytes, 0);
    let rrPos = ownerBytes.length;
    rr[rrPos++] = (typeCode >> 8) & 0xff;
    rr[rrPos++] = typeCode & 0xff;
    rr[rrPos++] = classCode0;
    rr[rrPos++] = classCode1;
    rr[rrPos++] = ttl0;
    rr[rrPos++] = ttl1;
    rr[rrPos++] = ttl2;
    rr[rrPos++] = ttl3;
    rr[rrPos++] = (rdataBytes.length >> 8) & 0xff;
    rr[rrPos++] = rdataBytes.length & 0xff;
    rr.set(rdataBytes, rrPos);
    rebuiltAnswers.push(rr);
  }

  if (!modified) {
    return { packet: rawPacket, modified: false };
  }

  let totalLength = 12 + questionSection.length;
  for (const rr of rebuiltAnswers) {
    totalLength += rr.length;
  }
  if (totalLength > 65535) return null;

  const packet = new Uint8Array(totalLength);
  packet.set(rawPacket.slice(0, 12), 0);
  packet[4] = (qCount >> 8) & 0xff;
  packet[5] = qCount & 0xff;
  packet[6] = (rebuiltAnswers.length >> 8) & 0xff;
  packet[7] = rebuiltAnswers.length & 0xff;
  packet[8] = 0;
  packet[9] = 0;
  packet[10] = 0;
  packet[11] = 0;
  packet.set(questionSection, 12);

  let writePos = 12 + questionSection.length;
  for (const rr of rebuiltAnswers) {
    packet.set(rr, writePos);
    writePos += rr.length;
  }

  return { packet, modified: true };
}
