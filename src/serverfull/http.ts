/**
 * @file http.ts
 * @description Node.js HTTP & HTTPS servers hosting Web UI, REST API, and DoH endpoints for Serverfull mode.
 * Re-exports static asset handler, client IP utilities, and request adapter.
 */

import http from 'node:http';
import http2 from 'node:http2';
import tls from 'node:tls';
import fs from 'node:fs';
import type net from 'node:net';
import { Env } from '../types';
import { formatPortError } from './format';
import { attachStaticAssetHandler } from './http/assets';
import { createHttpRequestHandler } from './http/handler';
import { getPqcTlsOptionsSync, isForcePqcEnabled } from '../utils/tlsConfig';

export * from './http/assets';
export * from './http/clientIp';
export * from './http/handler';

export interface HttpServerOptions {
  port: number;
  host: string;
  staticDir?: string;
  env: Env;
  httpsRedirect?: {
    enabled: boolean;
    httpsPort: number;
  };
}

export interface HttpsServerOptions {
  port: number;
  host: string;
  certPath: string;
  keyPath: string;
  staticDir?: string;
  env: Env;
}

/**
 * Plain HTTP Server hosting Web UI and DoH (default port: 10080).
 */
export class HttpServer {
  private server: http.Server | null = null;
  private isRunning: boolean = false;
  private activeSockets = new Set<net.Socket>();

  constructor(private options: HttpServerOptions) {
    attachStaticAssetHandler(this.options.env, this.options.staticDir);
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { port, host, env, httpsRedirect } = this.options;
      const handler = createHttpRequestHandler(env, 'http', host, port, httpsRedirect);

      this.server = http.createServer(handler);

      // Optimize HTTP keepalive timeouts and disable Nagle's algorithm for low-latency DoH
      this.server.keepAliveTimeout = 65000;
      this.server.headersTimeout = 66000;
      this.server.on('connection', (socket) => {
        socket.setNoDelay(true);
        this.activeSockets.add(socket);
        socket.once('close', () => {
          this.activeSockets.delete(socket);
        });
      });

      const startupErrorHandler = (err: any) => {
        this.server = null;

        console.error(formatPortError({
          serviceName: 'Web Dashboard & DoH (HTTP)',
          protocol: 'HTTP',
          port,
          err,
          alternateOption: `--http-port <port> (e.g. --http-port ${port + 1})`
        }));

        reject(err);
      };

      this.server.once('error', startupErrorHandler);

      this.server.listen(port, host, () => {
        this.server?.removeListener('error', startupErrorHandler);
        this.server?.on('error', (err: Error) => {
          console.error('[HTTP Server] Runtime error:', err);
        });
        this.isRunning = true;
        const redirectNotice = httpsRedirect?.enabled
          ? ` (Auto-redirecting to HTTPS on port ${httpsRedirect.httpsPort})`
          : '';
        console.log(`[HTTP Server] Web Dashboard & DoH listening on http://${host}:${port}${redirectNotice}`);
        resolve();
      });
    });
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
          console.log('[HTTP Server] Service stopped.');
          resolve();
        };
        const timer = setTimeout(() => {
          for (const sock of this.activeSockets) {
            try { sock.destroy(); } catch {}
          }
          finish();
        }, 1500);

        this.server.close(finish);
        (this.server as { closeAllConnections?: () => void }).closeAllConnections?.();
        for (const sock of this.activeSockets) {
          try { sock.end(); } catch {}
        }
      } else {
        resolve();
      }
    });
  }
}

/**
 * Secure HTTPS Server hosting Web UI and DoH (default port: 10443).
 * Activated only when valid TLS certificates are provided.
 */
export class HttpsServer {
  private server: http2.Http2SecureServer | null = null;
  private isRunning: boolean = false;
  private activeSessions = new Set<http2.ServerHttp2Session>();
  private activeSockets = new Set<net.Socket>();

  constructor(private options: HttpsServerOptions) {
    attachStaticAssetHandler(this.options.env, this.options.staticDir);
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { port, host, certPath, keyPath, env } = this.options;

      try {
        const cert = fs.readFileSync(certPath);
        const key = fs.readFileSync(keyPath);

        const handler = createHttpRequestHandler(env, 'https', host, port);
        const tlsPqcOptions = getPqcTlsOptionsSync(tls, isForcePqcEnabled(env));
        this.server = http2.createSecureServer(
          {
            cert,
            key,
            allowHTTP1: true,
            ...tlsPqcOptions
          },
          handler as any
        );

        if ('keepAliveTimeout' in this.server) {
          (this.server as any).keepAliveTimeout = 65000;
        }
        if ('headersTimeout' in this.server) {
          (this.server as any).headersTimeout = 66000;
        }
        this.server.setTimeout(65000);
        this.server.on('connection', (socket) => {
          socket.setNoDelay(true);
          this.activeSockets.add(socket);
          socket.once('close', () => {
            this.activeSockets.delete(socket);
          });
        });
        this.server.on('session', (session) => {
          this.activeSessions.add(session);
          session.once('close', () => {
            this.activeSessions.delete(session);
          });
        });

        const startupErrorHandler = (err: any) => {
          this.server = null;

          console.error(formatPortError({
            serviceName: 'Web Dashboard & DoH (HTTPS)',
            protocol: 'HTTPS',
            port,
            err,
            alternateOption: `--https-port <port> (e.g. --https-port ${port + 1})`
          }));

          reject(err);
        };

        this.server.once('error', startupErrorHandler);

        this.server.listen(port, host, () => {
          this.server?.removeListener('error', startupErrorHandler);
          this.server?.on('error', (err: Error) => {
            console.error('[HTTPS Server] Runtime error:', err);
          });
          this.isRunning = true;
          console.log(`[HTTPS Server] Web Dashboard & DoH listening on https://${host}:${port}`);
          resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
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
          console.log('[HTTPS Server] Service stopped.');
          resolve();
        };
        const timer = setTimeout(() => {
          for (const session of this.activeSessions) {
            try { session.destroy(); } catch {}
          }
          for (const sock of this.activeSockets) {
            try { sock.destroy(); } catch {}
          }
          finish();
        }, 1500);

        this.server.close(finish);
        (this.server as { closeAllConnections?: () => void }).closeAllConnections?.();
        for (const session of this.activeSessions) {
          try { session.close(); } catch {}
        }
      } else {
        resolve();
      }
    });
  }
}
