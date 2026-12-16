import { DNS_TYPE_TO_CODE } from "./constants";
import { decodeName } from "./decoder";
import { DEFAULT_EDNS_UDP_PAYLOAD, DNS_FLAG_CD, buildOptRr, parseEdns0 } from "./edns";
import { encodeRData } from "./rdata";

/**
 * Structured details of a DNS record.
 */
export interface DNSRecord {
  /** The owner domain name. If omitted, points to the original query name using compression pointers. */
  name?: string;
  /** The record type, e.g. "A", "AAAA", "CNAME", "TXT". */
  type: string;
  /** The value/payload of the record. */
  value: string;
  /** Time-To-Live in seconds. */
  ttl?: number;
}

/**
 * Encodes a domain name into wire-format DNS labels (RFC 1035), terminating with a root zero byte.
 *
 * @param name - The domain name to encode.
 * @returns An array of bytes representing the encoded DNS name.
 */
function encodeDomainLabels(name: string): number[] {
  const normalizedName = name.replace(/\.+$/, "");
  const labels = normalizedName ? normalizedName.split(".") : [];
  const bytes: number[] = [];
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) {
      throw new Error(`Invalid DNS label length (${label.length}) in "${name}"`);
    }
    bytes.push(label.length);
    for (let i = 0; i < label.length; i++) {
      bytes.push(label.charCodeAt(i));
    }
  }
  bytes.push(0); // Root
  return bytes;
}

/**
 * Builds a raw DNS query packet from a domain name and record type string.
 *
 * @param name - The domain name to query.
 * @param type - The record type string.
 * @returns A Uint8Array representing the raw DNS query packet.
 */
export function buildDNSQuery(name: string, type: string): Uint8Array {
  const header = new Uint8Array(12);
  const id = crypto.getRandomValues(new Uint16Array(1))[0];
  header[0] = id >> 8;
  header[1] = id & 0xff;
  header[2] = 0x01; // QR=0, Opcode=0, AA=0, TC=0, RD=1
  header[3] = 0x00; // RA=0, Z=0, RCODE=0
  header[4] = 0x00; // QDCOUNT (High)
  header[5] = 0x01; // QDCOUNT (Low) - 1 Question
  header[6] = 0x00; // ANCOUNT
  header[7] = 0x00;
  header[8] = 0x00; // NSCOUNT
  header[9] = 0x00;
  header[10] = 0x00; // ARCOUNT
  header[11] = 0x00;

  const question: number[] = encodeDomainLabels(name);

  const typeCode = DNS_TYPE_TO_CODE[type] || 1;
  question.push(typeCode >> 8);
  question.push(typeCode & 0xff);
  question.push(0x00); // Class IN
  question.push(0x01);

  const raw = new Uint8Array(header.length + question.length);
  raw.set(header);
  raw.set(new Uint8Array(question), header.length);
  return raw;
}

/**
 * Attaches an RFC 6891 OPT RR echoing the inbound query's EDNS0/DO capability onto a synthesized response.
 */
function attachResponseOptIfRequested(queryRaw: Uint8Array | undefined, responseRaw: Uint8Array): Uint8Array {
  if (!queryRaw || queryRaw.length < 12) return responseRaw;
  const queryEdns = parseEdns0(queryRaw);
  if (!queryEdns.hasOpt) return responseRaw;

  const optRr = buildOptRr({
    udpPayloadSize: DEFAULT_EDNS_UDP_PAYLOAD,
    dnssecOk: queryEdns.dnssecOk,
  });
  if (responseRaw.length + optRr.length > 65535) return responseRaw;

  const out = new Uint8Array(responseRaw.length + optRr.length);
  out.set(responseRaw, 0);
  out.set(optRr, responseRaw.length);
  const arCount = ((out[10] << 8) | out[11]) + 1;
  out[10] = (arCount >> 8) & 0xff;
  out[11] = arCount & 0xff;
  return out;
}

/**
 * Creates a standard SERVFAIL response packet (RFC 1035).
 *
 * @param queryRaw - Optional raw incoming DNS query to echo ID and flags from.
 * @returns A 12-byte DNS header with RCODE 2 (SERVFAIL).
 */
export function createServFail(queryRaw?: Uint8Array): Uint8Array {
  const res = new Uint8Array(12);
  if (queryRaw && queryRaw.length >= 12) {
    res.set(queryRaw.slice(0, 12));
  }
  res[2] = (res[2] & 0x01) | 0x80; // QR=1, inherit RD
  res[3] = (res[3] & DNS_FLAG_CD) | 0x82; // RA=1, preserve CD, AD=0, ServFail (RCODE 2)
  res[6] = 0;
  res[7] = 0;
  res[8] = 0;
  res[9] = 0;
  res[10] = 0;
  res[11] = 0;
  return res;
}

/**
 * Builds a raw DNS response packet containing multiple answer resource records.
 *
 * @param queryRaw - The raw incoming DNS query packet buffer.
 * @param records - The array of DNS records to include in the answers section.
 * @param rcode - The response error code (defaults to 0, i.e. NOERROR).
 * @returns A Uint8Array containing the compiled DNS response packet.
 */
export function buildResponseMulti(
  queryRaw: Uint8Array,
  records: DNSRecord[],
  rcode: number = 0
): Uint8Array {
  try {
    if (!queryRaw || queryRaw.length < 12) {
      return createServFail(queryRaw);
    }

    const header = new Uint8Array(12);
    header.set(queryRaw.slice(0, 12));
    header[2] = (header[2] & 0x01) | 0x84; // QR=1, AA=1, inherit RD
    header[3] = 0x80 | (queryRaw[3] & DNS_FLAG_CD) | (rcode & 0x0f); // RA=1, preserve CD, AD=0, RCODE

    let qEnd = 12;
    const qCount = (queryRaw[4] << 8) | queryRaw[5];
    for (let i = 0; i < qCount; i++) {
      const { read } = decodeName(queryRaw, qEnd);
      if (read === 0) {
        return createServFail(queryRaw);
      }
      qEnd += read + 4;
      if (qEnd > queryRaw.length) {
        return createServFail(queryRaw);
      }
    }
    const questionSection = queryRaw.slice(12, qEnd);

    header[4] = (qCount >> 8) & 0xff;
    header[5] = qCount & 0xff;
    header[6] = (records.length >> 8) & 0xff;
    header[7] = records.length & 0xff; // ANCOUNT
    header[8] = 0;
    header[9] = 0; // NSCOUNT
    header[10] = 0;
    header[11] = 0; // ARCOUNT

    if (records.length === 0) {
      const res = new Uint8Array(12 + questionSection.length);
      res.set(header);
      res.set(questionSection, 12);
      return attachResponseOptIfRequested(queryRaw, res);
    }

    const answerRRs: Uint8Array[] = [];
    let totalLength = 12 + questionSection.length;

    for (const record of records) {
      const { name, type, value, ttl = 60 } = record;

      let nameBytes: number[] = [];
      if (!name) {
        nameBytes = [0xc0, 0x0c]; // Pointer to the first question
      } else {
        nameBytes = encodeDomainLabels(name);
      }

      const data = encodeRData(type, value);
      const rdlength = data.length;

      const rr = new Uint8Array(nameBytes.length + 10 + rdlength);
      rr.set(nameBytes, 0);
      let offset = nameBytes.length;

      const tCode = DNS_TYPE_TO_CODE[type] || 1;
      rr[offset++] = tCode >> 8;
      rr[offset++] = tCode & 0xff;
      rr[offset++] = 0;
      rr[offset++] = 1; // Class IN
      rr[offset++] = (ttl >> 24) & 0xff;
      rr[offset++] = (ttl >> 16) & 0xff;
      rr[offset++] = (ttl >> 8) & 0xff;
      rr[offset++] = ttl & 0xff;
      rr[offset++] = (rdlength >> 8) & 0xff;
      rr[offset++] = rdlength & 0xff;
      rr.set(data, offset);

      answerRRs.push(rr);
      totalLength += rr.length;
    }

    if (totalLength > 65535) {
      return createServFail(queryRaw);
    }

    const res = new Uint8Array(totalLength);
    res.set(header, 0);
    res.set(questionSection, 12);

    let currentOffset = 12 + questionSection.length;
    for (const rr of answerRRs) {
      res.set(rr, currentOffset);
      currentOffset += rr.length;
    }

    return attachResponseOptIfRequested(queryRaw, res);
  } catch (e) {
    console.error("Critical error in buildResponseMulti:", e);
    const fallback = new Uint8Array(12);
    fallback.set(queryRaw.slice(0, 12));
    fallback[2] |= 0x80;
    fallback[3] = (fallback[3] & 0xf0) | 0x02; // ServFail
    return fallback;
  }
}

/**
 * Builds a raw DNS response packet containing a single answer resource record.
 *
 * @param queryRaw - The raw incoming DNS query packet buffer.
 * @param type - The record type.
 * @param value - The record payload value.
 * @param ttl - Time-To-Live in seconds (defaults to 60).
 * @param rcode - The response error code (defaults to 0).
 * @returns A Uint8Array containing the compiled DNS response packet.
 */
export function buildResponse(
  queryRaw: Uint8Array,
  type: string,
  value: string,
  ttl: number = 60,
  rcode: number = 0
): Uint8Array {
  try {
    if (!queryRaw || queryRaw.length < 12) {
      return createServFail(queryRaw);
    }

    const header = new Uint8Array(12);
    header.set(queryRaw.slice(0, 12));
    header[2] = (header[2] & 0x01) | 0x84; // QR=1, AA=1, inherit RD
    header[3] = 0x80 | (queryRaw[3] & DNS_FLAG_CD) | (rcode & 0x0f); // RA=1, preserve CD, AD=0, RCODE

    let qEnd = 12;
    const qCount = (queryRaw[4] << 8) | queryRaw[5];
    for (let i = 0; i < qCount; i++) {
      const { read } = decodeName(queryRaw, qEnd);
      if (read === 0) {
        return createServFail(queryRaw);
      }
      qEnd += read + 4;
      if (qEnd > queryRaw.length) {
        return createServFail(queryRaw);
      }
    }
    const questionSection = queryRaw.slice(12, qEnd);

    header[4] = (qCount >> 8) & 0xff;
    header[5] = qCount & 0xff;
    header[6] = 0;
    header[7] = value ? 1 : 0; // ANCOUNT
    header[8] = 0;
    header[9] = 0; // NSCOUNT
    header[10] = 0;
    header[11] = 0; // ARCOUNT

    if (!value) {
      const res = new Uint8Array(12 + questionSection.length);
      res.set(header);
      res.set(questionSection, 12);
      return attachResponseOptIfRequested(queryRaw, res);
    }

    const data = encodeRData(type, value);
    const rdlength = data.length;

    const answerRR = new Uint8Array(12 + rdlength);
    answerRR[0] = 0xc0;
    answerRR[1] = 0x0c; // Pointer to original query name
    const tCode = DNS_TYPE_TO_CODE[type] || 1;
    answerRR[2] = tCode >> 8;
    answerRR[3] = tCode & 0xff;
    answerRR[4] = 0;
    answerRR[5] = 1; // Class IN
    answerRR[6] = (ttl >> 24) & 0xff;
    answerRR[7] = (ttl >> 16) & 0xff;
    answerRR[8] = (ttl >> 8) & 0xff;
    answerRR[9] = ttl & 0xff;
    answerRR[10] = (rdlength >> 8) & 0xff;
    answerRR[11] = rdlength & 0xff;
    answerRR.set(data, 12);

    const totalLen = 12 + questionSection.length + answerRR.length;
    if (totalLen > 65535) {
      return createServFail(queryRaw);
    }

    const res = new Uint8Array(totalLen);
    res.set(header);
    res.set(questionSection, 12);
    res.set(answerRR, 12 + questionSection.length);
    return attachResponseOptIfRequested(queryRaw, res);
  } catch (e) {
    console.error("Critical error in buildResponse:", e);
    const fallback = new Uint8Array(12);
    fallback.set(queryRaw.slice(0, 12));
    fallback[2] |= 0x80;
    fallback[3] = (fallback[3] & 0xf0) | 0x02; // ServFail
    return fallback;
  }
}

/**
 * Rewrites the TTL field (in seconds) of all Answer and Authority resource records
 * in a raw DNS wire response packet, leaving Question and EDNS0 OPT records intact.
 *
 * @param raw - The raw DNS wire response packet.
 * @param ttl - Target TTL in seconds (clamped to 0..2147483647).
 * @returns A new Uint8Array with updated TTL bytes.
 */
export function rewriteDNSPacketTTL(raw: Uint8Array, ttl: number): Uint8Array {
  if (!raw || raw.length < 12) {
    return raw;
  }

  const safeTtl = Math.max(0, Math.min(2147483647, Math.floor(ttl)));
  const out = new Uint8Array(raw);
  const qCount = (out[4] << 8) | out[5];
  const anCount = (out[6] << 8) | out[7];
  const nsCount = (out[8] << 8) | out[9];
  const arCount = (out[10] << 8) | out[11];
  const rrCount = anCount + nsCount + arCount;

  if (rrCount === 0) {
    return out;
  }

  let offset = 12;
  for (let i = 0; i < qCount; i++) {
    if (offset >= out.length) return out;
    const { read } = decodeName(out, offset);
    if (read === 0) return out;
    offset += read + 4;
    if (offset > out.length) return out;
  }

  for (let i = 0; i < rrCount; i++) {
    if (offset >= out.length) break;
    const { read } = decodeName(out, offset);
    if (read === 0) break;
    offset += read;

    if (offset + 10 > out.length) break;
    const typeCode = (out[offset] << 8) | out[offset + 1];
    const rdLength = (out[offset + 8] << 8) | out[offset + 9];
    if (offset + 10 + rdLength > out.length) break;

    // Preserve EDNS0 OPT pseudo-RR (type 41) because its TTL field stores extended RCODE/flags
    if (typeCode !== 41) {
      out[offset + 4] = (safeTtl >>> 24) & 0xff;
      out[offset + 5] = (safeTtl >>> 16) & 0xff;
      out[offset + 6] = (safeTtl >>> 8) & 0xff;
      out[offset + 7] = safeTtl & 0xff;
    }

    offset += 10 + rdLength;
  }

  return out;
}
