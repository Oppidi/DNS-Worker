import {
  decodeName,
  type ParsedWirePacket,
  type ParsedWireRR,
} from "../../../utils/dns";
import {
  compareCanonicalRdata,
  computeNsec3Hash,
  decodeBase32Hex,
  isDomainWithinZone,
  normalizeZoneName,
  nsecCoversName,
} from "./canonical";
import { verifyRrsetWithDnskeys } from "./crypto";
import {
  RR_TYPE_DS,
  RR_TYPE_NSEC,
  RR_TYPE_NSEC3,
  RR_TYPE_SOA,
  type DnskeyRecord,
} from "./types";
import { groupSectionRrsets } from "./validator";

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
 * Inspects verified NSEC / NSEC3 records in Authority to prove an unsigned delegation
 * (exact NSEC/NSEC3 with NS & without DS, covering NSEC, or covering NSEC3 Opt-Out)
 * vs an internal non-cut subdomain vs unverified/bogus denial.
 * Standalone SOA records are never accepted as proof of DS non-existence.
 */
async function classifyDenialRecords(
  raw: Uint8Array,
  authorities: ParsedWireRR[],
  parentZone: string,
  childZone: string
): Promise<"NO_DS_DELEGATION" | "NOT_A_ZONE_CUT" | "BOGUS"> {
  let sawChildNsec = false;

  for (const rr of authorities) {
    if (rr.typeCode === RR_TYPE_NSEC && rr.rdata.length >= 3) {
      const rrOwner = normalizeZoneName(rr.name);
      if (!isDomainWithinZone(rrOwner, parentZone)) continue;
      const nextDom = decodeName(raw, rr.rdataOffset);
      if (nextDom.read > 0 && nextDom.read < rr.rdata.length) {
        const nextName = normalizeZoneName(nextDom.name);
        const bitmap = rr.rdata.slice(nextDom.read);
        if (rrOwner === childZone) {
          sawChildNsec = true;
          const hasNs = typeBitmapHas(bitmap, 2);
          const hasDs = typeBitmapHas(bitmap, RR_TYPE_DS);
          if (hasNs && !hasDs) return "NO_DS_DELEGATION";
          if (!hasNs) return "NOT_A_ZONE_CUT";
          return "BOGUS";
        }
        if (nsecCoversName(rrOwner, nextName, childZone)) {
          return "NO_DS_DELEGATION";
        }
      }
    } else if (rr.typeCode === RR_TYPE_NSEC3 && rr.rdata.length >= 6) {
      const rrOwner = normalizeZoneName(rr.name);
      if (!isDomainWithinZone(rrOwner, parentZone)) continue;
      const ownerLabels = rrOwner.split(".");
      const ownerHash = decodeBase32Hex(ownerLabels[0]);
      if (!ownerHash) continue;

      const hashAlg = rr.rdata[0];
      const flags = rr.rdata[1];
      const iterations = (rr.rdata[2] << 8) | rr.rdata[3];
      const saltLen = rr.rdata[4];
      const saltStart = 5;
      const hashLenOffset = saltStart + saltLen;
      if (hashLenOffset >= rr.rdata.length) continue;
      const salt = rr.rdata.slice(saltStart, hashLenOffset);
      const nextHashLen = rr.rdata[hashLenOffset];
      const nextHashStart = hashLenOffset + 1;
      const bitmapOffset = nextHashStart + nextHashLen;
      if (bitmapOffset > rr.rdata.length || nextHashLen !== ownerHash.length) continue;
      const nextHash = rr.rdata.slice(nextHashStart, bitmapOffset);
      const bitmap = rr.rdata.slice(bitmapOffset);

      const childHash = await computeNsec3Hash(childZone, hashAlg, salt, iterations);
      if (!childHash || childHash.length !== ownerHash.length) continue;

      if (compareCanonicalRdata(ownerHash, childHash) === 0) {
        const hasNs = typeBitmapHas(bitmap, 2);
        const hasDs = typeBitmapHas(bitmap, RR_TYPE_DS);
        const hasSoa = typeBitmapHas(bitmap, RR_TYPE_SOA);
        if (hasNs && !hasDs && !hasSoa) {
          return "NO_DS_DELEGATION";
        }
        if (!hasNs) {
          return "NOT_A_ZONE_CUT";
        }
        return "BOGUS";
      }

      // RFC 5155 §8.6: covering NSEC3 with Opt-Out flag (0x01) proves insecure delegation
      if ((flags & 0x01) !== 0) {
        const cmpOwnerNext = compareCanonicalRdata(ownerHash, nextHash);
        const cmpOwnerChild = compareCanonicalRdata(ownerHash, childHash);
        const cmpChildNext = compareCanonicalRdata(childHash, nextHash);
        const covers =
          cmpOwnerNext < 0
            ? cmpOwnerChild < 0 && cmpChildNext < 0
            : cmpOwnerChild < 0 || cmpChildNext < 0;
        if (covers) {
          return "NO_DS_DELEGATION";
        }
      }
    }
  }

  return sawChildNsec ? "NOT_A_ZONE_CUT" : "BOGUS";
}

/**
 * Checks whether an NSEC/NSEC3 authority proof shows a delegation cut without a DS record
 * vs a non-delegation inside the parent zone.
 */
export async function verifyParentDenialOfDs(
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

  let sawUnsupported = false;
  const verifiedDenialRrs: ParsedWireRR[] = [];

  for (const grp of authGroups) {
    if (grp.typeCode !== RR_TYPE_NSEC && grp.typeCode !== RR_TYPE_NSEC3) {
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
      verifiedDenialRrs.push(...grp.rrs);
    }
  }

  if (verifiedDenialRrs.length === 0) {
    return sawUnsupported ? "UNSUPPORTED" : "BOGUS";
  }
  return classifyDenialRecords(dsRaw, verifiedDenialRrs, parentZone, childZone);
}
