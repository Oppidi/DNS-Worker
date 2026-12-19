import {
  decodeName,
  encodeWireDomainName,
  type ParsedWireRR,
} from "../../../utils/dns";
import { RR_TYPE_NSEC, type RrsigRecord } from "./types";

/**
 * Normalizes a DNS domain name to lowercase without trailing dots (`.` represented as `""`).
 */
export function normalizeZoneName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Returns true if `owner` is equal to `zone` or a subdomain beneath `zone`.
 */
export function isDomainWithinZone(owner: string, zone: string): boolean {
  const cleanOwner = normalizeZoneName(owner);
  const cleanZone = normalizeZoneName(zone);
  if (cleanZone === "") return true;
  return cleanOwner === cleanZone || cleanOwner.endsWith(`.${cleanZone}`);
}

/**
 * Compares two normalized DNS names using RFC 4034 §6.1 canonical ordering (right-to-left labels).
 */
export function compareCanonicalDnsName(a: string, b: string): number {
  const labelsA = a ? a.split(".").reverse() : [];
  const labelsB = b ? b.split(".").reverse() : [];
  const minLen = Math.min(labelsA.length, labelsB.length);
  for (let i = 0; i < minLen; i++) {
    const la = labelsA[i];
    const lb = labelsB[i];
    const byteMin = Math.min(la.length, lb.length);
    for (let j = 0; j < byteMin; j++) {
      const ca = la.charCodeAt(j);
      const cb = lb.charCodeAt(j);
      if (ca !== cb) return ca - cb;
    }
    if (la.length !== lb.length) return la.length - lb.length;
  }
  return labelsA.length - labelsB.length;
}

/** Returns true if an NSEC range `[owner, nextDomain)` strictly covers `target`. */
export function nsecCoversName(owner: string, nextDomain: string, target: string): boolean {
  const cmpOwnerNext = compareCanonicalDnsName(owner, nextDomain);
  const cmpOwnerTarget = compareCanonicalDnsName(owner, target);
  const cmpTargetNext = compareCanonicalDnsName(target, nextDomain);
  if (cmpOwnerNext < 0) {
    return cmpOwnerTarget < 0 && cmpTargetNext < 0;
  }
  // Last NSEC in zone wrapping around to zone apex
  return cmpOwnerTarget < 0 || cmpTargetNext < 0;
}

/** Computes RFC 5155 NSEC3 SHA-1 hash for `name` (caps iterations to avoid CPU DoS). */
export async function computeNsec3Hash(
  name: string,
  hashAlg: number,
  salt: Uint8Array,
  iterations: number
): Promise<Uint8Array | null> {
  if (hashAlg !== 1 || iterations > 150) return null;
  const wireName = encodeWireDomainName(name, true);
  let input = new Uint8Array(wireName.length + salt.length);
  input.set(wireName, 0);
  input.set(salt, wireName.length);
  let digest = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
  for (let i = 0; i < iterations; i++) {
    const nextInput = new Uint8Array(digest.length + salt.length);
    nextInput.set(digest, 0);
    nextInput.set(salt, digest.length);
    digest = new Uint8Array(await crypto.subtle.digest("SHA-1", nextInput));
  }
  return digest;
}

/** Decodes RFC 4648 base32hex (used for NSEC3 owner labels) into raw bytes. */
export function decodeBase32Hex(input: string): Uint8Array | null {
  const alphabet = "0123456789abcdefghijklmnopqrstuv";
  const clean = input.toLowerCase().replace(/=+$/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Canonicalizes RDATA per RFC 4034 §6.2 (decompressing and ASCII-lowercasing embedded domain names).
 */
function canonicalizeRdata(packet: Uint8Array, rr: ParsedWireRR): Uint8Array {
  const t = rr.typeCode;

  // Types whose RDATA is a single domain name (NS, MD, MF, CNAME, MB, MG, MR, PTR, DNAME)
  if (t === 2 || t === 3 || t === 4 || t === 5 || t === 7 || t === 8 || t === 9 || t === 12 || t === 39) {
    const { name, read } = decodeName(packet, rr.rdataOffset);
    return read > 0 ? encodeWireDomainName(name, true) : rr.rdata;
  }

  // MX(15), AFSDB(18), RT(21), KX(36): 2-byte integer + domain name
  if ((t === 15 || t === 18 || t === 21 || t === 36) && rr.rdata.length >= 3) {
    const { name, read } = decodeName(packet, rr.rdataOffset + 2);
    if (read > 0) {
      const nameBytes = encodeWireDomainName(name, true);
      const out = new Uint8Array(2 + nameBytes.length);
      out[0] = rr.rdata[0];
      out[1] = rr.rdata[1];
      out.set(nameBytes, 2);
      return out;
    }
    return rr.rdata;
  }

  // SOA(6): MNAME + RNAME + 20 bytes
  if (t === 6 && rr.rdata.length >= 22) {
    const mname = decodeName(packet, rr.rdataOffset);
    if (mname.read > 0) {
      const rname = decodeName(packet, rr.rdataOffset + mname.read);
      const timersOffset = mname.read + rname.read;
      if (rname.read > 0 && timersOffset + 20 <= rr.rdata.length) {
        const mBytes = encodeWireDomainName(mname.name, true);
        const rBytes = encodeWireDomainName(rname.name, true);
        const out = new Uint8Array(mBytes.length + rBytes.length + 20);
        out.set(mBytes, 0);
        out.set(rBytes, mBytes.length);
        out.set(rr.rdata.slice(timersOffset, timersOffset + 20), mBytes.length + rBytes.length);
        return out;
      }
    }
    return rr.rdata;
  }

  // SRV(33): priority(2) + weight(2) + port(2) + target (RFC 4034 §6.2 notes SRV target MUST be lowercased)
  if (t === 33 && rr.rdata.length >= 7) {
    const target = decodeName(packet, rr.rdataOffset + 6);
    if (target.read > 0) {
      const tBytes = encodeWireDomainName(target.name, true);
      const out = new Uint8Array(6 + tBytes.length);
      out.set(rr.rdata.slice(0, 6), 0);
      out.set(tBytes, 6);
      return out;
    }
    return rr.rdata;
  }

  // RP(17): mbox-dname + txt-dname
  if (t === 17 && rr.rdata.length >= 2) {
    const mbox = decodeName(packet, rr.rdataOffset);
    if (mbox.read > 0) {
      const txt = decodeName(packet, rr.rdataOffset + mbox.read);
      if (txt.read > 0) {
        const mBytes = encodeWireDomainName(mbox.name, true);
        const tBytes = encodeWireDomainName(txt.name, true);
        const out = new Uint8Array(mBytes.length + tBytes.length);
        out.set(mBytes, 0);
        out.set(tBytes, mBytes.length);
        return out;
      }
    }
    return rr.rdata;
  }

  // NSEC(47): next-domain-name + type bitmap (not compressed, but lowercase next domain name)
  if (t === RR_TYPE_NSEC && rr.rdata.length >= 2) {
    const nextDom = decodeName(packet, rr.rdataOffset);
    if (nextDom.read > 0 && nextDom.read <= rr.rdata.length) {
      const nextBytes = encodeWireDomainName(nextDom.name, true);
      const rest = rr.rdata.slice(nextDom.read);
      const out = new Uint8Array(nextBytes.length + rest.length);
      out.set(nextBytes, 0);
      out.set(rest, nextBytes.length);
      return out;
    }
    return rr.rdata;
  }

  return rr.rdata;
}

/**
 * Computes canonical owner wire name accounting for wildcard label expansion (RFC 4034 §3.1.8.1).
 */
function buildCanonicalOwnerWire(ownerName: string, rrsigLabels: number): Uint8Array | null {
  const clean = normalizeZoneName(ownerName);
  const labels = clean ? clean.split(".") : [];
  if (rrsigLabels > labels.length) {
    return null; // Invalid RRSIG label count
  }
  if (rrsigLabels === labels.length) {
    return encodeWireDomainName(clean, true);
  }
  // Wildcard expansion: prepend `*` to the rightmost `rrsigLabels` labels
  const suffix = labels.slice(labels.length - rrsigLabels);
  const wildcardName = ["*", ...suffix].join(".");
  return encodeWireDomainName(wildcardName, true);
}

/**
 * Lexicographically compares two Uint8Arrays per RFC 4034 §6.3.
 */
export function compareCanonicalRdata(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return a.length - b.length;
}

/**
 * Builds the exact canonical byte string signed by `rrsig` over `rrset` (RFC 4034 §3.1.8.1).
 */
export function buildRrsigSignedData(
  packet: Uint8Array,
  rrset: ParsedWireRR[],
  rrsig: RrsigRecord
): Uint8Array | null {
  if (rrset.length === 0) return null;
  const first = rrset[0];
  const canonicalOwner = buildCanonicalOwnerWire(first.name, rrsig.labels);
  if (!canonicalOwner) return null;

  const canonicalRdatas = rrset.map((rr) => canonicalizeRdata(packet, rr));
  canonicalRdatas.sort(compareCanonicalRdata);

  let totalLen = rrsig.rrsigPrefixWithoutSig.length;
  for (const rdata of canonicalRdatas) {
    totalLen += canonicalOwner.length + 10 + rdata.length;
  }

  const out = new Uint8Array(totalLen);
  out.set(rrsig.rrsigPrefixWithoutSig, 0);
  let pos = rrsig.rrsigPrefixWithoutSig.length;

  for (const rdata of canonicalRdatas) {
    out.set(canonicalOwner, pos);
    pos += canonicalOwner.length;
    out[pos++] = (first.typeCode >> 8) & 0xff;
    out[pos++] = first.typeCode & 0xff;
    out[pos++] = (first.rclass >> 8) & 0xff;
    out[pos++] = first.rclass & 0xff;
    out[pos++] = (rrsig.originalTtl >>> 24) & 0xff;
    out[pos++] = (rrsig.originalTtl >>> 16) & 0xff;
    out[pos++] = (rrsig.originalTtl >>> 8) & 0xff;
    out[pos++] = rrsig.originalTtl & 0xff;
    out[pos++] = (rdata.length >> 8) & 0xff;
    out[pos++] = rdata.length & 0xff;
    out.set(rdata, pos);
    pos += rdata.length;
  }

  return out;
}
