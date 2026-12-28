/**
 * @file http2Client.ts
 * @description Native HTTP/2 client session pool for high-performance DoH queries (RFC 8484).
 * Supports connection multiplexing, automatic reconnects, and idle session cleanup.
 */

import type { ClientHttp2Session } from 'node:http2';
import { getAppUserAgent } from '../constants/version';
import { isNodeRuntime, getPqcTlsOptionsSync, isForcePqcEnabled } from './tlsConfig';

/**
 * Result returned by an HTTP/2 query.
 */
export interface Http2Response {
  /** HTTP response status code (e.g. 200). */
  status: number;
  /** Binary response payload (DNS wireformat). */
  answer: Uint8Array;
  /** Response headers. */
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Determines whether HTTP/2 is natively supported in the current runtime.
 * Evaluates Node.js runtime and ensures cloudflare:sockets / stub environments are safely bypassed.
 *
 * @returns boolean True if native node:http2 client is available.
 */
export function isHttp2Supported(): boolean {
  return isNodeRuntime();
}

/**
 * Connection pool managing active ClientHttp2Session instances per origin.
 */
export class Http2SessionPool {
  private sessions = new Map<string, ClientHttp2Session>();
  private http2Module: typeof import('node:http2') | null = null;

  /**
   * Lazily loads the node:http2 module in Node.js environments.
   */
  private async getHttp2Module(): Promise<typeof import('node:http2')> {
    if (!this.http2Module) {
      this.http2Module = await import('node:http2');
    }
    return this.http2Module;
  }

  private getPoolKey(origin: string, strictPqc: boolean): string {
    return `${origin}|${strictPqc ? 'strict' : 'pref'}`;
  }

  private evictSession(poolKey: string, expected?: ClientHttp2Session, destroySocket = true): void {
    const current = this.sessions.get(poolKey);
    if (!expected || current === expected) {
      this.sessions.delete(poolKey);
    }
    const target = expected ?? current;
    if (destroySocket && target) {
      try {
        if (!target.destroyed) {
          target.destroy();
        }
      } catch {}
    }
  }

  /**
   * Retrieves an active HTTP/2 session for the given origin or establishes a new one.
   *
   * @param origin - Target origin string (e.g. 'https://dns.quad9.net').
   * @returns Active ClientHttp2Session.
   */
  public async getSession(origin: string, forcePqc?: boolean): Promise<ClientHttp2Session> {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    if (strictPqc && !origin.startsWith('https://')) {
      throw new Error('FORCE_PQC=true forbids plaintext HTTP/2 DoH upstream connections');
    }

    const poolKey = this.getPoolKey(origin, strictPqc);
    const existing = this.sessions.get(poolKey);
    if (existing && !existing.closed && !existing.destroyed) {
      return existing;
    }
    if (existing) {
      this.evictSession(poolKey, existing, true);
    }

    const http2 = await this.getHttp2Module();
    const { safeNodeDnsLookup } = await import('./validator');
    let tlsConnectOpts: { ecdhCurve?: string; minVersion?: 'TLSv1.3' } = {};
    if (origin.startsWith('https://')) {
      const tlsModule = await import('node:tls');
      tlsConnectOpts = getPqcTlsOptionsSync(tlsModule, strictPqc);
    }
    const session = http2.connect(origin, {
      lookup: safeNodeDnsLookup,
      ...tlsConnectOpts
    } as any);

    session.on('error', (_err: Error) => {
      // Evict and destroy session from pool on error to prevent socket/nghttp2 leaks
      this.evictSession(poolKey, session, true);
    });

    session.on('goaway', () => {
      // Server asked to stop sending new streams on this session; recycle immediately
      this.evictSession(poolKey, session, true);
    });

    session.on('close', () => {
      this.evictSession(poolKey, session, false);
    });

    // Unref socket so it does not prevent Node process termination
    if (typeof session.unref === 'function') {
      session.unref();
    }

    this.sessions.set(poolKey, session);
    return session;
  }

  /**
   * Sends a DNS query over HTTP/2 using RFC 8484 POST framing.
   *
   * @param url - Parsed target DoH URL.
   * @param queryRaw - Wire-format DNS query packet.
   * @param timeoutMs - Request timeout in milliseconds (default 5000).
   * @returns Promise resolving to the HTTP/2 response.
   */
  public async request(url: URL, queryRaw: Uint8Array, timeoutMs = 5000, forcePqc?: boolean): Promise<Http2Response> {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    const poolKey = this.getPoolKey(url.origin, strictPqc);
    const http2 = await this.getHttp2Module();
    const session = await this.getSession(url.origin, strictPqc);

    return new Promise<Http2Response>((resolve, reject) => {
      let isSettled = false;
      let req: ReturnType<ClientHttp2Session['request']> | null = null;

      const timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          try {
            req?.destroy(new Error(`HTTP/2 Request Timeout (${timeoutMs}ms)`));
          } catch {}
          // Evict and destroy the stalled session so subsequent queries never wedge on a dead socket
          this.evictSession(poolKey, session, true);
          reject(new Error(`HTTP/2 Request Timeout (${timeoutMs}ms)`));
        }
      }, timeoutMs);

      try {
        req = session.request({
          [http2.constants.HTTP2_HEADER_METHOD]: 'POST',
          [http2.constants.HTTP2_HEADER_PATH]: url.pathname + url.search,
          [http2.constants.HTTP2_HEADER_SCHEME]: url.protocol.replace(':', ''),
          'accept': 'application/dns-message',
          'content-type': 'application/dns-message',
          'content-length': String(queryRaw.length),
          'user-agent': getAppUserAgent()
        });

        let status = 0;
        const chunks: Buffer[] = [];
        let responseHeaders: Record<string, string | string[] | undefined> = {};

        req.on('response', (headers) => {
          status = Number(headers[http2.constants.HTTP2_HEADER_STATUS]) || 0;
          responseHeaders = headers;
        });

        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        req.on('end', () => {
          if (!isSettled) {
            isSettled = true;
            clearTimeout(timer);
            // Missing or invalid :status indicates a broken/aborted HTTP/2 stream (not an HTTP error code)
            if (status < 100 || status > 599) {
              this.evictSession(poolKey, session, true);
              reject(new Error(`HTTP/2 stream ended without valid response status (status=${status})`));
              return;
            }
            const body = Buffer.concat(chunks);
            resolve({
              status,
              answer: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
              headers: responseHeaders
            });
          }
        });

        req.on('error', (err: Error) => {
          if (!isSettled) {
            isSettled = true;
            clearTimeout(timer);
            this.evictSession(poolKey, session, true);
            reject(err);
          }
        });

        req.write(Buffer.from(queryRaw));
        req.end();
      } catch (err: unknown) {
        if (!isSettled) {
          isSettled = true;
          clearTimeout(timer);
          this.evictSession(poolKey, session, true);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  /**
   * Closes all active HTTP/2 sessions in the pool.
   */
  public closeAll(): void {
    for (const [poolKey, session] of Array.from(this.sessions.entries())) {
      this.evictSession(poolKey, session, true);
    }
  }
}

/**
 * Global shared HTTP/2 session pool singleton.
 */
export const http2SessionPool = new Http2SessionPool();
