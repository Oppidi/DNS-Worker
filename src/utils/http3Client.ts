/**
 * @file http3Client.ts
 * @description Native HTTP/3 (RFC 9114 over QUIC) client session pool powered by `node:quic`
 * (available natively in Bun >= 1.4.5 and Node.js builds compiled with `--experimental-quic`).
 * Enforces SSRF-safe DNS resolution, PQC TLS 1.3 (`X25519MLKEM768`) preference/strict mode,
 * multiplexed session reuse, and origin cooldown when peers do not accept HTTP/3.
 */

import { getAppUserAgent } from '../constants/version';
import {
  isForcePqcEnabled,
  isNodeRuntime,
  PQC_PREFERRED_TLS_GROUPS,
  PQC_STRICT_TLS_GROUP,
} from './tlsConfig';
import { safeNodeDnsLookup } from './validator';

export interface Http3Response {
  status: number;
  answer: Uint8Array;
  headers: Record<string, string | string[] | undefined>;
  negotiatedGroup?: string;
}

interface QuicStreamLike {
  readonly id?: number;
  readonly destroyed?: boolean;
  onheaders?: (headers: Record<string, string | string[] | undefined>) => void;
  onerror?: (err: Error) => void;
  sendHeaders(headers: Record<string, string>, options?: { terminal?: boolean }): boolean;
  setBody(body: Uint8Array): void;
  destroy?(err?: Error): void;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | Uint8Array[]>;
}

interface QuicSessionLike {
  readonly opened: Promise<unknown>;
  readonly closed?: Promise<unknown>;
  readonly closing?: boolean;
  readonly destroyed?: boolean;
  readonly ephemeralKeyInfo?: { type?: string; name?: string; size?: number } | null;
  onerror?: (err: Error) => void;
  createBidirectionalStream(options?: Record<string, unknown>): Promise<QuicStreamLike>;
  close(): Promise<void>;
  destroy?(err?: Error): void;
}

interface QuicEndpointLike {
  close(): Promise<void>;
  destroy?(err?: Error): void;
}

interface NodeQuicModule {
  QuicEndpoint: new (options?: { address?: { address: string; port: number; family?: 'ipv4' | 'ipv6' } }) => QuicEndpointLike;
  connect(
    address: { address: string; port: number; family: 'ipv4' | 'ipv6' },
    options: Record<string, unknown>
  ): Promise<QuicSessionLike>;
}

interface PooledQuicSession {
  endpoint: QuicEndpointLike;
  session: QuicSessionLike;
  closed: boolean;
}

const DEFAULT_H3_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 4500;
const MAX_H3_RESPONSE_BYTES = 65_536;

/**
 * Resolves a remote hostname to a verified public IP address via `safeNodeDnsLookup` (SSRF guard).
 */
async function resolvePublicRemoteAddress(
  rawHost: string
): Promise<{ address: string; family: 'ipv4' | 'ipv6' }> {
  const cleanHost = rawHost.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    safeNodeDnsLookup(cleanHost, { all: false }, (err, address, family) => {
      if (err || typeof address !== 'string' || !address) {
        reject(err || new Error(`DNS lookup failed for ${cleanHost}`));
        return;
      }
      const isV6 = family === 6 || address.includes(':');
      resolve({ address, family: isV6 ? 'ipv6' : 'ipv4' });
    });
  });
}

/**
 * Connection pool managing multiplexed HTTP/3 QUIC sessions per `(origin, pqcMode)`.
 */
export class Http3SessionPool {
  private sessions = new Map<string, PooledQuicSession>();
  private inFlightConnects = new Map<string, Promise<PooledQuicSession>>();
  private cooldownUntil = new Map<string, number>();
  private caBuffer: Uint8Array | null = null;

  private getPoolKey(origin: string, strictPqc: boolean): string {
    return `${origin}|${strictPqc ? 'strict' : 'pref'}`;
  }

  private getQuicModule(): NodeQuicModule | null {
    if (!isNodeRuntime()) return null;
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== 'function') return null;
    const mod = getBuiltin('node:quic') as NodeQuicModule | undefined;
    if (!mod || typeof mod.connect !== 'function' || typeof mod.QuicEndpoint !== 'function') {
      return null;
    }
    return mod;
  }

  private async getRootCaBuffer(): Promise<Uint8Array> {
    if (this.caBuffer) return this.caBuffer;
    const tls = await import('node:tls');
    const pem = (tls.rootCertificates || []).join('\n');
    const caBuf = Buffer.from(pem, 'utf8');
    this.caBuffer = caBuf;
    return caBuf;
  }

  private evict(poolKey: string, expected?: PooledQuicSession): void {
    const current = this.sessions.get(poolKey);
    if (!current || (expected && current !== expected)) return;
    current.closed = true;
    this.sessions.delete(poolKey);
    void current.session.close().catch(() => {});
    void current.endpoint.close().catch(() => {});
  }

  /**
   * Returns true if recent HTTP/3 negotiation failed for this `(origin, strictPqc)` pair
   * and is currently within the fallback cooldown window.
   */
  public isInCooldown(origin: string, forcePqc?: boolean, now: number = Date.now()): boolean {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    const key = this.getPoolKey(origin, strictPqc);
    const expiresAt = this.cooldownUntil.get(key);
    if (!expiresAt) return false;
    if (now >= expiresAt) {
      this.cooldownUntil.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Marks an origin as temporarily unavailable for HTTP/3 so requests immediately route via HTTP/2.
   */
  public markCooldown(origin: string, forcePqc?: boolean, durationMs: number = DEFAULT_H3_COOLDOWN_MS): void {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    this.cooldownUntil.set(this.getPoolKey(origin, strictPqc), Date.now() + durationMs);
  }

  private async openSession(url: URL, strictPqc: boolean, timeoutMs: number): Promise<PooledQuicSession> {
    const quic = this.getQuicModule();
    if (!quic) {
      throw new Error('Native node:quic module is unavailable in this runtime');
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port) || 443;
    const [{ address, family }, caBuf] = await Promise.all([
      resolvePublicRemoteAddress(hostname),
      this.getRootCaBuffer(),
    ]);

    const endpoint = new quic.QuicEndpoint({
      address: {
        address: family === 'ipv6' ? '::' : '0.0.0.0',
        port: 0,
        family,
      },
    });

    const poolKey = this.getPoolKey(url.origin, strictPqc);
    let session: QuicSessionLike | null = null;
    let entry: PooledQuicSession | null = null;

    try {
      session = await quic.connect(
        { address, port, family },
        {
          endpoint,
          alpn: 'h3',
          sni: hostname,
          servername: hostname,
          ca: caBuf,
          groups: strictPqc ? PQC_STRICT_TLS_GROUP : PQC_PREFERRED_TLS_GROUPS,
        }
      );

      entry = { endpoint, session, closed: false };
      const currentEntry = entry;

      // Always trap async QUIC session errors/closes so failed handshakes never crash the process
      session.onerror = () => {
        this.evict(poolKey, currentEntry);
      };
      if (session.closed && typeof session.closed.then === 'function') {
        session.closed
          .catch(() => {})
          .finally(() => {
            this.evict(poolKey, currentEntry);
          });
      }

      const handshakeTimeout = Math.min(timeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          session.opened,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`HTTP/3 handshake timeout (${handshakeTimeout}ms)`)), handshakeTimeout);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      if (strictPqc) {
        const negotiatedGroup = session.ephemeralKeyInfo?.name;
        if (negotiatedGroup && negotiatedGroup !== PQC_STRICT_TLS_GROUP) {
          throw new Error(
            `FORCE_PQC=true rejected HTTP/3 session with non-PQC group: ${negotiatedGroup}`
          );
        }
      }

      this.sessions.set(poolKey, entry);
      this.cooldownUntil.delete(poolKey);
      return entry;
    } catch (err) {
      if (entry) {
        entry.closed = true;
      }
      if (session) {
        void session.close().catch(() => {});
      }
      void endpoint.close().catch(() => {});
      throw err;
    }
  }

  /**
   * Retrieves a healthy pooled HTTP/3 session or connects a new one (deduplicating concurrent dials).
   */
  public async getSession(url: URL, forcePqc?: boolean, timeoutMs = 5000): Promise<PooledQuicSession> {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    if (strictPqc && url.protocol !== 'https:') {
      throw new Error('FORCE_PQC=true forbids non-HTTPS HTTP/3 DoH upstream connections');
    }

    const poolKey = this.getPoolKey(url.origin, strictPqc);
    const existing = this.sessions.get(poolKey);
    // Note: `session.closed` is a Promise in node:quic (always truthy); track closure via `existing.closed` + closing/destroyed booleans.
    if (existing && !existing.closed && !existing.session.closing && !existing.session.destroyed) {
      return existing;
    }
    if (existing) {
      this.evict(poolKey, existing);
    }

    const pending = this.inFlightConnects.get(poolKey);
    if (pending) {
      return pending;
    }

    const connectPromise = this.openSession(url, strictPqc, timeoutMs).finally(() => {
      this.inFlightConnects.delete(poolKey);
    });
    this.inFlightConnects.set(poolKey, connectPromise);
    return connectPromise;
  }

  private async executeStreamRequest(
    entry: PooledQuicSession,
    url: URL,
    queryRaw: Uint8Array,
    timeoutMs: number
  ): Promise<Http3Response> {
    const stream = await entry.session.createBidirectionalStream();
    let status = 0;
    let responseHeaders: Record<string, string | string[] | undefined> = {};

    return new Promise<Http3Response>((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            stream.destroy?.(new Error(`HTTP/3 Request Timeout (${timeoutMs}ms)`));
          } catch {}
          reject(new Error(`HTTP/3 Request Timeout (${timeoutMs}ms)`));
        }
      }, timeoutMs);

      stream.onerror = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };

      stream.onheaders = (headers: Record<string, string | string[] | undefined>) => {
        status = Number(headers[':status']) || 0;
        responseHeaders = headers;
      };

      stream.sendHeaders({
        ':method': 'POST',
        ':scheme': 'https',
        ':authority': url.host,
        ':path': `${url.pathname}${url.search}`,
        accept: 'application/dns-message',
        'content-type': 'application/dns-message',
        'content-length': String(queryRaw.length),
        'user-agent': getAppUserAgent(),
      });
      stream.setBody(Buffer.from(queryRaw));

      (async () => {
        const parts: Uint8Array[] = [];
        let totalBytes = 0;

        for await (const batch of stream) {
          if (settled) break;
          const items = Array.isArray(batch) ? batch : [batch];
          for (const item of items) {
            const bytes = item instanceof Uint8Array ? item : new Uint8Array(item);
            totalBytes += bytes.byteLength;
            if (totalBytes > MAX_H3_RESPONSE_BYTES) {
              throw new Error(`HTTP/3 DNS response exceeded ${MAX_H3_RESPONSE_BYTES} bytes`);
            }
            if (bytes.byteLength > 0) {
              parts.push(bytes);
            }
          }
        }

        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const body = Buffer.concat(parts);
          resolve({
            status,
            answer: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
            headers: responseHeaders,
            negotiatedGroup: entry.session.ephemeralKeyInfo?.name,
          });
        }
      })().catch((err: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  /**
   * Sends an RFC 8484 DoH POST request over native HTTP/3 (`node:quic`),
   * retrying once on stale pooled session eviction.
   */
  public async request(url: URL, queryRaw: Uint8Array, timeoutMs = 5000, forcePqc?: boolean): Promise<Http3Response> {
    const strictPqc = forcePqc ?? isForcePqcEnabled();
    if (strictPqc && url.protocol !== 'https:') {
      throw new Error('FORCE_PQC=true forbids non-HTTPS HTTP/3 DoH upstream connections');
    }

    const poolKey = this.getPoolKey(url.origin, strictPqc);
    const hadExisting = this.sessions.has(poolKey);
    const entry = await this.getSession(url, strictPqc, timeoutMs);

    try {
      return await this.executeStreamRequest(entry, url, queryRaw, timeoutMs);
    } catch (err) {
      this.evict(poolKey, entry);
      if (hadExisting) {
        const freshEntry = await this.getSession(url, strictPqc, timeoutMs);
        try {
          return await this.executeStreamRequest(freshEntry, url, queryRaw, timeoutMs);
        } catch (retryErr) {
          this.evict(poolKey, freshEntry);
          throw retryErr;
        }
      }
      throw err;
    }
  }

  /**
   * Closes all pooled QUIC endpoints and HTTP/3 sessions and clears cooldown state.
   */
  public closeAll(): void {
    for (const [key, entry] of this.sessions.entries()) {
      this.evict(key, entry);
    }
    this.inFlightConnects.clear();
    this.cooldownUntil.clear();
  }
}

/** Global shared HTTP/3 QUIC session pool singleton. */
export const http3SessionPool = new Http3SessionPool();
