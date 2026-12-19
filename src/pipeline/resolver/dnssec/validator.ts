import {
  decodeName,
  parseWirePacket,
  type ParsedWireRR,
} from "../../../utils/dns";
import { isDomainWithinZone, normalizeZoneName } from "./canonical";
import { detectUnsignedZoneStatus, resolveValidatedZoneTrust } from "./chain";
import { parseRrsigRdata, verifyRrsetWithDnskeys } from "./crypto";
import {
  RR_TYPE_NSEC,
  RR_TYPE_NSEC3,
  RR_TYPE_OPT,
  RR_TYPE_RRSIG,
  RR_TYPE_SOA,
  type DnssecValidationResult,
  type DnsWireQueryFn,
  type RrsigRecord,
} from "./types";

/**
 * Groups non-OPT, non-RRSIG RRs in a section by `(canonicalOwner, typeCode, rclass)`
 * and pairs each RRset with matching RRSIGs from the same section.
 */
export function groupSectionRrsets(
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
 * Computes the set of answer owners legitimately reachable from `qname` via CNAME/DNAME records.
 */
function buildAllowedAnswerOwners(
  raw: Uint8Array,
  qname: string,
  answers: ParsedWireRR[]
): Set<string> {
  const allowed = new Set<string>([qname]);
  let changed = true;
  let iterations = 0;
  while (changed && iterations < 16) {
    changed = false;
    iterations++;
    for (const rr of answers) {
      const owner = normalizeZoneName(rr.name);
      if (rr.typeCode === 5 /* CNAME */ && allowed.has(owner)) {
        const target = decodeName(raw, rr.rdataOffset);
        if (target.read > 0) {
          const cleanTarget = normalizeZoneName(target.name);
          if (cleanTarget && !allowed.has(cleanTarget)) {
            allowed.add(cleanTarget);
            changed = true;
          }
        }
      } else if (rr.typeCode === 39 /* DNAME */) {
        for (const a of Array.from(allowed)) {
          if (a.endsWith(`.${owner}`) && a !== owner) {
            const target = decodeName(raw, rr.rdataOffset);
            if (target.read > 0) {
              const prefix = a.slice(0, -(owner.length + 1));
              const mapped = `${prefix}.${normalizeZoneName(target.name)}`;
              if (!allowed.has(mapped)) {
                allowed.add(mapped);
                changed = true;
              }
            }
          }
        }
      }
    }
  }
  return allowed;
}

/**
 * Cryptographically validates a DNS wire response packet against the DNSSEC chain of trust
 * anchored at IANA Root Trust Anchors (RFC 4033 / 4034 / 4035 / 6840).
 *
 * @param qname - Queried domain name.
 * @param responseRaw - Wire-format DNS response (fetched with `DO=1`).
 * @param queryFn - Upstream wire query callback used for cached `DS` / `DNSKEY` lookups.
 * @param nowSec - Current Unix timestamp in seconds (overridable for deterministic tests).
 * @param cacheScope - Cache isolation key (typically upstream origin/target) to prevent cross-tenant poisoning.
 * @returns Validation status (`SECURE`, `INSECURE`, `BOGUS`, or `INDETERMINATE`).
 */
export async function validateDnsResponseDnssec(
  qname: string,
  responseRaw: Uint8Array,
  queryFn: DnsWireQueryFn,
  nowSec: number = Math.floor(Date.now() / 1000),
  cacheScope: string = "default"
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

  // Bind response Question section to queried name
  if (
    parsed.questions.length === 0 ||
    normalizeZoneName(parsed.questions[0].name) !== cleanName
  ) {
    return { status: "BOGUS", reason: "Response question name does not match query" };
  }

  let sawRrsig = false;
  try {
    const answerGroups = groupSectionRrsets(responseRaw, parsed.answers);
    const authGroups = groupSectionRrsets(responseRaw, parsed.authorities);

    // Ensure every Answer RRset owner belongs to qname or a validated CNAME/DNAME chain
    if (answerGroups.length > 0) {
      const allowedOwners = buildAllowedAnswerOwners(responseRaw, cleanName, parsed.answers);
      for (const grp of answerGroups) {
        if (!allowedOwners.has(grp.owner)) {
          return {
            status: "BOGUS",
            reason: `Answer owner ${grp.owner} does not match queried domain ${cleanName}`,
          };
        }
      }
    }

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
      return await detectUnsignedZoneStatus(cleanName, queryFn, nowSec, cacheScope);
    }

    // Check if any RRset has RRSIGs
    sawRrsig = groupsToVerify.some((g) => g.rrsigs.length > 0);
    if (!sawRrsig) {
      return await detectUnsignedZoneStatus(cleanName, queryFn, nowSec, cacheScope);
    }

    let sawUnsupported = false;

    for (const grp of groupsToVerify) {
      if (grp.rrsigs.length === 0) {
        return {
          status: "BOGUS",
          reason: `Missing RRSIG for ${grp.owner} (${grp.typeCode}) in signed response`,
        };
      }

      // Bind candidate signerName strictly to equal or ancestor of grp.owner
      const ownerLabels = grp.owner ? grp.owner.split(".") : [];
      const candidateSigners = Array.from(new Set(grp.rrsigs.map((s) => s.signerName))).filter(
        (signerZone) => isDomainWithinZone(grp.owner, signerZone)
      );
      if (candidateSigners.length === 0) {
        return {
          status: "BOGUS",
          reason: `RRSIG signerName is not an ancestor of ${grp.owner}`,
        };
      }

      let groupStatus: "VALID" | "INVALID" | "UNSUPPORTED" = "INVALID";
      let lastReason = "RRSIG verification failed";
      let sawInsecureSigner = false;

      for (const signerZone of candidateSigners) {
        const zoneTrust = await resolveValidatedZoneTrust(
          signerZone,
          queryFn,
          nowSec,
          cacheScope
        );
        if (zoneTrust.status === "BOGUS") {
          lastReason = zoneTrust.reason || `Untrusted zone ${signerZone}`;
          continue;
        }
        if (zoneTrust.status === "INSECURE") {
          sawInsecureSigner = true;
          lastReason = zoneTrust.reason || `Insecure zone ${signerZone}`;
          continue;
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
          // RFC 4035 §5.3.4: wildcard expansion requires verified NSEC/NSEC3 proof in Authority
          const usedWildcard = sigsForSigner.some((s) => s.labels < ownerLabels.length);
          if (usedWildcard) {
            const hasDenialProof = authGroups.some(
              (a) =>
                (a.typeCode === RR_TYPE_NSEC || a.typeCode === RR_TYPE_NSEC3) &&
                a.rrsigs.some((s) => s.signerName === signerZone)
            );
            if (!hasDenialProof) {
              lastReason = `Missing NSEC/NSEC3 non-existence proof for wildcard RRSIG on ${grp.owner}`;
              continue;
            }
          }
          groupStatus = "VALID";
          break;
        }
        if (verdict === "UNSUPPORTED") {
          groupStatus = "UNSUPPORTED";
        }
      }

      if (groupStatus === "INVALID") {
        // Only treat as INSECURE if the owner's own delegation chain is actually proven unsigned
        if (sawInsecureSigner) {
          const ownerStatus = await detectUnsignedZoneStatus(grp.owner, queryFn, nowSec, cacheScope);
          if (ownerStatus.status === "INSECURE") {
            return ownerStatus;
          }
        }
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
    if (sawRrsig) {
      return { status: "BOGUS", reason: `Malformed signed DNSSEC response: ${msg}` };
    }
    return { status: "INDETERMINATE", reason: `DNSSEC validation error: ${msg}` };
  }
}
