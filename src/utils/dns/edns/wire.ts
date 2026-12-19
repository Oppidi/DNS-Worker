import { DNS_TYPE_TO_CODE } from "../constants";
import { decodeName, getQTypeName } from "../decoder";
import {
  DEFAULT_EDNS_UDP_PAYLOAD,
  DNS_FLAG_AD,
  DNS_FLAG_CD,
  EDNS_DO_BIT,
  EDNS_OPT_TYPE,
  type Edns0Info,
  type EdnsOption,
  type ParsedWirePacket,
  type ParsedWireQuestion,
  type ParsedWireRR,
} from "./types";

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

/** Helper exported for resolving RR type names to code cleanly. */
export function getDnsTypeCode(typeName: string): number {
  return DNS_TYPE_TO_CODE[typeName.toUpperCase()] || 0;
}
