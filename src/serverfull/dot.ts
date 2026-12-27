/**
 * @file dot.ts
 * @description DNS over TLS (DoT - RFC 7858) server with TLS SNI Profile routing for Serverfull mode.
 */

import fs from 'node:fs';
import tls from 'node:tls';
import { Buffer } from 'node:buffer';
import { Env, Context, ExecutionContext } from '../types';
import { parseDNSQueryFromRaw } from '../utils/dns';
import { resolveEffectiveEnv } from '../lib/runtimeSettings';
import { pipeline } from '../pipeline';
import { resolveProfileByKey, resolveDefaultProfile } from '../api/doh';
import { hasAlreadyTriedFailOpen, resolveFailOpenFallback } from '../pipeline/resolver/transport';
import { recordActiveDnsConnection } from '../lib/activeDns';
import { ACCESS_KEY_REGEX } from '../utils/validator';
import { zeroizeBuffer } from '../utils/memory';
import { getPqcTlsOptionsSync, isForcePqcEnabled } from '../utils/tlsConfig';
import { formatDiagnostic, formatPortError } from './format';
import { inspectTlsCertificate, getCertbotCommand } from './cert';
import { attachLengthPrefixedDnsReader, createIpRateLimiter, sendLengthPrefixedDnsAnswer } from './dnsCommon';

const MAX_ACTIVE_DOT_SOCKETS = 2048;
const MAX_DOT_SOCKETS_PER_IP = 64;

export interface DotServerOptions {
  port: number;
  host: string;
  tlsKeyPath: string;
  tlsCertPath: string;
  defaultProfileKey?: string;
  dotDomain?: string;
  env: Env;
}

export class DotDnsServer {
  private server: tls.Server | null = null;
  private isRunning: boolean = false;
  private activeSockets = new Set<tls.TLSSocket>();
  private activeSocketsPerIp = new Map<string, number>();
  private readonly allowDotQuery = createIpRateLimiter(120, 60);

  constructor(private options: DotServerOptions) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { tlsKeyPath, tlsCertPath, port, host } = this.options;

      if (!tlsKeyPath || !tlsCertPath) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - TLS Not Configured',
          message: 'TLS key or certificate path not provided. Skipping DoT server startup.',
          solutions: [
            'Set SERVERFULL_TLS_KEY_PATH and SERVERFULL_TLS_CERT_PATH to enable DNS over TLS (DoT).'
          ]
        }));
        resolve();
        return;
      }

      if (!fs.existsSync(tlsKeyPath) || !fs.existsSync(tlsCertPath)) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - TLS Files Missing',
          message: 'Configured TLS key or certificate files were not found on disk. Skipping DoT server startup.',
          details: [
            `Key path  : ${tlsKeyPath}`,
            `Cert path : ${tlsCertPath}`
          ],
          solutions: [
            'Verify the file paths or generate TLS certificates before enabling DoT.'
          ]
        }));
        resolve();
        return;
      }

      const certInfo = inspectTlsCertificate(tlsCertPath, tlsKeyPath);
      if (!certInfo.isWildcard) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - Paused (No Wildcard Certificate)',
          message: 'DNS over TLS (DoT) is paused because no valid wildcard certificate (*.domain) was detected.',
          details: [
            'DoT requires a wildcard certificate (*.domain) to securely route queries to specific profiles via TLS SNI (<profileKey>.your.domain).',
            'Accessing default profile without a wildcard certificate has been disabled.'
          ],
          solutions: [
            'Register a wildcard certificate using Certbot via DNS challenge:',
            `  ${getCertbotCommand(this.options.dotDomain)}`,
            'Install the wildcard certificate and restart dns-worker to resume DoT service.'
          ]
        }));
        resolve();
        return;
      }

      try {
        const tlsPqcOptions = getPqcTlsOptionsSync(tls, isForcePqcEnabled(this.options.env));
        const tlsOptions: tls.TlsOptions = {
          key: fs.readFileSync(tlsKeyPath),
          cert: fs.readFileSync(tlsCertPath),
          ALPNProtocols: ['dot'],
          sessionIdContext: 'dns-worker-dot',
          ...tlsPqcOptions
        };

        this.server = tls.createServer(tlsOptions, (socket: tls.TLSSocket) => {
          const remoteIp = socket.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1';
          const ipCount = this.activeSocketsPerIp.get(remoteIp) || 0;
          if (this.activeSockets.size >= MAX_ACTIVE_DOT_SOCKETS || ipCount >= MAX_DOT_SOCKETS_PER_IP) {
            socket.destroy();
            return;
          }
          this.activeSockets.add(socket);
          this.activeSocketsPerIp.set(remoteIp, ipCount + 1);
          socket.once('close', () => {
            this.activeSockets.delete(socket);
            const cur = this.activeSocketsPerIp.get(remoteIp) || 0;
            if (cur <= 1) {
              this.activeSocketsPerIp.delete(remoteIp);
            } else {
              this.activeSocketsPerIp.set(remoteIp, cur - 1);
            }
          });
          this.handleConnection(socket);
        });

        const startupErrorHandler = (err: any) => {
          this.server = null;

          console.error(formatPortError({
            serviceName: 'DNS over TLS (DoT)',
            protocol: 'DoT',
            port,
            err,
            alternateOption: '--dot-port <port> (e.g. --dot-port 8853)',
            disableOption: '--disable-dot'
          }));

          reject(err);
        };

        this.server.once('error', startupErrorHandler);

        this.server.listen(port, host, () => {
          this.server?.removeListener('error', startupErrorHandler);
          this.server?.on('error', (err: Error) => {
            console.error('[DoT] Runtime error:', err);
          });
          this.isRunning = true;
          const domainInfo = this.options.dotDomain ? ` (${this.options.dotDomain})` : '';
          console.log(`[DoT] DNS over TLS listening on tls://${host}:${port}${domainInfo}`);
          resolve();
        });
      } catch (err) {
        console.error('[DoT] Failed to initialize TLS server:', err);
        reject(err);
      }
    });
  }

  private handleConnection(socket: tls.TLSSocket): void {
    // Disable Nagle's algorithm (RFC 7858) and enable TCP keepalive
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60000);

    const remoteIp = socket.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1';

    // Extract profile key from TLS SNI (e.g. "k7d9w2.dns.example.com" -> "k7d9w2")
    const serverName = (socket.servername || '').toLowerCase().trim();
    let candidateKey = '';

    const baseDomain = this.options.dotDomain?.toLowerCase().trim().replace(/^\*\./, '');
    if (baseDomain && serverName) {
      if (serverName === baseDomain) {
        // Direct connection to base domain (single-domain cert or base domain client)
        candidateKey = '';
      } else if (serverName.endsWith('.' + baseDomain)) {
        // Subdomain of base domain: e.g. "k7d9w2.dns.example.com" or "k7d9w2.sub.dns.example.com"
        const prefix = serverName.slice(0, -(baseDomain.length + 1));
        const firstPart = prefix.split('.')[0];
        if (ACCESS_KEY_REGEX.test(firstPart)) {
          candidateKey = firstPart;
        } else if (ACCESS_KEY_REGEX.test(prefix)) {
          candidateKey = prefix;
        }
      }
    }

    if (!candidateKey && serverName) {
      const normalizedSni = serverName.toLowerCase().replace(/\.$/, '');
      const configuredDomain = this.options.dotDomain?.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
      if (!configuredDomain || normalizedSni.endsWith(`.${configuredDomain}`)) {
        const firstPart = normalizedSni.split('.')[0];
        if (ACCESS_KEY_REGEX.test(firstPart)) {
          candidateKey = firstPart;
        }
      }
    }

    socket.setTimeout(30000, () => {
      socket.destroy();
    });

    socket.on('error', (err: Error) => {
      // Common client disconnection / reset
      if ((err as any).code !== 'ECONNRESET') {
        console.warn(`[DoT] Socket error from ${remoteIp}:`, err.message);
      }
    });

    attachLengthPrefixedDnsReader(socket, async (frame: Buffer) => {
      if (!this.allowDotQuery(remoteIp)) {
        socket.destroy();
        return;
      }
      await this.processQuery(socket, frame, remoteIp, candidateKey);
    });
  }

  private async processQuery(
    socket: tls.TLSSocket,
    rawMsg: Uint8Array,
    remoteIp: string,
    sniKey: string
  ): Promise<void> {
    try {
      // Profile selection:
      // In strict wildcard SNI routing mode, query must provide an SNI profile key (<profileKey>.<domain>).
      // Accessing default profile without a wildcard profile key is completely disabled.
      if (!sniKey) {
        socket.destroy();
        return;
      }

      const query = parseDNSQueryFromRaw(rawMsg);
      if (!query) return;

      const env = this.options.env;
      const ctx: ExecutionContext = {
        waitUntil(promise: Promise<any>) {
          promise.catch((err) => console.error('[DoT Background Task Error]:', err));
        },
        passThroughOnException() {}
      } as any;

      const profile = await resolveProfileByKey(sniKey, env, ctx);
      if (!profile) {
        // Never fall back to default profile when an explicit SNI profile key is invalid
        socket.destroy();
        return;
      }

      const effectiveEnv = await resolveEffectiveEnv(env);
      const context: Context = {
        profileId: profile.id,
        accessPointId: profile.access_point_id,
        accessPointName: profile.access_point_name,
        protocol: 'DoT',
        startTime: Date.now(),
        env: effectiveEnv,
        ctx,
        isEmergencyFallback: Boolean(profile.isEmergencyFallback)
      };

      const host = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp;
      const request = new Request(`http://${host}/${sniKey}`, {
        headers: {
          'CF-Connecting-IP': remoteIp,
          'Accept': 'application/dns-message',
          'Content-Type': 'application/dns-message'
        }
      });

      const result = await pipeline.process(request, query, context);
      if (!profile.isEmergencyFallback) {
        const activeDnsTtl = Number(env.ACTIVE_DNS_CACHE_TTL) || 60;
        ctx.waitUntil(recordActiveDnsConnection(null, remoteIp, profile.id, activeDnsTtl, true));
      }
      if (!result || result.action === 'FAIL' || !result.answer || result.answer.length === 0) {
        if (!hasAlreadyTriedFailOpen(result, env)) {
          const fallbackRes = await resolveFailOpenFallback(env, rawMsg);
          if (fallbackRes.answer && fallbackRes.answer.length > 0) {
            this.sendDotAnswer(socket, fallbackRes.answer);
          }
        }
        return;
      }

      this.sendDotAnswer(socket, result.answer);
    } catch (err) {
      console.error('[DoT] Query processing exception:', err);
      try {
        const transportRes = await resolveFailOpenFallback(this.options.env, rawMsg);
        if (transportRes.answer && transportRes.answer.length > 0) {
          this.sendDotAnswer(socket, transportRes.answer);
        }
      } catch (fallbackErr) {
        console.error(
          '[DoT] Fail-open upstream fallback failed:',
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
        );
      }
    } finally {
      zeroizeBuffer(rawMsg);
    }
  }

  /**
   * Frames a DNS wire answer with its 2-byte RFC 7858 length prefix and writes to the TLS socket.
   */
  private sendDotAnswer(socket: tls.TLSSocket, answer: Uint8Array): void {
    sendLengthPrefixedDnsAnswer(socket, answer);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server && this.isRunning) {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.isRunning = false;
          console.log('[DoT] Service stopped.');
          resolve();
        };
        const timer = setTimeout(() => {
          for (const sock of this.activeSockets) {
            try { sock.destroy(); } catch {}
          }
          finish();
        }, 1500);

        this.server.close(finish);
        for (const sock of this.activeSockets) {
          try { sock.end(); } catch {}
        }
      } else {
        resolve();
      }
    });
  }
}
