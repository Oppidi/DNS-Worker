/**
 * @file transports.ts
 * @description Network server transport lifecycle management (UDP DNS, TCP DNS, DoT, HTTP, HTTPS).
 */

import type { Env } from '../../types';
import type { ServerfullConfig } from '../config';
import { inspectTlsCertificate } from '../cert';
import { UdpDnsServer } from '../udp';
import { TcpDnsServer } from '../tcp';
import { DotDnsServer } from '../dot';
import { HttpServer, HttpsServer } from '../http';
import { http2SessionPool } from '../../utils/http2Client';
import { http3SessionPool } from '../../utils/http3Client';

export interface ServerfullTransports {
  udpServer: UdpDnsServer | null;
  tcpServer: TcpDnsServer | null;
  dotServer: DotDnsServer | null;
  httpServer: HttpServer;
  httpsServer: HttpsServer | null;
}

/**
 * Instantiates and starts all configured network listeners (UDP/TCP DNS, DoT, HTTP/HTTPS Web UI & DoH).
 */
export async function startServerfullTransports(
  config: ServerfullConfig,
  env: Env
): Promise<ServerfullTransports> {
  const certInfo = inspectTlsCertificate(config.tlsCertPath, config.tlsKeyPath);
  const canStartHttps = certInfo.configured && certInfo.filesExist && !config.disableHttps;
  const canStartDot = !config.disableDot && certInfo.configured && certInfo.filesExist && certInfo.isWildcard;

  const udpServer = (!config.disableUdp && !config.forcePqc) ? new UdpDnsServer({
    port: config.udpPort,
    host: config.host,
    defaultProfileKey: config.defaultProfileKey,
    env,
  }) : null;

  const tcpServer = (!config.disableTcp && !config.forcePqc) ? new TcpDnsServer({
    port: config.udpPort,
    host: config.host,
    defaultProfileKey: config.defaultProfileKey,
    env,
  }) : null;

  if (config.forcePqc) {
    if (!config.disableUdp || !config.disableTcp) {
      console.log('[Serverfull] FORCE_PQC=true: Skipping unencrypted Classic UDP/TCP DNS listeners.');
    }
    if (!canStartHttps && !canStartDot) {
      console.warn('[Serverfull] FORCE_PQC=true is active, but no TLS certificates are configured for HTTPS or DoT.');
    }
    if (!canStartHttps) {
      console.warn(
        '[Serverfull] FORCE_PQC=true notice: Built-in HTTPS (10443) is inactive. If using a reverse proxy in front of HTTP :' +
          config.httpPort +
          ', ensure your reverse proxy itself enforces TLS 1.3 + X25519MLKEM768 because X-Forwarded-Proto cannot verify client PQC key exchange.'
      );
    }
  }

  const dotServer = canStartDot ? new DotDnsServer({
    port: config.dotPort,
    host: config.host,
    tlsKeyPath: config.tlsKeyPath,
    tlsCertPath: config.tlsCertPath,
    dotDomain: config.dotDomain,
    defaultProfileKey: config.defaultProfileKey,
    env,
  }) : null;

  const httpServer = new HttpServer({
    port: config.httpPort,
    host: config.host,
    env,
    httpsRedirect: canStartHttps ? {
      enabled: true,
      httpsPort: config.httpsPort,
    } : undefined,
  });

  const httpsServer = canStartHttps ? new HttpsServer({
    port: config.httpsPort,
    host: config.host,
    certPath: config.tlsCertPath,
    keyPath: config.tlsKeyPath,
    env,
  }) : null;

  if (udpServer) await udpServer.start();
  if (tcpServer) await tcpServer.start();
  if (dotServer) await dotServer.start();
  await httpServer.start();
  if (httpsServer) await httpsServer.start();

  return { udpServer, tcpServer, dotServer, httpServer, httpsServer };
}

/**
 * Gracefully stops all active network server transports in parallel.
 */
export async function stopServerfullTransports(transports: ServerfullTransports): Promise<void> {
  http3SessionPool.closeAll();
  http2SessionPool.closeAll();
  await Promise.all([
    transports.udpServer?.stop(),
    transports.tcpServer?.stop(),
    transports.dotServer?.stop(),
    transports.httpServer.stop(),
    transports.httpsServer?.stop(),
  ]);
}
