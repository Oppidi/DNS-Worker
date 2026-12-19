/**
 * @file handler.ts
 * @description HTTP/HTTPS request dispatch handler adapting Node.js requests to Web Fetch standard.
 */

import http from 'node:http';
import { Buffer } from 'node:buffer';
import worker from '../../app';
import { Env, ExecutionContext } from '../../types';
import { extractClientIp, isTrustedProxySocket, sanitizeClientIp } from './clientIp';
import { ACCESS_KEY_REGEX } from '../../utils/validator';
import { buildAltSvcHeader, getMinHttpVersion } from '../../lib/httpVersion';
import { isForcePqcEnabled } from '../../utils/tlsConfig';

/**
 * Creates a shared request dispatch handler for Node.js http and https servers.
 *
 * @param env - Application Env bindings.
 * @param defaultProto - Default protocol ('http' or 'https').
 * @param host - Bound host address.
 * @param port - Bound port number.
 * @param httpsRedirect - Optional redirect settings to upgrade plain HTTP to HTTPS.
 * @returns Request handler callback for http/https.createServer.
 */
export function createHttpRequestHandler(
  env: Env,
  defaultProto: 'http' | 'https',
  host: string,
  port: number,
  httpsRedirect?: { enabled: boolean; httpsPort: number }
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const isValidHostHeader = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 255) return false;
    return /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(trimmed);
  };

  const MAX_DOH_BODY_BYTES = 65535;
  const MAX_API_BODY_BYTES = 2 * 1024 * 1024;

  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      const fromTrustedProxy = isTrustedProxySocket(req.socket.remoteAddress, env.TRUSTED_PROXIES);
      const forwardedProto = fromTrustedProxy
        ? (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase()
        : undefined;
      const proto = (forwardedProto === 'http' || forwardedProto === 'https') ? forwardedProto : defaultProto;

      const fallbackHost = `${host.includes(':') ? `[${host}]` : host}:${port}`;
      const rawHostHeader = (req.headers[':authority'] as string) || req.headers.host || '';
      const safeHostHeader = isValidHostHeader(rawHostHeader) ? rawHostHeader.trim() : fallbackHost;
      // Prevent protocol-relative (//host) or absolute-form req.url from overriding fullUrl.origin
      const rawPath = req.url || '/';
      const safePath = rawPath.startsWith('/') && !rawPath.startsWith('//') ? rawPath : `/${rawPath.replace(/^\/+/, '')}`;

      // When TLS certificates are configured and HTTPS is active, automatically redirect plain HTTP requests to HTTPS
      if (defaultProto === 'http' && httpsRedirect?.enabled && forwardedProto !== 'https') {
        const hostname = safeHostHeader.replace(/:\d+$/, '');
        const targetPort = (httpsRedirect.httpsPort === 443 || httpsRedirect.httpsPort === 0) ? '' : `:${httpsRedirect.httpsPort}`;
        const targetUrl = `https://${hostname}${targetPort}${safePath}`;

        res.statusCode = (req.method === 'GET' || req.method === 'HEAD') ? 301 : 307;
        res.setHeader('Location', targetUrl);
        res.setHeader('Connection', 'close');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(`Redirecting to ${targetUrl}`);
        return;
      }

      // Enforce PQC-only TLS when FORCE_PQC=true (reject direct unencrypted HTTP requests)
      if (isForcePqcEnabled(env) && proto !== 'https') {
        res.statusCode = 426;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Connection', 'close');
        res.end('FORCE_PQC=true requires PQC-encrypted HTTPS (TLS 1.3 with X25519MLKEM768).');
        return;
      }

      const fullUrl = new URL(safePath, `${proto}://${safeHostHeader}`);

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        // Skip HTTP/2 pseudo-headers (:path, :authority, :method, :scheme) which are invalid in Web Fetch Headers
        if (!v || k.startsWith(':')) continue;
        if (Array.isArray(v)) {
          v.forEach((val) => headers.append(k, val));
        } else {
          headers.set(k, String(v));
        }
      }
      // Preserve trusted reverse-proxy client protocol (e.g. Caddy `header_up X-Http-Version {http.request.proto}`)
      // so RFC 8484 §5.2 evaluates the client-to-proxy protocol rather than the proxy-to-origin HTTP/1.1 hop.
      const rawTrustedProtoHeader = fromTrustedProxy ? req.headers['x-http-version'] : undefined;
      const trustedHttpVersion =
        typeof rawTrustedProtoHeader === 'string' &&
        /^(?:HTTP\/)?\d+(?:\.\d+)?$/i.test(rawTrustedProtoHeader.trim())
          ? rawTrustedProtoHeader.trim()
          : undefined;
      headers.set('X-Http-Version', trustedHttpVersion || req.httpVersion);

      // Strip untrusted proxy-forwarded host header from direct/untrusted sockets
      if (!fromTrustedProxy) {
        headers.delete('X-Forwarded-Host');
      }

      // Populate remote client IP (supports direct connections, Cloudflare, Caddy, Nginx)
      const incomingCfIp = sanitizeClientIp(headers.get('CF-Connecting-IP'));
      const clientIp = extractClientIp(headers, req.socket.remoteAddress, env.TRUSTED_PROXIES);
      headers.set('CF-Connecting-IP', clientIp);

      // Strip Cloudflare geolocation headers when the socket is untrusted or the resolved client IP
      // does not match incoming CF-Connecting-IP, preventing stale/spoofed geo mismatches.
      if (!fromTrustedProxy || !incomingCfIp || incomingCfIp !== clientIp) {
        const cfGeoHeaders = [
          'CF-IPCountry',
          'CF-Region',
          'CF-IPCity',
          'CF-Timezone',
          'CF-ASN',
          'CF-AS-Org',
          'CF-IPLatitude',
          'CF-IPLongitude',
        ];
        for (const h of cfGeoHeaders) {
          headers.delete(h);
        }
      }

      // Populate fallback geolocation coordinates for serverfull environments without Cloudflare edge proxy
      const currentLatHeader = headers.get('CF-IPLatitude');
      if (!currentLatHeader || currentLatHeader.trim() === '') {
        headers.set('CF-IPLatitude', '0.0');
      }
      const currentLonHeader = headers.get('CF-IPLongitude');
      if (!currentLonHeader || currentLonHeader.trim() === '') {
        headers.set('CF-IPLongitude', '0.0');
      }

      let body: any = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const isDnsQuery = !fullUrl.pathname.startsWith('/api/') && ACCESS_KEY_REGEX.test(fullUrl.pathname.slice(1));
        const maxBodyBytes = isDnsQuery ? MAX_DOH_BODY_BYTES : MAX_API_BODY_BYTES;
        const declaredLength = Number(req.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Payload Too Large');
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          totalBytes += buf.length;
          if (totalBytes > maxBodyBytes) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Payload Too Large');
            req.destroy();
            return;
          }
          chunks.push(buf);
        }
        body = Buffer.concat(chunks);
      }

      const request = new Request(fullUrl.toString(), {
        method: req.method,
        headers,
        body,
        // @ts-ignore
        duplex: 'half'
      });

      const ctx: ExecutionContext = {
        waitUntil(promise: Promise<any>) {
          promise.catch((err) => console.error(`[${defaultProto.toUpperCase()} Background Task Error]:`, err));
        },
        passThroughOnException() {}
      } as any;

      const response = await worker.fetch(request, env, ctx);

      res.statusCode = response.status;
      if (req.httpVersion !== '2.0') {
        res.statusMessage = response.statusText;
      }

      // Extract all Set-Cookie headers properly without Node.js res.setHeader overwriting
      let rawCookies: string[] = typeof (response.headers as any).getSetCookie === 'function'
        ? (response.headers as any).getSetCookie()
        : [];

      if (rawCookies.length === 0 && response.headers.has('set-cookie')) {
        const singleCookie = response.headers.get('set-cookie');
        if (singleCookie) {
          rawCookies = [singleCookie];
        }
      }

      const minHttpVersion = getMinHttpVersion(env);
      const isHttp2OrHigher = (req.httpVersionMajor ?? 1) >= 2;
      response.headers.forEach((val, key) => {
        const lowerKey = key.toLowerCase();
        if (lowerKey === 'set-cookie') {
          // Handled separately below to support multiple Set-Cookie headers
          return;
        }
        // RFC 9113 §8.2.2 prohibits connection-specific headers on HTTP/2+ responses
        if (
          isHttp2OrHigher &&
          (lowerKey === 'upgrade' || lowerKey === 'connection' || lowerKey === 'keep-alive' || lowerKey === 'transfer-encoding')
        ) {
          return;
        }
        if (defaultProto === 'https' && lowerKey === 'alt-svc') {
          res.setHeader('Alt-Svc', buildAltSvcHeader(port, minHttpVersion));
        } else {
          res.setHeader(key, val);
        }
      });

      if (rawCookies.length > 0) {
        // Over plain HTTP (non-TLS), browsers reject cookies marked with 'Secure' (RFC 6265bis).
        // Adapt outgoing cookies by stripping '; Secure' when accessed over plain http.
        const isPlainHttp = defaultProto === 'http' && proto === 'http';
        const adaptedCookies = isPlainHttp
          ? rawCookies.map((c) => c.replace(/;\s*Secure\b/gi, ''))
          : rawCookies;
        res.setHeader('Set-Cookie', adaptedCookies);
      }

      if (defaultProto === 'https' && !res.hasHeader('Alt-Svc')) {
        res.setHeader('Alt-Svc', buildAltSvcHeader(port, minHttpVersion));
      }

      if (response.body) {
        const reader = response.body.getReader();
        const cancelOnClose = () => {
          reader.cancel().catch(() => {});
        };
        res.once('close', cancelOnClose);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done || res.destroyed || res.writableEnded) break;
            if (!res.write(value)) {
              await new Promise<void>((resolve) => {
                const onDrain = () => {
                  res.off('close', onClose);
                  resolve();
                };
                const onClose = () => {
                  res.off('drain', onDrain);
                  resolve();
                };
                res.once('drain', onDrain);
                res.once('close', onClose);
              });
            }
          }
        } finally {
          res.off('close', cancelOnClose);
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err: any) {
      console.error(`[${defaultProto.toUpperCase()} Server] Request processing failed:`, err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
      }
    }
  };
}
