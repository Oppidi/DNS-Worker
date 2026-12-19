/** EDNS0 OPT pseudo-RR type code (RFC 6891). */
export const EDNS_OPT_TYPE = 41;

/** DNSSEC-specific RR types that must be omitted when inbound query has DO=0 (RFC 4035 §3.2.1). */
export const DNSSEC_RR_TYPES = new Set<number>([46 /* RRSIG */, 47 /* NSEC */, 50 /* NSEC3 */]);

/** DNS Flag Day 2020 MTU-safe default EDNS0 UDP payload size. */
export const DEFAULT_EDNS_UDP_PAYLOAD = 1232;

/** DNS header flag masks. */
export const DNS_FLAG_TC = 0x02; // byte 2
export const DNS_FLAG_AD = 0x20; // byte 3
export const DNS_FLAG_CD = 0x10; // byte 3

/** EDNS0 OPT TTL flags bitmask for DNSSEC OK (DO). */
export const EDNS_DO_BIT = 0x8000;

/**
 * Single EDNS0 option inside an OPT pseudo-RR (RFC 6891 §6.1.2).
 */
export interface EdnsOption {
  code: number;
  data: Uint8Array;
}

/**
 * Parsed EDNS0 and DNSSEC header metadata from a DNS wire packet.
 */
export interface Edns0Info {
  hasOpt: boolean;
  udpPayloadSize: number;
  extendedRcode: number;
  ednsVersion: number;
  dnssecOk: boolean;
  checkingDisabled: boolean;
  authenticData: boolean;
  optStart: number;
  optEnd: number;
  options: EdnsOption[];
}

/**
 * Parsed wire-level DNS Resource Record preserving raw bytes for canonical DNSSEC validation
 * and safe packet reconstruction.
 */
export interface ParsedWireRR {
  name: string;
  typeCode: number;
  type: string;
  rclass: number;
  ttl: number;
  rdata: Uint8Array;
  rdataOffset: number;
  rrStart: number;
  rrEnd: number;
  section: "answer" | "authority" | "additional";
}

/**
 * Parsed wire-level DNS Question entry.
 */
export interface ParsedWireQuestion {
  name: string;
  qtype: number;
  qclass: number;
  qEnd: number;
}

/**
 * Full wire-level parsed DNS packet.
 */
export interface ParsedWirePacket {
  id: number;
  flagsByte1: number;
  flagsByte2: number;
  rcode: number;
  questions: ParsedWireQuestion[];
  answers: ParsedWireRR[];
  authorities: ParsedWireRR[];
  additionals: ParsedWireRR[];
  questionEnd: number;
}

export type DnssecValidationStatus =
  | "SECURE"
  | "INSECURE"
  | "BOGUS"
  | "INDETERMINATE"
  | "LOCAL";
