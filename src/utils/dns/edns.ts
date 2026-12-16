import { DNS_TYPE_TO_CODE } from "./constants";
import { decodeName, getQTypeName } from "./decoder";

/** EDNS0 OPT pseudo-RR type code (RFC 6891). */
export const EDNS_OPT_TYPE = 41;

/** DNSSEC-specific RR types that must be omitted when inbound query has DO=0 (RFC 4035 §3.2.1). */
export const DNSSEC_RR_TYPES = new Set<number>([46 /* RRSIG */, 47 /* NSEC */, 50 /* NSEC3 */]);

/** DNS Flag Day 2020 MTU-safe default EDNS0 UDP payload size. */
export const DEFAULT_EDNS_UDP_PAYLOAD = 1232;

/** DNS header flag masks. */
export const DNS_FLAG_TC = 0x02; // byte 2
export const DNS_FLAG_AD = 0x20; // byte 3
export const DNS_FLAG_CD = 0x10; // byte 3

/** EDNS0 OPT TTL flags bitmask for DNSSEC OK (DO). */
export const EDNS_DO_BIT = 0x8000;

/**
 * Single EDNS0 option inside an OPT pseudo-RR (RFC 6891 §6.1.2).
 */
export interface EdnsOption {
  code: number;
  data: Uint8Array;
}

/**
 * Parsed EDNS0 and DNSSEC header metadata from a DNS wire packet.
 */
export interface Edns0Info {
  hasOpt: boolean;
  udpPayloadSize: number;
  extendedRcode: number;
  ednsVersion: number;
  dnssecOk: boolean;
  checkingDisabled: boolean;
  authenticData: boolean;
  optStart: number;
  optEnd: number;
  options: EdnsOption[];
}

/**
 * Parsed wire-level DNS Resource Record preserving raw bytes for canonical DNSSEC validation
 * and safe packet reconstruction.
 */
export interface ParsedWireRR {
  name: string;
  typeCode: number;
  type: string;
  rclass: number;
  ttl: number;
  rdata: Uint8Array;
  rdataOffset: number;
  rrStart: number;
  rrEnd: number;
  section: "answer" | "authority" | "additional";
}

/**
 * Parsed wire-level DNS Question entry.
 */
export interface ParsedWireQuestion {
  name: string;
  qtype: number;
  qclass: number;
  qEnd: number;
}

/**
 * Full wire-level parsed DNS packet.
 */
export interface ParsedWirePacket {
  id: number;
  flagsByte1: number;
  flagsByte2: number;
  rcode: number;
  questions: ParsedWireQuestion[];
  answers: ParsedWireRR[];
  authorities: ParsedWireRR[];
  additionals: ParsedWireRR[];
  questionEnd: number;
}

export type DnssecValidationStatus =
  | "SECURE"
  | "INSECURE"
  | "BOGUS"
  | "INDETERMINATE"
  | "LOCAL";

/**
 * Encodes a domain name into wire-format DNS labels (RFC 1035), lowercasing ASCII letters
 * when canonicalizing for DNSSEC (RFC 4034 §6.2).
 *
 * @param name - Domain name (with or without trailing dot).
 * @param canonicalLowercase - Lowercase ASCII characters A-Z (default: false).
 * @returns Wire-format bytes ending with root 0x00.
 */
export function encodeWireDomainName(
  name: string,
  canonicalLowercase: boolean = false
): Uint8Array {
  const cleaned = name.replace(/\.+$/, "");
  if (!cleaned) {
    return new Uint8Array([0x00]);
  }
  const labels = cleaned.split(".");
  const bytes: number[] = [];
  for (const rawLabel of labels) {
    const label = canonicalLowercase ? rawLabel.toLowerCase() : rawLabel;
    if (label.length === 0 || label.length > 63) {
      throw new Error(`Invalid DNS label length (${label.length}) in "${name}"`);
    }
    bytes.push(label.length);
    for (let i = 0; i < label.length; i++) {
      bytes.push(label.charCodeAt(i));
    }
  }
  bytes.push(0x00);
  return new Uint8Array(bytes);
}

/**
 * Parses a raw DNS wire packet into header, questions, and Answer/Authority/Additional RRs.
 * Returns null if the packet header or question section is malformed.
 *
 * @param packet - Raw DNS wire-format packet.
 * @returns Structured ParsedWirePacket or null.
 */
export function parseWirePacket(packet: Uint8Array): ParsedWirePacket | null {
  if (!packet || packet.length < 12) return null;

  const id = (packet[0] << 8) | packet[1];
  const flagsByte1 = packet[2];
  const flagsByte2 = packet[3];
  const qCount = (packet[4] << 8) | packet[5];
  const anCount = (packet[6] << 8) | packet[7];
  const nsCount = (packet[8] << 8) | packet[9];
  const arCount = (packet[10] << 8) | packet[11];

  let offset = 12;
  const questions: ParsedWireQuestion[] = [];
  for (let i = 0; i < qCount; i++) {
    if (offset >= packet.length) return null;
    const { name, read } = decodeName(packet, offset);
    if (read === 0 || offset + read + 4 > packet.length) return null;
    const qtype = (packet[offset + read] << 8) | packet[offset + read + 1];
    const qclass = (packet[offset + read + 2] << 8) | packet[offset + read + 3];
    offset += read + 4;
    questions.push({ name, qtype, qclass, qEnd: offset });
  }
  const questionEnd = offset;

  const readSection = (
    count: number,
    section: ParsedWireRR["section"]
  ): ParsedWireRR[] => {
    const list: ParsedWireRR[] = [];
    for (let i = 0; i < count; i++) {
      if (offset >= packet.length) break;
      const rrStart = offset;
      const { name, read } = decodeName(packet, offset);
      if (read === 0) break;
      offset += read;
      if (offset + 10 > packet.length) break;

      const typeCode = (packet[offset] << 8) | packet[offset + 1];
      const rclass = (packet[offset + 2] << 8) | packet[offset + 3];
      const ttl =
        ((packet[offset + 4] << 24) |
          (packet[offset + 5] << 16) |
          (packet[offset + 6] << 8) |
          packet[offset + 7]) >>>
        0;
      const rdLength = (packet[offset + 8] << 8) | packet[offset + 9];
      offset += 10;

      if (offset + rdLength > packet.length) break;
      const rdataOffset = offset;
      const rdata = packet.slice(offset, offset + rdLength);
      offset += rdLength;

      list.push({
        name,
        typeCode,
        type: getQTypeName(typeCode),
        rclass,
        ttl,
        rdata,
        rdataOffset,
        rrStart,
        rrEnd: offset,
        section,
      });
    }
    return list;
  };

  const answers = readSection(anCount, "answer");
  const authorities = readSection(nsCount, "authority");
  const additionals = readSection(arCount, "additional");

  let extendedRcode = flagsByte2 & 0x0f;
  const opt = additionals.find((rr) => rr.typeCode === EDNS_OPT_TYPE);
  if (opt) {
    extendedRcode |= ((opt.ttl >>> 24) & 0xff) << 4;
  }

  return {
    id,
    flagsByte1,
    flagsByte2,
    rcode: extendedRcode,
    questions,
    answers,
    authorities,
    additionals,
    questionEnd,
  };
}

/**
 * Parses EDNS0 options inside an OPT RR RDATA slice.
 */
function parseEdnsOptions(rdata: Uint8Array): EdnsOption[] {
  const options: EdnsOption[] = [];
  let pos = 0;
  while (pos + 4 <= rdata.length) {
    const code = (rdata[pos] << 8) | rdata[pos + 1];
    const len = (rdata[pos + 2] << 8) | rdata[pos + 3];
    pos += 4;
    if (pos + len > rdata.length) break;
    options.push({ code, data: rdata.slice(pos, pos + len) });
    pos += len;
  }
  return options;
}

/**
 * Extracts EDNS0 and DNSSEC header flags (`DO`, `CD`, `AD`, `UDPSIZE`, EDNS options) from a DNS packet.
 *
 * @param packet - Raw DNS wire packet.
 * @returns Parsed Edns0Info metadata.
 */
export function parseEdns0(packet: Uint8Array): Edns0Info {
  const checkingDisabled = packet.length >= 4 && (packet[3] & DNS_FLAG_CD) !== 0;
  const authenticData = packet.length >= 4 && (packet[3] & DNS_FLAG_AD) !== 0;

  const parsed = parseWirePacket(packet);
  if (!parsed) {
    return {
      hasOpt: false,
      udpPayloadSize: 512,
      extendedRcode: 0,
      ednsVersion: 0,
      dnssecOk: false,
      checkingDisabled,
      authenticData,
      optStart: -1,
      optEnd: -1,
      options: [],
    };
  }

  const opt = parsed.additionals.find((rr) => rr.typeCode === EDNS_OPT_TYPE);
  if (!opt) {
    return {
      hasOpt: false,
      udpPayloadSize: 512,
      extendedRcode: 0,
      ednsVersion: 0,
      dnssecOk: false,
      checkingDisabled,
      authenticData,
      optStart: -1,
      optEnd: -1,
      options: [],
    };
  }

  const extendedRcode = (opt.ttl >>> 24) & 0xff;
  const ednsVersion = (opt.ttl >>> 16) & 0xff;
  const flags = opt.ttl & 0xffff;

  return {
    hasOpt: true,
    udpPayloadSize: Math.max(512, opt.rclass),
    extendedRcode,
    ednsVersion,
    dnssecOk: (flags & EDNS_DO_BIT) !== 0,
    checkingDisabled,
    authenticData,
    optStart: opt.rrStart,
    optEnd: opt.rrEnd,
    options: parseEdnsOptions(opt.rdata),
  };
}

/**
 * Serializes an EDNS0 OPT pseudo-RR (RFC 6891 §6.1).
 */
export function buildOptRr(params: {
  udpPayloadSize?: number;
  extendedRcode?: number;
  version?: number;
  dnssecOk?: boolean;
  options?: EdnsOption[];
}): Uint8Array {
  const payloadSize = Math.max(512, Math.min(65535, params.udpPayloadSize ?? DEFAULT_EDNS_UDP_PAYLOAD));
  const extRcode = (params.extendedRcode ?? 0) & 0xff;
  const version = (params.version ?? 0) & 0xff;
  const flags = params.dnssecOk ? EDNS_DO_BIT : 0;

  const options = params.options ?? [];
  let rdataLen = 0;
  for (const opt of options) {
    rdataLen += 4 + opt.data.length;
  }

  const optRr = new Uint8Array(11 + rdataLen);
  let p = 0;
  optRr[p++] = 0x00; // NAME = root
  optRr[p++] = 0x00;
  optRr[p++] = EDNS_OPT_TYPE; // TYPE = 41
  optRr[p++] = (payloadSize >> 8) & 0xff;
  optRr[p++] = payloadSize & 0xff;
  optRr[p++] = extRcode;
  optRr[p++] = version;
  optRr[p++] = (flags >> 8) & 0xff;
  optRr[p++] = flags & 0xff;
  optRr[p++] = (rdataLen >> 8) & 0xff;
  optRr[p++] = rdataLen & 0xff;

  for (const opt of options) {
    optRr[p++] = (opt.code >> 8) & 0xff;
    optRr[p++] = opt.code & 0xff;
    optRr[p++] = (opt.data.length >> 8) & 0xff;
    optRr[p++] = opt.data.length & 0xff;
    optRr.set(opt.data, p);
    p += opt.data.length;
  }

  return optRr;
}

/**
 * Inserts or updates the EDNS0 OPT RR in a DNS packet while preserving unrelated EDNS options,
 * UDP payload size, extended RCODE, and the DO flag unless explicitly overridden.
 *
 * @param packet - Raw DNS wire packet.
 * @param updates - Desired EDNS0 / DNSSEC header adjustments.
 * @returns Updated DNS packet bytes.
 */
export function upsertEdns0Opt(
  packet: Uint8Array,
  updates: {
    dnssecOk?: boolean;
    udpPayloadSize?: number;
    checkingDisabled?: boolean;
    replaceOption?: EdnsOption;
    removeOptionCode?: number;
  }
): Uint8Array {
  if (!packet || packet.length < 12) return packet;

  const existing = parseEdns0(packet);
  const nextDo = updates.dnssecOk !== undefined ? updates.dnssecOk : existing.dnssecOk;
  const nextPayload =
    updates.udpPayloadSize !== undefined
      ? updates.udpPayloadSize
      : existing.hasOpt
        ? Math.max(DEFAULT_EDNS_UDP_PAYLOAD, existing.udpPayloadSize)
        : DEFAULT_EDNS_UDP_PAYLOAD;

  let nextOptions = [...existing.options];
  if (updates.removeOptionCode !== undefined) {
    nextOptions = nextOptions.filter((o) => o.code !== updates.removeOptionCode);
  }
  if (updates.replaceOption) {
    const targetCode = updates.replaceOption.code;
    nextOptions = nextOptions.filter((o) => o.code !== targetCode);
    nextOptions.push(updates.replaceOption);
  }

  const optRr = buildOptRr({
    udpPayloadSize: nextPayload,
    extendedRcode: existing.extendedRcode,
    version: existing.ednsVersion,
    dnssecOk: nextDo,
    options: nextOptions,
  });

  let out: Uint8Array;
  if (existing.hasOpt && existing.optStart !== -1 && existing.optEnd !== -1) {
    const before = packet.slice(0, existing.optStart);
    const after = packet.slice(existing.optEnd);
    out = new Uint8Array(before.length + optRr.length + after.length);
    out.set(before, 0);
    out.set(optRr, before.length);
    out.set(after, before.length + optRr.length);
  } else {
    out = new Uint8Array(packet.length + optRr.length);
    out.set(packet, 0);
    out.set(optRr, packet.length);
    const arCount = ((packet[10] << 8) | packet[11]) + 1;
    out[10] = (arCount >> 8) & 0xff;
    out[11] = arCount & 0xff;
  }

  if (updates.checkingDisabled !== undefined) {
    if (updates.checkingDisabled) {
      out[3] |= DNS_FLAG_CD;
    } else {
      out[3] &= ~DNS_FLAG_CD;
    }
  }

  return out;
}

/**
 * Re-encodes an RR's RDATA with embedded compression pointers decompressed so removing
 * sibling RRs or truncating sections never corrupts pointer offsets.
 */
function decompressRrRdata(packet: Uint8Array, rr: ParsedWireRR): Uint8Array {
  const t = rr.typeCode;
  // Types whose RDATA begins directly with a compressed domain name:
  // NS(2), MD(3), MF(4), CNAME(5), MB(7), MG(8), MR(9), PTR(12), DNAME(39)
  if (t === 2 || t === 3 || t === 4 || t === 5 || t === 7 || t === 8 || t === 9 || t === 12 || t === 39) {
    const { name, read } = decodeName(packet, rr.rdataOffset);
    if (read > 0) {
      return encodeWireDomainName(name, false);
    }
    return rr.rdata;
  }

  // MX(15) / AFSDB(18) / RT(21) / KX(36): 2-byte preference + domain name
  if ((t === 15 || t === 18 || t === 21 || t === 36) && rr.rdata.length >= 3) {
    const { name, read } = decodeName(packet, rr.rdataOffset + 2);
    if (read > 0) {
      const encodedName = encodeWireDomainName(name, false);
      const out = new Uint8Array(2 + encodedName.length);
      out[0] = rr.rdata[0];
      out[1] = rr.rdata[1];
      out.set(encodedName, 2);
      return out;
    }
    return rr.rdata;
  }

  // SOA(6): MNAME + RNAME + 20 bytes timers
  if (t === 6 && rr.rdata.length >= 22) {
    const mname = decodeName(packet, rr.rdataOffset);
    if (mname.read > 0) {
      const rname = decodeName(packet, rr.rdataOffset + mname.read);
      const timersOffset = mname.read + rname.read;
      if (rname.read > 0 && timersOffset + 20 <= rr.rdata.length) {
        const mBytes = encodeWireDomainName(mname.name, false);
        const rBytes = encodeWireDomainName(rname.name, false);
        const out = new Uint8Array(mBytes.length + rBytes.length + 20);
        out.set(mBytes, 0);
        out.set(rBytes, mBytes.length);
        out.set(rr.rdata.slice(timersOffset, timersOffset + 20), mBytes.length + rBytes.length);
        return out;
      }
    }
    return rr.rdata;
  }

  // SRV(33): priority(2) + weight(2) + port(2) + target
  if (t === 33 && rr.rdata.length >= 7) {
    const target = decodeName(packet, rr.rdataOffset + 6);
    if (target.read > 0) {
      const tBytes = encodeWireDomainName(target.name, false);
      const out = new Uint8Array(6 + tBytes.length);
      out.set(rr.rdata.slice(0, 6), 0);
      out.set(tBytes, 6);
      return out;
    }
    return rr.rdata;
  }

  return rr.rdata;
}

/**
 * Serializes a single RR using uncompressed owner & RDATA names (pointer-safe).
 */
function serializeDecompressedRr(packet: Uint8Array, rr: ParsedWireRR): Uint8Array {
  if (rr.typeCode === EDNS_OPT_TYPE) {
    // OPT RR has root name (0x00) and raw RDATA options
    const out = new Uint8Array(11 + rr.rdata.length);
    out[0] = 0x00;
    out[1] = (rr.typeCode >> 8) & 0xff;
    out[2] = rr.typeCode & 0xff;
    out[3] = (rr.rclass >> 8) & 0xff;
    out[4] = rr.rclass & 0xff;
    out[5] = (rr.ttl >>> 24) & 0xff;
    out[6] = (rr.ttl >>> 16) & 0xff;
    out[7] = (rr.ttl >>> 8) & 0xff;
    out[8] = rr.ttl & 0xff;
    out[9] = (rr.rdata.length >> 8) & 0xff;
    out[10] = rr.rdata.length & 0xff;
    out.set(rr.rdata, 11);
    return out;
  }

  const nameBytes = encodeWireDomainName(rr.name, false);
  const rdataBytes = decompressRrRdata(packet, rr);
  const out = new Uint8Array(nameBytes.length + 10 + rdataBytes.length);
  out.set(nameBytes, 0);
  let p = nameBytes.length;
  out[p++] = (rr.typeCode >> 8) & 0xff;
  out[p++] = rr.typeCode & 0xff;
  out[p++] = (rr.rclass >> 8) & 0xff;
  out[p++] = rr.rclass & 0xff;
  out[p++] = (rr.ttl >>> 24) & 0xff;
  out[p++] = (rr.ttl >>> 16) & 0xff;
  out[p++] = (rr.ttl >>> 8) & 0xff;
  out[p++] = rr.ttl & 0xff;
  out[p++] = (rdataBytes.length >> 8) & 0xff;
  out[p++] = rdataBytes.length & 0xff;
  out.set(rdataBytes, p);
  return out;
}

/**
 * Rebuilds a DNS response packet from parsed header/question + filtered RR lists.
 */
function rebuildPacketFromSections(
  originalPacket: Uint8Array,
  parsed: ParsedWirePacket,
  answers: ParsedWireRR[],
  authorities: ParsedWireRR[],
  additionals: ParsedWireRR[]
): Uint8Array {
  const headerAndQuestion = originalPacket.slice(0, parsed.questionEnd);
  const serializedAnswers = answers.map((rr) => serializeDecompressedRr(originalPacket, rr));
  const serializedAuth = authorities.map((rr) => serializeDecompressedRr(originalPacket, rr));
  const serializedAdd = additionals.map((rr) => serializeDecompressedRr(originalPacket, rr));

  let totalLen = headerAndQuestion.length;
  for (const b of serializedAnswers) totalLen += b.length;
  for (const b of serializedAuth) totalLen += b.length;
  for (const b of serializedAdd) totalLen += b.length;

  const out = new Uint8Array(totalLen);
  out.set(headerAndQuestion, 0);
  out[6] = (answers.length >> 8) & 0xff;
  out[7] = answers.length & 0xff;
  out[8] = (authorities.length >> 8) & 0xff;
  out[9] = authorities.length & 0xff;
  out[10] = (additionals.length >> 8) & 0xff;
  out[11] = additionals.length & 0xff;

  let offset = headerAndQuestion.length;
  for (const b of serializedAnswers) {
    out.set(b, offset);
    offset += b.length;
  }
  for (const b of serializedAuth) {
    out.set(b, offset);
    offset += b.length;
  }
  for (const b of serializedAdd) {
    out.set(b, offset);
    offset += b.length;
  }

  return out;
}

/**
 * Strips unsolicited DNSSEC records (`RRSIG`, `NSEC`, `NSEC3`) when the client query
 * did not request DNSSEC (`DO=0`) per RFC 4035 §3.2.1.
 */
export function stripDnssecRecordsForNonDoClient(
  packet: Uint8Array,
  queryType: string
): Uint8Array {
  const upperType = queryType.toUpperCase();
  const explicitDnssecType =
    upperType === "RRSIG" ||
    upperType === "NSEC" ||
    upperType === "NSEC3" ||
    upperType === "ANY";

  const parsed = parseWirePacket(packet);
  if (!parsed) return packet;

  const keepRr = (rr: ParsedWireRR): boolean => {
    if (explicitDnssecType) return true;
    return !DNSSEC_RR_TYPES.has(rr.typeCode);
  };

  const hasDnssecRrs =
    !explicitDnssecType &&
    (parsed.answers.some((rr) => DNSSEC_RR_TYPES.has(rr.typeCode)) ||
      parsed.authorities.some((rr) => DNSSEC_RR_TYPES.has(rr.typeCode)) ||
      parsed.additionals.some((rr) => DNSSEC_RR_TYPES.has(rr.typeCode)));

  if (!hasDnssecRrs) {
    return packet;
  }

  return rebuildPacketFromSections(
    packet,
    parsed,
    parsed.answers.filter(keepRr),
    parsed.authorities.filter(keepRr),
    parsed.additionals.filter(keepRr)
  );
}

/**
 * Applies RFC 4035 §3.2 / RFC 6840 §5.7-5.8 / RFC 6891 inbound response rules:
 * - Echoes the client's `CD` bit (`0x10`).
 * - Sets `AD=1` (`0x20`) ONLY when DNSSEC validation returned `SECURE` and the client asked for
 *   validation signal (`DO=1` or `AD=1`), clearing `AD=0` otherwise.
 * - Strips unsolicited DNSSEC RRs (`RRSIG`/`NSEC`/`NSEC3`) when inbound `DO=0`.
 * - Preserves/adjusts EDNS0 OPT RR to match client's EDNS0 capability (`DO` bit & UDP payload size).
 */
export function applyInboundDnssecResponsePolicy(params: {
  queryRaw: Uint8Array;
  queryType: string;
  responseRaw: Uint8Array;
  status: DnssecValidationStatus;
}): Uint8Array {
  const { queryRaw, queryType, responseRaw, status } = params;
  if (!responseRaw || responseRaw.length < 12) return responseRaw;

  const queryEdns = parseEdns0(queryRaw);
  let out: Uint8Array = new Uint8Array(responseRaw);

  if (!queryEdns.dnssecOk) {
    out = stripDnssecRecordsForNonDoClient(out, queryType);
  }

  // Handle OPT RR in response based on inbound client's EDNS0 capability
  const respEdns = parseEdns0(out);
  if (queryEdns.hasOpt) {
    if (!respEdns.hasOpt || respEdns.dnssecOk !== queryEdns.dnssecOk) {
      out = upsertEdns0Opt(out, {
        dnssecOk: queryEdns.dnssecOk,
        udpPayloadSize: DEFAULT_EDNS_UDP_PAYLOAD,
      });
    }
  } else if (respEdns.hasOpt && respEdns.optStart !== -1 && respEdns.optEnd !== -1) {
    // Client did not send OPT (plain RFC 1035) -> strip OPT RR per RFC 6891 §6.1.1
    const before = out.slice(0, respEdns.optStart);
    const after = out.slice(respEdns.optEnd);
    const stripped = new Uint8Array(before.length + after.length);
    stripped.set(before, 0);
    stripped.set(after, before.length);
    const arCount = Math.max(0, ((out[10] << 8) | out[11]) - 1);
    stripped[10] = (arCount >> 8) & 0xff;
    stripped[11] = arCount & 0xff;
    out = stripped;
  }

  // Echo CD bit from inbound query (RFC 4035 §3.2.2)
  if (queryEdns.checkingDisabled) {
    out[3] |= DNS_FLAG_CD;
  } else {
    out[3] &= ~DNS_FLAG_CD;
  }

  // Set AD bit strictly according to validated DNSSEC status (RFC 6840 §5.7-5.8)
  const shouldSetAd = status === "SECURE" && (queryEdns.dnssecOk || queryEdns.authenticData);
  if (shouldSetAd) {
    out[3] |= DNS_FLAG_AD;
  } else {
    out[3] &= ~DNS_FLAG_AD;
  }

  return out;
}

/**
 * Truncates an oversized DNS UDP response cleanly on RR boundaries and sets `TC=1`
 * per RFC 1035 §4.2.1 and RFC 6891 §6.2.3 (never slicing mid-RR).
 *
 * @param responseRaw - Full wire-format DNS response.
 * @param maxUdpPayload - Maximum UDP payload allowed (512 without EDNS0, or client EDNS0 size capped safely).
 * @returns Response fitting within `maxUdpPayload`.
 */
export function truncateUdpResponse(
  responseRaw: Uint8Array,
  maxUdpPayload: number
): Uint8Array {
  const effectiveMax = Math.max(512, maxUdpPayload);
  if (!responseRaw || responseRaw.length <= effectiveMax) {
    return responseRaw;
  }

  const parsed = parseWirePacket(responseRaw);
  if (!parsed) {
    const minimal = new Uint8Array(Math.min(12, responseRaw.length));
    minimal.set(responseRaw.slice(0, minimal.length));
    if (minimal.length >= 12) {
      minimal[2] |= DNS_FLAG_TC;
      minimal[6] = 0;
      minimal[7] = 0;
      minimal[8] = 0;
      minimal[9] = 0;
      minimal[10] = 0;
      minimal[11] = 0;
    }
    return minimal;
  }

  const optRr = parsed.additionals.find((rr) => rr.typeCode === EDNS_OPT_TYPE);
  const serializedOpt = optRr ? serializeDecompressedRr(responseRaw, optRr) : null;
  const optBudget = serializedOpt ? serializedOpt.length : 0;

  if (parsed.questionEnd + optBudget > effectiveMax) {
    // Even question + OPT wouldn't fit; return header (+ question if it fits) with TC=1
    if (parsed.questionEnd <= effectiveMax) {
      const out = new Uint8Array(parsed.questionEnd);
      out.set(responseRaw.slice(0, parsed.questionEnd), 0);
      out[2] |= DNS_FLAG_TC;
      out[6] = 0;
      out[7] = 0;
      out[8] = 0;
      out[9] = 0;
      out[10] = 0;
      out[11] = 0;
      return out;
    }
    const hdrOnly = new Uint8Array(12);
    hdrOnly.set(responseRaw.slice(0, 12), 0);
    hdrOnly[2] |= DNS_FLAG_TC;
    hdrOnly[4] = 0;
    hdrOnly[5] = 0;
    hdrOnly[6] = 0;
    hdrOnly[7] = 0;
    hdrOnly[8] = 0;
    hdrOnly[9] = 0;
    hdrOnly[10] = 0;
    hdrOnly[11] = 0;
    return hdrOnly;
  }

  // Keep complete Answer RRs that fit before setting TC=1
  const keptAnswers: ParsedWireRR[] = [];
  let runningBytes = parsed.questionEnd + optBudget;
  for (const rr of parsed.answers) {
    const serializedLen = serializeDecompressedRr(responseRaw, rr).length;
    if (runningBytes + serializedLen > effectiveMax) {
      break;
    }
    keptAnswers.push(rr);
    runningBytes += serializedLen;
  }

  const rebuilt = rebuildPacketFromSections(
    responseRaw,
    parsed,
    keptAnswers,
    [],
    optRr ? [optRr] : []
  );
  rebuilt[2] |= DNS_FLAG_TC;
  return rebuilt;
}

/** Helper exported for resolving RR type names to code cleanly. */
export function getDnsTypeCode(typeName: string): number {
  return DNS_TYPE_TO_CODE[typeName.toUpperCase()] || 0;
}
