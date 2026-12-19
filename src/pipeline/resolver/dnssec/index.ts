export {
  ROOT_TRUST_ANCHORS,
  type DnskeyRecord,
  type DsRecord,
  type RrsigRecord,
  type DnssecValidationResult,
  type DnsWireQueryFn,
} from "./types";

export { buildRrsigSignedData } from "./canonical";

export {
  computeDnskeyKeyTag,
  parseDnskeyRdata,
  parseDsRdata,
  parseRrsigRdata,
  verifyDsMatchesDnskey,
  isSupportedDnssecAlgorithm,
  verifyRrsigSignature,
} from "./crypto";

export {
  clearDnssecZoneCache,
  resolveValidatedZoneTrust,
} from "./chain";

export { validateDnsResponseDnssec } from "./validator";
