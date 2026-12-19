import type * as TlsTypes from 'node:tls';

/**
 * Preferred TLS 1.3 key exchange group order prioritizing hybrid post-quantum
 * X25519MLKEM768 with graceful fallback to standard classical ECDHE curves.
 */
export const PQC_PREFERRED_TLS_GROUPS = 'X25519MLKEM768:X25519:prime256v1:secp384r1';

/** Strict post-quantum-only TLS 1.3 key exchange group when FORCE_PQC=true. */
export const PQC_STRICT_TLS_GROUP = 'X25519MLKEM768';

/** Fallback TLS curve setting for runtimes running older OpenSSL builds (< 3.5). */
export const FALLBACK_TLS_GROUPS = 'auto';

export interface PqcTlsContextOptions {
  ecdhCurve: string;
  minVersion?: 'TLSv1.3';
}

let cachedPreferredEcdhCurve: string | null = null;
let cachedStrictEcdhCurve: string | null = null;
let cachedPqcTlsSupported: boolean | null = null;
let forcePqcMode = false;

/**
 * Parses a boolean environment or config flag value (`true`, `'true'`, `'1'`).
 *
 * @param value - Raw boolean or string flag value.
 * @returns True if enabled.
 */
export function parsePqcBoolFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  }
  return false;
}

/**
 * Resolves whether strict PQC enforcement (`FORCE_PQC`) is enabled via explicit env
 * or process-level Serverfull policy.
 *
 * @param env - Optional environment object containing `FORCE_PQC` or `SERVERFULL_FORCE_PQC`.
 * @returns True when strict PQC enforcement is active.
 */
export function isForcePqcEnabled(env?: {
  FORCE_PQC?: string | boolean;
  SERVERFULL_FORCE_PQC?: string | boolean;
}): boolean {
  if (env) {
    const rawPrimary = typeof env.FORCE_PQC === 'string' ? env.FORCE_PQC.trim() : env.FORCE_PQC;
    if (rawPrimary !== undefined && rawPrimary !== '') {
      return parsePqcBoolFlag(rawPrimary);
    }
    const rawFallback =
      typeof env.SERVERFULL_FORCE_PQC === 'string'
        ? env.SERVERFULL_FORCE_PQC.trim()
        : env.SERVERFULL_FORCE_PQC;
    if (rawFallback !== undefined && rawFallback !== '') {
      return parsePqcBoolFlag(rawFallback);
    }
  }
  if (forcePqcMode) {
    return true;
  }
  if (isNodeRuntime() && typeof process !== 'undefined' && process.env) {
    const procPrimary = process.env.FORCE_PQC?.trim();
    const procFallback = process.env.SERVERFULL_FORCE_PQC?.trim();
    return parsePqcBoolFlag(procPrimary || procFallback);
  }
  return false;
}

/**
 * Determines whether the current execution environment is a native Node.js/Serverfull
 * runtime rather than a Cloudflare Workers isolate.
 *
 * @returns True when running in Node.js (or Node-compatible Serverfull runtime).
 */
export function isNodeRuntime(): boolean {
  const isCloudflare =
    (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
    typeof WebSocketPair !== 'undefined';
  return !isCloudflare && typeof process !== 'undefined' && !!process.versions?.node;
}

/**
 * Determines whether the current execution environment is the Bun JavaScript runtime.
 */
export function isBunRuntime(): boolean {
  if (!isNodeRuntime()) return false;
  return Boolean((process.versions as Record<string, string | undefined>)?.bun);
}

/**
 * Probes OpenSSL/TLS group support once per process and returns the `ecdhCurve` string
 * for either preferred-with-fallback mode or strict PQC-only mode.
 * Throws if `strictPqc` is true and the runtime OpenSSL build lacks `X25519MLKEM768`.
 *
 * @param tlsModule - Loaded `node:tls` module instance.
 * @param strictPqc - Whether to enforce strict PQC-only (`X25519MLKEM768`) without fallback.
 * @returns Resolved `ecdhCurve` configuration string.
 */
export function resolvePreferredTlsEcdhCurveSync(
  tlsModule: typeof TlsTypes,
  strictPqc: boolean = isForcePqcEnabled()
): string {
  if (strictPqc) {
    if (cachedStrictEcdhCurve !== null) {
      return cachedStrictEcdhCurve;
    }
    try {
      tlsModule.createSecureContext({ ecdhCurve: PQC_STRICT_TLS_GROUP, minVersion: 'TLSv1.3' });
      cachedStrictEcdhCurve = PQC_STRICT_TLS_GROUP;
      cachedPqcTlsSupported = true;
      return cachedStrictEcdhCurve;
    } catch (err) {
      cachedPqcTlsSupported = false;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `FORCE_PQC=true requires runtime TLS support for ${PQC_STRICT_TLS_GROUP} (OpenSSL >= 3.5): ${msg}`
      );
    }
  }

  if (cachedPreferredEcdhCurve !== null) {
    return cachedPreferredEcdhCurve;
  }

  try {
    tlsModule.createSecureContext({ ecdhCurve: PQC_PREFERRED_TLS_GROUPS });
    cachedPreferredEcdhCurve = PQC_PREFERRED_TLS_GROUPS;
    cachedPqcTlsSupported = true;
  } catch {
    // Older OpenSSL (< 3.5) rejects ML-KEM group names; degrade cleanly to runtime default
    cachedPreferredEcdhCurve = FALLBACK_TLS_GROUPS;
    cachedPqcTlsSupported = false;
  }

  return cachedPreferredEcdhCurve;
}

/**
 * Returns TLS server/client options enforcing PQC-first (or strict PQC-only when `strictPqc` is true).
 *
 * @param tlsModule - Loaded `node:tls` module instance.
 * @param strictPqc - Optional override for strict PQC enforcement.
 * @returns Object containing `ecdhCurve` and (when strict) `minVersion: 'TLSv1.3'`.
 */
export function getPqcTlsOptionsSync(
  tlsModule: typeof TlsTypes,
  strictPqc: boolean = isForcePqcEnabled()
): PqcTlsContextOptions {
  const ecdhCurve = resolvePreferredTlsEcdhCurveSync(tlsModule, strictPqc);
  return strictPqc ? { ecdhCurve, minVersion: 'TLSv1.3' } : { ecdhCurve };
}

/**
 * Asynchronously resolves the preferred PQC-first TLS `ecdhCurve` string in Node.js.
 * Returns `'auto'` in non-Node runtimes such as Cloudflare Workers.
 *
 * @param strictPqc - Optional override for strict PQC enforcement.
 * @returns Preferred `ecdhCurve` string.
 */
export async function resolvePreferredTlsEcdhCurve(
  strictPqc: boolean = isForcePqcEnabled()
): Promise<string> {
  if (!isNodeRuntime()) {
    return FALLBACK_TLS_GROUPS;
  }

  const tlsModule = await import('node:tls');
  return resolvePreferredTlsEcdhCurveSync(tlsModule, strictPqc);
}

/**
 * Applies the PQC TLS policy as the Node.js process default (`tls.DEFAULT_ECDH_CURVE` and
 * `tls.DEFAULT_MIN_VERSION` when `forcePqc` is true) so built-in `fetch()`, `https`, `http2`,
 * and `tls` connections honor PQC priority or strict enforcement.
 *
 * @param forcePqc - When true, enforces strict `X25519MLKEM768` + `TLSv1.3` only.
 * @returns Resolved `ecdhCurve` policy applied to the runtime.
 */
export async function applyDefaultNodePqcTlsPolicy(forcePqc: boolean = isForcePqcEnabled()): Promise<string> {
  forcePqcMode = forcePqc;
  if (!isNodeRuntime()) {
    return FALLBACK_TLS_GROUPS;
  }

  const tlsModule = await import('node:tls');
  const preferred = resolvePreferredTlsEcdhCurveSync(tlsModule, forcePqc);

  try {
    const targetTls = (tlsModule as typeof TlsTypes & { default?: typeof TlsTypes }).default ?? tlsModule;
    if (preferred !== FALLBACK_TLS_GROUPS && targetTls.DEFAULT_ECDH_CURVE !== preferred) {
      (targetTls as { DEFAULT_ECDH_CURVE: string }).DEFAULT_ECDH_CURVE = preferred;
    }
    if (forcePqc && targetTls.DEFAULT_MIN_VERSION !== 'TLSv1.3') {
      (targetTls as { DEFAULT_MIN_VERSION: string }).DEFAULT_MIN_VERSION = 'TLSv1.3';
    }
  } catch {
    // Ignore if runtime freezes tls defaults; callers still pass explicit options
  }

  return preferred;
}

/**
 * Reports whether the current runtime's TLS stack supports X25519MLKEM768 (after probing),
 * or `null` if not yet probed.
 *
 * @returns Boolean probe status, or `null` before first TLS initialization.
 */
export function isPqcTlsGroupSupported(): boolean | null {
  return cachedPqcTlsSupported;
}

/**
 * Checks whether native outbound QUIC transport (`node:quic`) is available in the current runtime.
 * Uses `process.getBuiltinModule` so bundlers (esbuild for Workers and Serverfull) never choke on
 * unimplemented `node:quic` imports.
 *
 * @returns True if native QUIC module is exposed by the runtime.
 */
export function supportsOutboundQuic(): boolean {
  if (!isNodeRuntime()) {
    return false;
  }
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') {
    return false;
  }
  return Boolean(getBuiltin('node:quic'));
}

/**
 * Checks whether native outbound HTTP/3 (`node:quic` with `QuicStream.prototype.sendHeaders`)
 * is supported by the current runtime (e.g. Bun >= 1.4.5 or Node.js built with QUIC + `--experimental-quic`).
 *
 * @returns True only when the runtime exposes both `node:quic` and nghttp3 header framing.
 */
export function supportsOutboundHttp3(): boolean {
  if (!isNodeRuntime()) {
    return false;
  }
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') {
    return false;
  }
  const quicMod = getBuiltin('node:quic') as
    | {
        connect?: unknown;
        QuicEndpoint?: unknown;
        QuicStream?: { prototype?: { sendHeaders?: unknown } };
      }
    | undefined;
  if (!quicMod || typeof quicMod.connect !== 'function' || typeof quicMod.QuicEndpoint !== 'function') {
    return false;
  }
  return typeof quicMod.QuicStream?.prototype?.sendHeaders === 'function';
}
