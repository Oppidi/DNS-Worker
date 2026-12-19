export type { UpstreamEndpointInfo } from "./endpoint";
export {
  parseHostAndPort,
  resolveUpstreamEndpoint,
  resolveNormalizedUpstreamProtocol
} from "./endpoint";
export {
  readFramedDnsResponse,
  queryDoT,
  queryTcp,
  queryUdpWithTcpFallback
} from "./classicSockets";
export {
  fetchFromUpstream,
  hasAlreadyTriedFailOpen,
  resolveFailOpenFallback
} from "./upstreamFetch";
