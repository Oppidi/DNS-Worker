import {
  decodeName,
  encodeWireDomainName,
  type ParsedWireRR,
} from "../../../utils/dns";
import { buildRrsigSignedData, normalizeZoneName } from "./canonical";
import {
  DNSKEY_FLAG_REVOKE,
  DNSKEY_FLAG_ZONE_KEY,
  RRSIG_CLOCK_SKEW_SEC,
  type DnskeyRecord,
  type DsRecord,
  type RrsigRecord,
} from "./types";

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
export async function verifyRrsetWithDnskeys(
  packet: Uint8Array,
  rrset: ParsedWireRR[],
  rrsigs: Array<{ rrsig: RrsigRecord }>,
  dnskeys: DnskeyRecord[],
  nowSec: number
): Promise<"VALID" | "INVALID" | "UNSUPPORTED"> {
  const zoneHasSupportedAlg = dnskeys.some(
    (k) =>
      (k.flags & DNSKEY_FLAG_ZONE_KEY) !== 0 &&
      (k.flags & DNSKEY_FLAG_REVOKE) === 0 &&
      isSupportedDnssecAlgorithm(k.algorithm)
  );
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

  // RFC 6840 §5.2: only treat as UNSUPPORTED when the validated zone DNSKEY set has no supported algorithm.
  if (sawUnsupported && !matchedCandidate && !zoneHasSupportedAlg) {
    return "UNSUPPORTED";
  }
  return "INVALID";
}
