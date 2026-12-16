export { DNS_TYPES, DNS_TYPE_TO_CODE } from "./constants";
export {
  decodeName,
  getQTypeName,
  parseDNSQuery,
  parseDNSQueryFromRaw,
  parseDNSAnswer
} from "./decoder";
export {
  buildDNSQuery,
  buildResponse,
  buildResponseMulti,
  createServFail,
  rewriteDNSPacketTTL
} from "./encoder";
export {
  DEFAULT_EDNS_UDP_PAYLOAD,
  EDNS_OPT_TYPE,
  DNSSEC_RR_TYPES,
  DNS_FLAG_TC,
  DNS_FLAG_AD,
  DNS_FLAG_CD,
  EDNS_DO_BIT,
  encodeWireDomainName,
  parseWirePacket,
  parseEdns0,
  buildOptRr,
  upsertEdns0Opt,
  stripDnssecRecordsForNonDoClient,
  applyInboundDnssecResponsePolicy,
  truncateUdpResponse,
  getDnsTypeCode,
  type EdnsOption,
  type Edns0Info,
  type ParsedWireRR,
  type ParsedWireQuestion,
  type ParsedWirePacket,
  type DnssecValidationStatus
} from "./edns";
export { encodeRData } from "./rdata";
export { injectEcsIntoQuery } from "./injectEcs";
export type { DNSRecord } from "./encoder";
