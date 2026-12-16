import {
  buildDNSQuery,
  decodeName,
  encodeWireDomainName,
  parseWirePacket,
  upsertEdns0Opt,
  type DnssecValidationStatus,
  type ParsedWirePacket,
  type ParsedWireRR,
} from "../../utils/dns";

/**
 * Official IANA Root Zone (`.`) Trust Anchors (from `root-anchors.xml`).
 * Includes KSK-2017 (20326) and KSK-2024 (38696).
 */
export const ROOT_TRUST_ANCHORS: ReadonlyArray<{
  keyTag: number;
  algorithm: number;
  digestType: number;
  digestHex: string;
}> = [
  {
    keyTag: 20326,
    algorithm: 8,
    digestType: 2,
    digestHex: "e06d44b80b8f1d39a95c0b0d7c65d08458e880409bbc683457104237c7f8ec8d",
  },
  {
    keyTag: 38696,
    algorithm: 8,
    digestType: 2,
    digestHex: "683d2d0acb8c9b712a1948b27f741219298d0a450d612c483af444a4c0fb2b16",
  },
];

const RR_TYPE_DS = 43;
const RR_TYPE_RRSIG = 46;
const RR_TYPE_NSEC = 47;
const RR_TYPE_DNSKEY = 48;
const RR_TYPE_NSEC3 = 50;
const RR_TYPE_SOA = 6;
const RR_TYPE_OPT = 41;

const DNSKEY_FLAG_ZONE_KEY = 0x0100;
const DNSKEY_FLAG_REVOKE = 0x0080;

/** Allowed clock skew in seconds for RRSIG inception/expiration checks. */
const RRSIG_CLOCK_SKEW_SEC = 300;
const MAX_ZONE_CACHE_ENTRIES = 512;
const MIN_ZONE_CACHE_TTL_SEC = 30;
const MAX_ZONE_CACHE_TTL_SEC = 3600;
const MAX_CHAIN_LABELS = 10;

export interface DnskeyRecord {
  flags: number;
  protocol: number;
  algorithm: number;
  publicKey: Uint8Array;
  keyTag: number;
  rawRdata: Uint8Array;
  ttl: number;
}

export interface DsRecord {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digestHex: string;
  ttl: number;
}

export interface RrsigRecord {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature: Uint8Array;
  rrsigPrefixWithoutSig: Uint8Array;
}

export interface DnssecValidationResult {
  status: DnssecValidationStatus;
  reason?: string;
}

export type DnsWireQueryFn = (queryRaw: Uint8Array) => Promise<Uint8Array>;

interface ZoneTrustCacheEntry {
  status: "SECURE" | "INSECURE" | "BOGUS";
  dnskeys: DnskeyRecord[];
  reason?: string;
  expiresAtMs: number;
}

const zoneTrustCache = new Map<string, ZoneTrustCacheEntry>();
const inFlightZoneLookups = new Map<string, Promise<ZoneTrustCacheEntry>>();

/** Clears cached DNSSEC zone trust chains (primarily for testing). */
export function clearDnssecZoneCache(): void {
  zoneTrustCache.clear();
  inFlightZoneLookups.clear();
}

/**
 * Normalizes a DNS domain name to lowercase without trailing dots (`.` represented as `""`).
 */
function normalizeZoneName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Computes an RFC 4034 Appendix B DNSKEY Key Tag from raw DNSKEY RDATA.
 *
 * @param rdata - Raw DNSKEY RDATA bytes (`flags(2) + protocol(1) + algorithm(1) + publicKey`).
 * @returns 16-bit unsigned key tag.
 */
export function computeDnskeyKeyTag(rdata: Uint8Array): number {
  if (rdata.length < 4) return 0;
  // RFC 4034 Appendix B.1 legacy special case for algorithm 1 (RSA/MD5)
  if (rdata[3] === 1 && rdata.length >= 6) {
    return ((rdata[rdata.length - 3] << 8) | rdata[rdata.length - 2]) & 0xffff;
  }
  let ac = 0;
  for (let i = 0; i < rdata.length; i++) {
    ac += (i & 1) !== 0 ? rdata[i] : rdata[i] << 8;
  }
  ac += (ac >>> 16) & 0xffff;
  return ac & 0xffff;
}

/** Parses a DNSKEY RR into structured fields. */
export function parseDnskeyRdata(rdata: Uint8Array, ttl: number = 0): DnskeyRecord | null {
  if (rdata.length < 5) return null;
  const flags = (rdata[0] << 8) | rdata[1];
  const protocol = rdata[2];
  const algorithm = rdata[3];
  if (protocol !== 3) return null; // RFC 4034 §2.1.2: protocol MUST be 3
  return {
    flags,
    protocol,
    algorithm,
    publicKey: rdata.slice(4),
    keyTag: computeDnskeyKeyTag(rdata),
    rawRdata: rdata,
    ttl,
  };
}

/** Parses a DS RR into structured fields. */
export function parseDsRdata(rdata: Uint8Array, ttl: number = 0): DsRecord | null {
  if (rdata.length < 5) return null;
  const keyTag = (rdata[0] << 8) | rdata[1];
  const algorithm = rdata[2];
  const digestType = rdata[3];
  let digestHex = "";
  for (let i = 4; i < rdata.length; i++) {
    digestHex += rdata[i].toString(16).padStart(2, "0");
  }
  return { keyTag, algorithm, digestType, digestHex, ttl };
}

/** Parses an RRSIG RR into structured fields and canonical signing prefix. */
export function parseRrsigRdata(
  packet: Uint8Array,
  rr: ParsedWireRR
): RrsigRecord | null {
  if (rr.rdata.length < 19) return null;
  const typeCovered = (rr.rdata[0] << 8) | rr.rdata[1];
  const algorithm = rr.rdata[2];
  const labels = rr.rdata[3];
  const originalTtl =
    ((rr.rdata[4] << 24) |
      (rr.rdata[5] << 16) |
      (rr.rdata[6] << 8) |
      rr.rdata[7]) >>>
    0;
  const expiration =
    ((rr.rdata[8] << 24) |
      (rr.rdata[9] << 16) |
      (rr.rdata[10] << 8) |
      rr.rdata[11]) >>>
    0;
  const inception =
    ((rr.rdata[12] << 24) |
      (rr.rdata[13] << 16) |
      (rr.rdata[14] << 8) |
      rr.rdata[15]) >>>
    0;
  const keyTag = (rr.rdata[16] << 8) | rr.rdata[17];

  const signer = decodeName(packet, rr.rdataOffset + 18);
  if (signer.read === 0 || 18 + signer.read > rr.rdata.length) {
    return null;
  }

  const signerLowerWire = encodeWireDomainName(signer.name, true);
  const rrsigPrefixWithoutSig = new Uint8Array(18 + signerLowerWire.length);
  rrsigPrefixWithoutSig.set(rr.rdata.slice(0, 18), 0);
  rrsigPrefixWithoutSig.set(signerLowerWire, 18);

  const signature = rr.rdata.slice(18 + signer.read);
  if (signature.length === 0) return null;

  return {
    typeCovered,
    algorithm,
    labels,
    originalTtl,
    expiration,
    inception,
    keyTag,
    signerName: normalizeZoneName(signer.name),
    signature,
    rrsigPrefixWithoutSig,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

/**
 * Verifies that a DS record cryptographically matches a DNSKEY for `zoneName` (RFC 4034 §5).
 */
export async function verifyDsMatchesDnskey(
  zoneName: string,
  ds: { keyTag: number; algorithm: number; digestType: number; digestHex: string },
  dnskey: DnskeyRecord
): Promise<boolean> {
  if ((dnskey.flags & DNSKEY_FLAG_ZONE_KEY) === 0) return false;
  if ((dnskey.flags & DNSKEY_FLAG_REVOKE) !== 0) return false;
  if (ds.keyTag !== dnskey.keyTag || ds.algorithm !== dnskey.algorithm) return false;

  let hashAlg: "SHA-1" | "SHA-256" | "SHA-384" | null = null;
  if (ds.digestType === 1) hashAlg = "SHA-1";
  else if (ds.digestType === 2) hashAlg = "SHA-256";
  else if (ds.digestType === 4) hashAlg = "SHA-384";
  if (!hashAlg) return false;

  const ownerWire = encodeWireDomainName(zoneName, true);
  const digestInput = new Uint8Array(ownerWire.length + dnskey.rawRdata.length);
  digestInput.set(ownerWire, 0);
  digestInput.set(dnskey.rawRdata, ownerWire.length);

  const hashBuf = await crypto.subtle.digest(hashAlg, digestInput);
  const actualHex = bytesToHex(new Uint8Array(hashBuf));
  return actualHex === ds.digestHex.toLowerCase();
}

/**
 * Returns whether the given DNSSEC signing algorithm is supported by WebCrypto here.
 */
export function isSupportedDnssecAlgorithm(alg: number): boolean {
  return alg === 5 || alg === 7 || alg === 8 || alg === 10 || alg === 13 || alg === 14 || alg === 15;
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
function compareCanonicalRdata(a: Uint8Array, b: Uint8Array): number {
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

/**
 * Verifies a single RRSIG signature cryptographically using WebCrypto (`crypto.subtle`).
 */
export async function verifyRrsigSignature(
  dnskey: DnskeyRecord,
  rrsig: RrsigRecord,
  signedData: Uint8Array,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<"VALID" | "INVALID" | "UNSUPPORTED"> {
  if ((dnskey.flags & DNSKEY_FLAG_ZONE_KEY) === 0 || (dnskey.flags & DNSKEY_FLAG_REVOKE) !== 0) {
    return "INVALID";
  }
  if (dnskey.keyTag !== rrsig.keyTag || dnskey.algorithm !== rrsig.algorithm) {
    return "INVALID";
  }

  // RFC 4034 §3.1.5 timestamp check with clock skew tolerance
  // Note: handles unsigned 32-bit epoch timestamps cleanly
  if (nowSec + RRSIG_CLOCK_SKEW_SEC < rrsig.inception || nowSec - RRSIG_CLOCK_SKEW_SEC > rrsig.expiration) {
    return "INVALID";
  }

  const alg = rrsig.algorithm;
  const pub = dnskey.publicKey;
  const sig = rrsig.signature;

  try {
    // RSA algorithms (5=RSASHA1, 7=RSASHA1-NSEC3-SHA1, 8=RSASHA256, 10=RSASHA512)
    if (alg === 5 || alg === 7 || alg === 8 || alg === 10) {
      if (pub.length < 3) return "INVALID";
      let expLen = pub[0];
      let offset = 1;
      if (expLen === 0) {
        if (pub.length < 4) return "INVALID";
        expLen = (pub[1] << 8) | pub[2];
        offset = 3;
      }
      if (expLen === 0 || offset + expLen >= pub.length) return "INVALID";
      const exponent = pub.slice(offset, offset + expLen);
      const modulus = pub.slice(offset + expLen);

      const hash = alg === 8 ? "SHA-256" : alg === 10 ? "SHA-512" : "SHA-1";
      const key = await crypto.subtle.importKey(
        "jwk",
        {
          kty: "RSA",
          n: toBase64Url(modulus),
          e: toBase64Url(exponent),
        },
        { name: "RSASSA-PKCS1-v1_5", hash },
        false,
        ["verify"]
      );
      const ok = await crypto.subtle.verify(
        { name: "RSASSA-PKCS1-v1_5" },
        key,
        toArrayBuffer(sig),
        toArrayBuffer(signedData)
      );
      return ok ? "VALID" : "INVALID";
    }

    // ECDSA P-256 (13) and P-384 (14) — RFC 6605
    if (alg === 13 || alg === 14) {
      const coordBytes = alg === 13 ? 64 : 96;
      const curve = alg === 13 ? "P-256" : "P-384";
      const hash = alg === 13 ? "SHA-256" : "SHA-384";
      if (pub.length !== coordBytes || sig.length !== coordBytes) return "INVALID";

      const uncompressed = new Uint8Array(1 + coordBytes);
      uncompressed[0] = 0x04;
      uncompressed.set(pub, 1);

      const key = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(uncompressed),
        { name: "ECDSA", namedCurve: curve },
        false,
        ["verify"]
      );
      const ok = await crypto.subtle.verify(
        { name: "ECDSA", hash },
        key,
        toArrayBuffer(sig),
        toArrayBuffer(signedData)
      );
      return ok ? "VALID" : "INVALID";
    }

    // Ed25519 (15) — RFC 8080
    if (alg === 15) {
      if (pub.length !== 32 || sig.length !== 64) return "INVALID";
      let key: CryptoKey;
      try {
        key = await crypto.subtle.importKey(
          "raw",
          toArrayBuffer(pub),
          { name: "Ed25519" },
          false,
          ["verify"]
        );
      } catch {
        // Runtime lacks WebCrypto Ed25519 support -> treat as unsupported per RFC 4035 §5.2
        return "UNSUPPORTED";
      }
      const ok = await crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        toArrayBuffer(sig),
        toArrayBuffer(signedData)
      );
      return ok ? "VALID" : "INVALID";
    }

    return "UNSUPPORTED";
  } catch {
    return "INVALID";
  }
}

/**
 * Verifies an RRset in `packet` against a candidate list of RRSIGs and trusted `dnskeys`.
 */
async function verifyRrsetWithDnskeys(
  packet: Uint8Array,
  rrset: ParsedWireRR[],
  rrsigs: Array<{ rrsig: RrsigRecord }>,
  dnskeys: DnskeyRecord[],
  nowSec: number
): Promise<"VALID" | "INVALID" | "UNSUPPORTED"> {
  let sawUnsupported = false;
  let matchedCandidate = false;

  for (const { rrsig } of rrsigs) {
    if (!isSupportedDnssecAlgorithm(rrsig.algorithm)) {
      sawUnsupported = true;
      continue;
    }

    const signedData = buildRrsigSignedData(packet, rrset, rrsig);
    if (!signedData) continue;

    for (const key of dnskeys) {
      if (key.keyTag !== rrsig.keyTag || key.algorithm !== rrsig.algorithm) continue;
      matchedCandidate = true;
      const verdict = await verifyRrsigSignature(key, rrsig, signedData, nowSec);
      if (verdict === "VALID") return "VALID";
      if (verdict === "UNSUPPORTED") sawUnsupported = true;
    }
  }

  if (sawUnsupported && !matchedCandidate) {
    return "UNSUPPORTED";
  }
  return "INVALID";
}

/**
 * Groups non-OPT, non-RRSIG RRs in a section by `(canonicalOwner, typeCode, rclass)`
 * and pairs each RRset with matching RRSIGs from the same section.
 */
function groupSectionRrsets(
  packet: Uint8Array,
  sectionRrs: ParsedWireRR[]
): Array<{
  owner: string;
  typeCode: number;
  rrs: ParsedWireRR[];
  rrsigs: RrsigRecord[];
}> {
  const sigsByKey = new Map<string, RrsigRecord[]>();
  const groups = new Map<string, { owner: string; typeCode: number; rrs: ParsedWireRR[] }>();

  for (const rr of sectionRrs) {
    if (rr.typeCode === RR_TYPE_OPT) continue;
    const owner = normalizeZoneName(rr.name);
    if (rr.typeCode === RR_TYPE_RRSIG) {
      const sig = parseRrsigRdata(packet, rr);
      if (sig) {
        const key = `${owner}\0${sig.typeCovered}\0${rr.rclass}`;
        const list = sigsByKey.get(key) || [];
        list.push(sig);
        sigsByKey.set(key, list);
      }
      continue;
    }

    const key = `${owner}\0${rr.typeCode}\0${rr.rclass}`;
    const existing = groups.get(key);
    if (existing) {
      existing.rrs.push(rr);
    } else {
      groups.set(key, { owner, typeCode: rr.typeCode, rrs: [rr] });
    }
  }

  return Array.from(groups.entries()).map(([key, val]) => ({
    ...val,
    rrsigs: sigsByKey.get(key) || [],
  }));
}

/**
 * Builds a clean upstream DNSSEC metadata query (DO=1, CD=1, EDNS0=1232).
 */
function buildDnssecLookupQuery(name: string, type: string): Uint8Array {
  const qname = name === "" ? "." : name;
  const base = buildDNSQuery(qname, type);
  return upsertEdns0Opt(base, {
    dnssecOk: true,
    udpPayloadSize: 1232,
    checkingDisabled: true,
  });
}

function setZoneCache(zone: string, entry: ZoneTrustCacheEntry): void {
  if (zoneTrustCache.size >= MAX_ZONE_CACHE_ENTRIES) {
    const oldest = zoneTrustCache.keys().next().value;
    if (oldest !== undefined) zoneTrustCache.delete(oldest);
  }
  zoneTrustCache.set(zone, entry);
}

function computeZoneTtlMs(ttls: number[]): number {
  const minTtl = ttls.length > 0 ? Math.min(...ttls) : 300;
  const bounded = Math.max(MIN_ZONE_CACHE_TTL_SEC, Math.min(MAX_ZONE_CACHE_TTL_SEC, minTtl));
  return bounded * 1000;
}

/**
 * Validates the Root Zone (`.`) DNSKEY RRset against the pinned IANA Root Trust Anchors.
 */
async function resolveRootDnskeys(
  queryFn: DnsWireQueryFn,
  nowSec: number
): Promise<ZoneTrustCacheEntry> {
  const cached = zoneTrustCache.get("");
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached;
  }

  const raw = await queryFn(buildDnssecLookupQuery(".", "DNSKEY"));
  const parsed = parseWirePacket(raw);
  if (!parsed || parsed.rcode !== 0) {
    throw new Error("Root DNSKEY lookup failed");
  }

  const dnskeys: DnskeyRecord[] = [];
  const dnskeyRrs: ParsedWireRR[] = [];
  const rrsigs: RrsigRecord[] = [];

  for (const rr of parsed.answers) {
    if (rr.typeCode === RR_TYPE_DNSKEY) {
      const dk = parseDnskeyRdata(rr.rdata, rr.ttl);
      if (dk) {
        dnskeys.push(dk);
        dnskeyRrs.push(rr);
      }
    } else if (rr.typeCode === RR_TYPE_RRSIG) {
      const sig = parseRrsigRdata(raw, rr);
      if (sig && sig.typeCovered === RR_TYPE_DNSKEY && sig.signerName === "") {
        rrsigs.push(sig);
      }
    }
  }

  if (dnskeys.length === 0 || rrsigs.length === 0) {
    const bogus: ZoneTrustCacheEntry = {
      status: "BOGUS",
      dnskeys: [],
      reason: "Root DNSKEY or RRSIG missing",
      expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
    };
    return bogus;
  }

  // Match at least one DNSKEY against pinned IANA Root Trust Anchors
  const trustedRootKeys: DnskeyRecord[] = [];
  for (const dk of dnskeys) {
    for (const anchor of ROOT_TRUST_ANCHORS) {
      if (await verifyDsMatchesDnskey("", anchor, dk)) {
        trustedRootKeys.push(dk);
        break;
      }
    }
  }

  if (trustedRootKeys.length === 0) {
    const bogus: ZoneTrustCacheEntry = {
      status: "BOGUS",
      dnskeys: [],
      reason: "Root DNSKEY does not match IANA trust anchor",
      expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
    };
    setZoneCache("", bogus);
    return bogus;
  }

  const sigVerdict = await verifyRrsetWithDnskeys(
    raw,
    dnskeyRrs,
    rrsigs.map((rrsig) => ({ rrsig })),
    trustedRootKeys,
    nowSec
  );

  if (sigVerdict !== "VALID") {
    const bogus: ZoneTrustCacheEntry = {
      status: "BOGUS",
      dnskeys: [],
      reason: "Root DNSKEY RRSIG verification failed",
      expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
    };
    setZoneCache("", bogus);
    return bogus;
  }

  const entry: ZoneTrustCacheEntry = {
    status: "SECURE",
    dnskeys,
    expiresAtMs: Date.now() + computeZoneTtlMs(dnskeys.map((k) => k.ttl)),
  };
  setZoneCache("", entry);
  return entry;
}

/**
 * Checks whether an RFC 4034 §4.1.2 / RFC 5155 Type Bit Maps buffer contains `typeCode`.
 */
function typeBitmapHas(bitmapSlice: Uint8Array, typeCode: number): boolean {
  const targetWindow = (typeCode >>> 8) & 0xff;
  const targetLow = typeCode & 0xff;
  const targetByteIdx = targetLow >>> 3;
  const targetBitMask = 0x80 >>> (targetLow & 7);

  let pos = 0;
  while (pos + 2 <= bitmapSlice.length) {
    const windowNum = bitmapSlice[pos];
    const len = bitmapSlice[pos + 1];
    pos += 2;
    if (len === 0 || len > 32 || pos + len > bitmapSlice.length) break;
    if (windowNum === targetWindow && targetByteIdx < len) {
      return (bitmapSlice[pos + targetByteIdx] & targetBitMask) !== 0;
    }
    pos += len;
  }
  return false;
}

/**
 * Inspects verified NSEC / NSEC3 records in Authority to distinguish an unsigned delegation
 * (NSEC/NSEC3 with NS & without DS, or NSEC3 Opt-Out) from an internal non-cut subdomain.
 */
function classifyDenialRecords(
  raw: Uint8Array,
  authorities: ParsedWireRR[],
  childZone: string
): "NO_DS_DELEGATION" | "NOT_A_ZONE_CUT" {
  let hasNsec3OptOut = false;
  let sawChildNsec = false;

  for (const rr of authorities) {
    if (rr.typeCode === RR_TYPE_NSEC && rr.rdata.length >= 3) {
      const nextDom = decodeName(raw, rr.rdataOffset);
      if (nextDom.read > 0 && nextDom.read < rr.rdata.length) {
        const bitmap = rr.rdata.slice(nextDom.read);
        if (normalizeZoneName(rr.name) === childZone) {
          sawChildNsec = true;
          const hasNs = typeBitmapHas(bitmap, 2);
          const hasDs = typeBitmapHas(bitmap, RR_TYPE_DS);
          if (hasNs && !hasDs) return "NO_DS_DELEGATION";
          if (!hasNs) return "NOT_A_ZONE_CUT";
        }
      }
    } else if (rr.typeCode === RR_TYPE_NSEC3 && rr.rdata.length >= 6) {
      const flags = rr.rdata[1];
      if ((flags & 0x01) !== 0) {
        hasNsec3OptOut = true;
      }
      const saltLen = rr.rdata[4];
      const hashLenOffset = 5 + saltLen;
      if (hashLenOffset < rr.rdata.length) {
        const hashLen = rr.rdata[hashLenOffset];
        const bitmapOffset = hashLenOffset + 1 + hashLen;
        if (bitmapOffset < rr.rdata.length) {
          const bitmap = rr.rdata.slice(bitmapOffset);
          const hasNs = typeBitmapHas(bitmap, 2);
          const hasDs = typeBitmapHas(bitmap, RR_TYPE_DS);
          const hasSoa = typeBitmapHas(bitmap, RR_TYPE_SOA);
          if (hasNs && !hasDs && !hasSoa) {
            return "NO_DS_DELEGATION";
          }
        }
      }
    }
  }

  if (hasNsec3OptOut) {
    return "NO_DS_DELEGATION";
  }
  return sawChildNsec ? "NOT_A_ZONE_CUT" : "NO_DS_DELEGATION";
}

/**
 * Checks whether an NSEC/NSEC3 authority proof shows a delegation cut without a DS record
 * vs a non-delegation inside the parent zone.
 *
 * When a parent zone returns `RRSIG`s over `SOA`/`NSEC`/`NSEC3` for a `DS` query, verifying the parent's `RRSIG`s
 * proves that no `DS` exists for `childZone`.
 */
async function verifyParentDenialOfDs(
  dsRaw: Uint8Array,
  dsParsed: ParsedWirePacket,
  parentKeys: DnskeyRecord[],
  parentZone: string,
  childZone: string,
  nowSec: number
): Promise<"NO_DS_DELEGATION" | "NOT_A_ZONE_CUT" | "BOGUS" | "UNSUPPORTED"> {
  const authGroups = groupSectionRrsets(dsRaw, dsParsed.authorities);
  if (authGroups.length === 0) {
    return "BOGUS";
  }

  let verifiedAny = false;
  let sawUnsupported = false;
  const verifiedDenialRrs: ParsedWireRR[] = [];

  for (const grp of authGroups) {
    if (grp.typeCode !== RR_TYPE_SOA && grp.typeCode !== RR_TYPE_NSEC && grp.typeCode !== RR_TYPE_NSEC3) {
      continue;
    }
    if (grp.rrsigs.length === 0) {
      return "BOGUS";
    }
    const matchingSigs = grp.rrsigs.filter((s) => s.signerName === parentZone);
    if (matchingSigs.length === 0) {
      return "BOGUS";
    }
    const verdict = await verifyRrsetWithDnskeys(
      dsRaw,
      grp.rrs,
      matchingSigs.map((rrsig) => ({ rrsig })),
      parentKeys,
      nowSec
    );
    if (verdict === "INVALID") {
      return "BOGUS";
    }
    if (verdict === "UNSUPPORTED") {
      sawUnsupported = true;
    } else {
      verifiedAny = true;
      verifiedDenialRrs.push(...grp.rrs);
    }
  }

  if (sawUnsupported && !verifiedAny) return "UNSUPPORTED";
  if (!verifiedAny) return "BOGUS";
  return classifyDenialRecords(dsRaw, verifiedDenialRrs, childZone);
}

/**
 * Walks the DNSSEC chain of trust from `.` down to `targetSignerZone`, caching each zone state.
 */
export async function resolveValidatedZoneTrust(
  targetZoneRaw: string,
  queryFn: DnsWireQueryFn,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<ZoneTrustCacheEntry> {
  const targetZone = normalizeZoneName(targetZoneRaw);
  const cachedTarget = zoneTrustCache.get(targetZone);
  if (cachedTarget && cachedTarget.expiresAtMs > Date.now()) {
    return cachedTarget;
  }

  const pending = inFlightZoneLookups.get(targetZone);
  if (pending) {
    return pending;
  }

  const task = (async (): Promise<ZoneTrustCacheEntry> => {
    const rootEntry = await resolveRootDnskeys(queryFn, nowSec);
    if (targetZone === "" || rootEntry.status !== "SECURE") {
      return rootEntry;
    }

    const labels = targetZone.split(".");
    if (labels.length > MAX_CHAIN_LABELS) {
      return {
        status: "INSECURE",
        dnskeys: [],
        reason: "Domain depth exceeds DNSSEC chain limit",
        expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
      };
    }

    let currentZone = "";
    let currentKeys = rootEntry.dnskeys;

    // Walk top-down: e.g. "com" -> "example.com" -> "sub.example.com"
    for (let i = labels.length - 1; i >= 0; i--) {
      const childZone = labels.slice(i).join(".");
      const cachedChild = zoneTrustCache.get(childZone);
      if (cachedChild && cachedChild.expiresAtMs > Date.now()) {
        if (cachedChild.status === "INSECURE") {
          return cachedChild;
        }
        if (cachedChild.status === "BOGUS") {
          return cachedChild;
        }
        currentZone = childZone;
        currentKeys = cachedChild.dnskeys;
        continue;
      }

      // 1. Query parent for DS of childZone
      const dsRaw = await queryFn(buildDnssecLookupQuery(childZone, "DS"));
      const dsParsed = parseWirePacket(dsRaw);
      if (!dsParsed) {
        throw new Error(`Malformed DS response for ${childZone}`);
      }

      const dsGroups = groupSectionRrsets(dsRaw, dsParsed.answers).filter(
        (g) => g.owner === childZone && g.typeCode === RR_TYPE_DS
      );

      if (dsGroups.length === 0) {
        // Verify authenticated denial of DS from parent zone (currentZone)
        const denial = await verifyParentDenialOfDs(
          dsRaw,
          dsParsed,
          currentKeys,
          currentZone,
          childZone,
          nowSec
        );
        if (denial === "BOGUS") {
          const bogus: ZoneTrustCacheEntry = {
            status: "BOGUS",
            dnskeys: [],
            reason: `Unauthenticated missing DS for ${childZone}`,
            expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
          };
          setZoneCache(childZone, bogus);
          return bogus;
        }
        if (denial === "UNSUPPORTED" || denial === "NO_DS_DELEGATION") {
          const insecure: ZoneTrustCacheEntry = {
            status: "INSECURE",
            dnskeys: [],
            reason: `No DS record for ${childZone}`,
            expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
          };
          setZoneCache(childZone, insecure);
          return insecure;
        }
        continue;
      }

      // 2. Verify RRSIG(DS) using currentZone's validated DNSKEYs
      const dsGrp = dsGroups[0];
      const dsRrsigs = dsGrp.rrsigs.filter((s) => s.signerName === currentZone);
      if (dsRrsigs.length === 0) {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `Missing RRSIG for ${childZone} DS`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const dsSigVerdict = await verifyRrsetWithDnskeys(
        dsRaw,
        dsGrp.rrs,
        dsRrsigs.map((rrsig) => ({ rrsig })),
        currentKeys,
        nowSec
      );
      if (dsSigVerdict === "UNSUPPORTED") {
        const insecure: ZoneTrustCacheEntry = {
          status: "INSECURE",
          dnskeys: [],
          reason: `Unsupported DS signature algorithm at ${currentZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, insecure);
        return insecure;
      }
      if (dsSigVerdict !== "VALID") {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `Invalid RRSIG for ${childZone} DS`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const dsRecords: DsRecord[] = dsGrp.rrs
        .map((rr) => parseDsRdata(rr.rdata, rr.ttl))
        .filter((d): d is DsRecord => d !== null);

      // Check if all DS records use unknown digest/signing algorithms -> RFC 6840 §5.2 INSECURE
      const hasSupportedDs = dsRecords.some(
        (d) =>
          (d.digestType === 1 || d.digestType === 2 || d.digestType === 4) &&
          isSupportedDnssecAlgorithm(d.algorithm)
      );
      if (!hasSupportedDs) {
        const insecure: ZoneTrustCacheEntry = {
          status: "INSECURE",
          dnskeys: [],
          reason: `Unsupported DS algorithm/digest for ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, insecure);
        return insecure;
      }

      // 3. Query childZone DNSKEY and verify against validated DS
      const dkRaw = await queryFn(buildDnssecLookupQuery(childZone, "DNSKEY"));
      const dkParsed = parseWirePacket(dkRaw);
      if (!dkParsed || dkParsed.rcode !== 0) {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `Missing DNSKEY for DS-signed zone ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const childDnskeys: DnskeyRecord[] = [];
      const childDnskeyRrs: ParsedWireRR[] = [];
      const childDnskeySigs: RrsigRecord[] = [];
      for (const rr of dkParsed.answers) {
        if (rr.typeCode === RR_TYPE_DNSKEY && normalizeZoneName(rr.name) === childZone) {
          const dk = parseDnskeyRdata(rr.rdata, rr.ttl);
          if (dk) {
            childDnskeys.push(dk);
            childDnskeyRrs.push(rr);
          }
        } else if (rr.typeCode === RR_TYPE_RRSIG) {
          const sig = parseRrsigRdata(dkRaw, rr);
          if (sig && sig.typeCovered === RR_TYPE_DNSKEY && sig.signerName === childZone) {
            childDnskeySigs.push(sig);
          }
        }
      }

      if (childDnskeys.length === 0 || childDnskeySigs.length === 0) {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `DNSKEY or RRSIG(DNSKEY) missing for ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const dsMatchedKeys: DnskeyRecord[] = [];
      for (const dk of childDnskeys) {
        for (const ds of dsRecords) {
          if (await verifyDsMatchesDnskey(childZone, ds, dk)) {
            dsMatchedKeys.push(dk);
            break;
          }
        }
      }

      if (dsMatchedKeys.length === 0) {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `No DNSKEY matches DS for ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const dkSigVerdict = await verifyRrsetWithDnskeys(
        dkRaw,
        childDnskeyRrs,
        childDnskeySigs.map((rrsig) => ({ rrsig })),
        dsMatchedKeys,
        nowSec
      );
      if (dkSigVerdict !== "VALID") {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `Invalid RRSIG(DNSKEY) for ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(childZone, bogus);
        return bogus;
      }

      const validEntry: ZoneTrustCacheEntry = {
        status: "SECURE",
        dnskeys: childDnskeys,
        expiresAtMs: Date.now() + computeZoneTtlMs(childDnskeys.map((k) => k.ttl)),
      };
      setZoneCache(childZone, validEntry);
      currentZone = childZone;
      currentKeys = childDnskeys;
    }

    return {
      status: "SECURE",
      dnskeys: currentKeys,
      expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
    };
  })();

  inFlightZoneLookups.set(targetZone, task);
  try {
    return await task;
  } finally {
    inFlightZoneLookups.delete(targetZone);
  }
}

/**
 * Checks whether an unsigned domain actually sits inside a signed zone (downgrade/strip attack)
 * or is genuinely unsigned (`INSECURE`) by checking its nearest zone cut.
 */
async function detectUnsignedZoneStatus(
  qname: string,
  queryFn: DnsWireQueryFn,
  nowSec: number
): Promise<DnssecValidationResult> {
  const clean = normalizeZoneName(qname);
  if (!clean) {
    // Root query without signatures -> BOGUS
    return { status: "BOGUS", reason: "Missing RRSIG on root zone response" };
  }

  const labels = clean.split(".");
  // Walk from TLD down toward qname; if a parent is SECURE and child has DS -> zone IS signed!
  const rootEntry = await resolveRootDnskeys(queryFn, nowSec);
  if (rootEntry.status !== "SECURE") {
    return { status: rootEntry.status, reason: rootEntry.reason };
  }

  let currentZone = "";
  let currentKeys = rootEntry.dnskeys;

  for (let i = labels.length - 1; i >= 0; i--) {
    const childZone = labels.slice(i).join(".");
    const cachedChild = zoneTrustCache.get(childZone);
    if (cachedChild && cachedChild.expiresAtMs > Date.now()) {
      if (cachedChild.status === "INSECURE") {
        return { status: "INSECURE", reason: cachedChild.reason };
      }
      if (cachedChild.status === "BOGUS") {
        return { status: "BOGUS", reason: cachedChild.reason };
      }
      currentZone = childZone;
      currentKeys = cachedChild.dnskeys;
      continue;
    }

    const dsRaw = await queryFn(buildDnssecLookupQuery(childZone, "DS"));
    const dsParsed = parseWirePacket(dsRaw);
    if (!dsParsed) {
      return { status: "INDETERMINATE", reason: "DS probe returned malformed packet" };
    }

    const dsGroups = groupSectionRrsets(dsRaw, dsParsed.answers).filter(
      (g) => g.owner === childZone && g.typeCode === RR_TYPE_DS
    );

    if (dsGroups.length === 0) {
      const denial = await verifyParentDenialOfDs(
        dsRaw,
        dsParsed,
        currentKeys,
        currentZone,
        childZone,
        nowSec
      );
      if (denial === "NO_DS_DELEGATION" || denial === "UNSUPPORTED") {
        setZoneCache(childZone, {
          status: "INSECURE",
          dnskeys: [],
          reason: `Unsigned delegation at ${childZone}`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        });
        return { status: "INSECURE", reason: `Unsigned delegation at ${childZone}` };
      }
      if (denial === "BOGUS") {
        return { status: "BOGUS", reason: `Unauthenticated missing DS for ${childZone}` };
      }
      // NOT_A_ZONE_CUT -> child is inside signed `currentZone`!
      return {
        status: "BOGUS",
        reason: `Missing RRSIG for record inside DNSSEC-signed zone ${currentZone}`,
      };
    }

    // childZone HAS a DS record! If this is the deepest cut or target zone, missing RRSIG is a strip attack!
    const trust = await resolveValidatedZoneTrust(childZone, queryFn, nowSec);
    if (trust.status === "INSECURE") {
      return { status: "INSECURE", reason: trust.reason };
    }
    if (trust.status === "BOGUS") {
      return { status: "BOGUS", reason: trust.reason };
    }
    currentZone = childZone;
    currentKeys = trust.dnskeys;
  }

  return {
    status: "BOGUS",
    reason: `Missing RRSIG for DNSSEC-signed zone ${currentZone}`,
  };
}

/**
 * Cryptographically validates a DNS wire response packet against the DNSSEC chain of trust
 * anchored at IANA Root Trust Anchors (RFC 4033 / 4034 / 4035 / 6840).
 *
 * @param qname - Queried domain name.
 * @param responseRaw - Wire-format DNS response (fetched with `DO=1`).
 * @param queryFn - Upstream wire query callback used for cached `DS` / `DNSKEY` lookups.
 * @param nowSec - Current Unix timestamp in seconds (overridable for deterministic tests).
 * @returns Validation status (`SECURE`, `INSECURE`, `BOGUS`, or `INDETERMINATE`).
 */
export async function validateDnsResponseDnssec(
  qname: string,
  responseRaw: Uint8Array,
  queryFn: DnsWireQueryFn,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<DnssecValidationResult> {
  const parsed = parseWirePacket(responseRaw);
  if (!parsed) {
    return { status: "INDETERMINATE", reason: "Malformed response packet" };
  }

  // Pass upstream error responses (SERVFAIL=2, FORMERR=1, REFUSED=5, NOTIMP=4) without extra chain queries
  if (parsed.rcode !== 0 && parsed.rcode !== 3) {
    return { status: "INDETERMINATE", reason: `Upstream RCODE ${parsed.rcode}` };
  }

  // Skip public DNSSEC chain checks for local/private single-label or .local/.lan names
  const cleanName = normalizeZoneName(qname);
  if (
    cleanName &&
    (cleanName.endsWith(".local") ||
      cleanName.endsWith(".lan") ||
      cleanName.endsWith(".home.arpa") ||
      !cleanName.includes("."))
  ) {
    return { status: "INSECURE", reason: "Local or private namespace" };
  }

  try {
    const answerGroups = groupSectionRrsets(responseRaw, parsed.answers);
    const authGroups = groupSectionRrsets(responseRaw, parsed.authorities);

    const groupsToVerify =
      answerGroups.length > 0
        ? answerGroups
        : authGroups.filter(
            (g) =>
              g.typeCode === RR_TYPE_SOA ||
              g.typeCode === RR_TYPE_NSEC ||
              g.typeCode === RR_TYPE_NSEC3
          );

    if (groupsToVerify.length === 0) {
      return await detectUnsignedZoneStatus(cleanName, queryFn, nowSec);
    }

    // Check if any RRset has RRSIGs
    const hasAnyRrsig = groupsToVerify.some((g) => g.rrsigs.length > 0);
    if (!hasAnyRrsig) {
      return await detectUnsignedZoneStatus(cleanName, queryFn, nowSec);
    }

    let sawUnsupported = false;

    for (const grp of groupsToVerify) {
      if (grp.rrsigs.length === 0) {
        return {
          status: "BOGUS",
          reason: `Missing RRSIG for ${grp.owner} (${grp.typeCode}) in signed response`,
        };
      }

      // Every RRSIG in the group claims a signerName; pick first verifiable signer zone
      let groupStatus: "VALID" | "INVALID" | "UNSUPPORTED" = "INVALID";
      let lastReason = "RRSIG verification failed";

      const uniqueSigners = Array.from(new Set(grp.rrsigs.map((s) => s.signerName)));
      for (const signerZone of uniqueSigners) {
        const zoneTrust = await resolveValidatedZoneTrust(signerZone, queryFn, nowSec);
        if (zoneTrust.status === "BOGUS") {
          lastReason = zoneTrust.reason || `Untrusted zone ${signerZone}`;
          continue;
        }
        if (zoneTrust.status === "INSECURE") {
          return { status: "INSECURE", reason: zoneTrust.reason };
        }

        const sigsForSigner = grp.rrsigs.filter((s) => s.signerName === signerZone);
        const verdict = await verifyRrsetWithDnskeys(
          responseRaw,
          grp.rrs,
          sigsForSigner.map((rrsig) => ({ rrsig })),
          zoneTrust.dnskeys,
          nowSec
        );
        if (verdict === "VALID") {
          groupStatus = "VALID";
          break;
        }
        if (verdict === "UNSUPPORTED") {
          groupStatus = "UNSUPPORTED";
        }
      }

      if (groupStatus === "INVALID") {
        return { status: "BOGUS", reason: lastReason };
      }
      if (groupStatus === "UNSUPPORTED") {
        sawUnsupported = true;
      }
    }

    if (sawUnsupported) {
      return { status: "INSECURE", reason: "Unsupported DNSSEC algorithm" };
    }

    return { status: "SECURE" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "INDETERMINATE", reason: `DNSSEC validation error: ${msg}` };
  }
}
