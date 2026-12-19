/**
 * @file index.ts
 * @description Barrel exports for active TLS 1.3 ECH acceptance verification probing.
 */

export type { EchAcceptanceProbeFn } from "./types";
export {
  isReservedTestDomain,
  setEchAcceptanceProbeOverride,
  clearEchSupportCache,
  verifyCloudflareDomainEchSupport,
} from "./cache";
