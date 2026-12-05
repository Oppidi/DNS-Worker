import type * as TlsTypes from 'node:tls';

/**
 * Preferred TLS 1.3 key exchange group order prioritizing hybrid post-quantum
 * X25519MLKEM768 with graceful fallback to standard classical ECDHE curves.
 */
export const PQC_PREFERRED_TLS_GROUPS = 'X25519MLKEM768:X25519:prime256v1:secp384r1';

/** Fallback TLS curve setting for runtimes running older OpenSSL builds (< 3.5). */
export const FALLBACK_TLS_GROUPS = 'auto';

let cachedPreferredEcdhCurve: string | null = null;
let cachedPqcTlsSupported: boolean | null = null;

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
 * Probes OpenSSL/TLS group support once per process and returns the highest-priority
 * `ecdhCurve` string supported by the runtime (`X25519MLKEM768` first when available).
 *
 * @param tlsModule - Loaded `node:tls` module instance.
 * @returns Preferred `ecdhCurve` configuration string.
 */
export function resolvePreferredTlsEcdhCurveSync(tlsModule: typeof TlsTypes): string {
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
 * Asynchronously resolves the preferred PQC-first TLS `ecdhCurve` string in Node.js.
 * Returns `'auto'` in non-Node runtimes such as Cloudflare Workers.
 *
 * @returns Preferred `ecdhCurve` string.
 */
export async function resolvePreferredTlsEcdhCurve(): Promise<string> {
  if (!isNodeRuntime()) {
    return FALLBACK_TLS_GROUPS;
  }

  const tlsModule = await import('node:tls');
  return resolvePreferredTlsEcdhCurveSync(tlsModule);
}

/**
 * Applies the PQC-first key exchange policy as the Node.js process default (`tls.DEFAULT_ECDH_CURVE`)
 * so built-in `fetch()`, `https`, `http2`, and `tls` connections prefer X25519MLKEM768.
 *
 * @returns Resolved `ecdhCurve` policy applied to the runtime.
 */
export async function applyDefaultNodePqcTlsPolicy(): Promise<string> {
  if (!isNodeRuntime()) {
    return FALLBACK_TLS_GROUPS;
  }

  const tlsModule = await import('node:tls');
  const preferred = resolvePreferredTlsEcdhCurveSync(tlsModule);

  try {
    const targetTls = (tlsModule as typeof TlsTypes & { default?: typeof TlsTypes }).default ?? tlsModule;
    if (preferred !== FALLBACK_TLS_GROUPS && targetTls.DEFAULT_ECDH_CURVE !== preferred) {
      (targetTls as { DEFAULT_ECDH_CURVE: string }).DEFAULT_ECDH_CURVE = preferred;
    }
  } catch {
    // Ignore if runtime freezes tls.DEFAULT_ECDH_CURVE; callers still pass ecdhCurve explicitly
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
