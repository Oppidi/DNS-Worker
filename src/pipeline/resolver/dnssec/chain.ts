import {
  buildDNSQuery,
  parseWirePacket,
  upsertEdns0Opt,
  type ParsedWireRR,
} from "../../../utils/dns";
import { normalizeZoneName } from "./canonical";
import {
  isSupportedDnssecAlgorithm,
  parseDnskeyRdata,
  parseDsRdata,
  parseRrsigRdata,
  verifyDsMatchesDnskey,
  verifyRrsetWithDnskeys,
} from "./crypto";
import { verifyParentDenialOfDs } from "./denial";
import {
  MAX_CHAIN_LABELS,
  MAX_ZONE_CACHE_ENTRIES,
  MAX_ZONE_CACHE_TTL_SEC,
  MIN_ZONE_CACHE_TTL_SEC,
  ROOT_TRUST_ANCHORS,
  RR_TYPE_DNSKEY,
  RR_TYPE_DS,
  RR_TYPE_RRSIG,
  type DnskeyRecord,
  type DnssecValidationResult,
  type DnsWireQueryFn,
  type DsRecord,
  type RrsigRecord,
  type ZoneTrustCacheEntry,
} from "./types";
import { groupSectionRrsets } from "./validator";

const zoneTrustCache = new Map<string, ZoneTrustCacheEntry>();
const inFlightZoneLookups = new Map<string, Promise<ZoneTrustCacheEntry>>();

function zoneCacheKey(cacheScope: string, zone: string): string {
  return `${cacheScope}\0${zone}`;
}

/** Clears cached DNSSEC zone trust chains (primarily for testing). */
export function clearDnssecZoneCache(): void {
  zoneTrustCache.clear();
  inFlightZoneLookups.clear();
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

function setZoneCache(cacheScope: string, zone: string, entry: ZoneTrustCacheEntry): void {
  const key = zoneCacheKey(cacheScope, zone);
  if (zoneTrustCache.size >= MAX_ZONE_CACHE_ENTRIES) {
    const oldest = zoneTrustCache.keys().next().value;
    if (oldest !== undefined) zoneTrustCache.delete(oldest);
  }
  zoneTrustCache.set(key, entry);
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
  nowSec: number,
  cacheScope: string = "default"
): Promise<ZoneTrustCacheEntry> {
  const cached = zoneTrustCache.get(zoneCacheKey(cacheScope, ""));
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
    setZoneCache(cacheScope, "", bogus);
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
    setZoneCache(cacheScope, "", bogus);
    return bogus;
  }

  const entry: ZoneTrustCacheEntry = {
    status: "SECURE",
    dnskeys,
    expiresAtMs: Date.now() + computeZoneTtlMs(dnskeys.map((k) => k.ttl)),
  };
  setZoneCache(cacheScope, "", entry);
  return entry;
}

/**
 * Walks the DNSSEC chain of trust from `.` down to `targetSignerZone`, caching each zone state.
 */
export async function resolveValidatedZoneTrust(
  targetZoneRaw: string,
  queryFn: DnsWireQueryFn,
  nowSec: number = Math.floor(Date.now() / 1000),
  cacheScope: string = "default"
): Promise<ZoneTrustCacheEntry> {
  const targetZone = normalizeZoneName(targetZoneRaw);
  const targetKey = zoneCacheKey(cacheScope, targetZone);
  const cachedTarget = zoneTrustCache.get(targetKey);
  if (cachedTarget && cachedTarget.expiresAtMs > Date.now()) {
    return cachedTarget;
  }

  const pending = inFlightZoneLookups.get(targetKey);
  if (pending) {
    return pending;
  }

  const task = (async (): Promise<ZoneTrustCacheEntry> => {
    const rootEntry = await resolveRootDnskeys(queryFn, nowSec, cacheScope);
    if (targetZone === "" || rootEntry.status !== "SECURE") {
      return rootEntry;
    }

    const labels = targetZone.split(".");
    if (labels.length > MAX_CHAIN_LABELS) {
      return {
        status: "BOGUS",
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
      const cachedChild = zoneTrustCache.get(zoneCacheKey(cacheScope, childZone));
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
          setZoneCache(cacheScope, childZone, bogus);
          return bogus;
        }
        if (denial === "UNSUPPORTED" || denial === "NO_DS_DELEGATION") {
          const insecure: ZoneTrustCacheEntry = {
            status: "INSECURE",
            dnskeys: [],
            reason: `No DS record for ${childZone}`,
            expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
          };
          setZoneCache(cacheScope, childZone, insecure);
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
        setZoneCache(cacheScope, childZone, bogus);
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
        setZoneCache(cacheScope, childZone, insecure);
        return insecure;
      }
      if (dsSigVerdict !== "VALID") {
        const bogus: ZoneTrustCacheEntry = {
          status: "BOGUS",
          dnskeys: [],
          reason: `Invalid RRSIG for ${childZone} DS`,
          expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
        };
        setZoneCache(cacheScope, childZone, bogus);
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
        setZoneCache(cacheScope, childZone, insecure);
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
        setZoneCache(cacheScope, childZone, bogus);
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
        setZoneCache(cacheScope, childZone, bogus);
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
        setZoneCache(cacheScope, childZone, bogus);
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
        setZoneCache(cacheScope, childZone, bogus);
        return bogus;
      }

      const validEntry: ZoneTrustCacheEntry = {
        status: "SECURE",
        dnskeys: childDnskeys,
        expiresAtMs: Date.now() + computeZoneTtlMs(childDnskeys.map((k) => k.ttl)),
      };
      setZoneCache(cacheScope, childZone, validEntry);
      currentZone = childZone;
      currentKeys = childDnskeys;
    }

    return {
      status: "SECURE",
      dnskeys: currentKeys,
      expiresAtMs: Date.now() + MIN_ZONE_CACHE_TTL_SEC * 1000,
    };
  })();

  inFlightZoneLookups.set(targetKey, task);
  try {
    return await task;
  } finally {
    inFlightZoneLookups.delete(targetKey);
  }
}

/**
 * Checks whether an unsigned domain actually sits inside a signed zone (downgrade/strip attack)
 * or is genuinely unsigned (`INSECURE`) by checking its nearest zone cut.
 */
export async function detectUnsignedZoneStatus(
  qname: string,
  queryFn: DnsWireQueryFn,
  nowSec: number,
  cacheScope: string = "default"
): Promise<DnssecValidationResult> {
  const clean = normalizeZoneName(qname);
  if (!clean) {
    // Root query without signatures -> BOGUS
    return { status: "BOGUS", reason: "Missing RRSIG on root zone response" };
  }

  const labels = clean.split(".");
  // Walk from TLD down toward qname; if a parent is SECURE and child has DS -> zone IS signed!
  const rootEntry = await resolveRootDnskeys(queryFn, nowSec, cacheScope);
  if (rootEntry.status !== "SECURE") {
    return { status: rootEntry.status, reason: rootEntry.reason };
  }

  let currentZone = "";
  let currentKeys = rootEntry.dnskeys;

  for (let i = labels.length - 1; i >= 0; i--) {
    const childZone = labels.slice(i).join(".");
    const cachedChild = zoneTrustCache.get(zoneCacheKey(cacheScope, childZone));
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
        setZoneCache(cacheScope, childZone, {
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
    const trust = await resolveValidatedZoneTrust(childZone, queryFn, nowSec, cacheScope);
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
