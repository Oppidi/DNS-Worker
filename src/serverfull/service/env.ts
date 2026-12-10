/**
 * @file env.ts
 * @description System privilege detection and execution path resolution for service runners.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { ServiceExecDetails } from './types';
import { isCompatibleBunVersion, probeRuntimeBinary, type RuntimeProbeResult } from '../commands/checkEnv';

export interface ServiceExecOptions {
  /** Override environment variables for deterministic testing. */
  env?: Record<string, string | undefined>;
  /** Override process.versions map for deterministic testing. */
  versions?: Record<string, string | undefined>;
  /** Override platform for deterministic testing. */
  platform?: NodeJS.Platform;
  /** Override current process.execPath for deterministic testing. */
  execPath?: string;
  /** Override resolved entry script path for deterministic testing. */
  scriptPath?: string;
  /** Override runtime probe for deterministic testing. */
  probeBinary?: (runtime: 'bun' | 'node') => RuntimeProbeResult | null;
  /** Override script existence check for deterministic testing. */
  scriptExists?: boolean;
}

/**
 * Checks whether the current process has Administrator privileges on Windows.
 *
 * @returns True if running as elevated Administrator.
 */
export function isWindowsAdmin(): boolean {
  try {
    execSync('net session', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether the current process has root privileges on Linux.
 *
 * @returns True if running with root UID.
 */
export function isLinuxRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

/**
 * Resolves an absolute executable path on Windows (`where.exe`) when given a bare command name,
 * so background services running under `NT AUTHORITY\SYSTEM` do not depend on a user-scoped `%PATH%`.
 */
function resolveWindowsCommandPath(commandOrPath: string): string {
  if (path.isAbsolute(commandOrPath) || /[\\/]/.test(commandOrPath)) {
    return commandOrPath;
  }
  try {
    const out = spawnSync('where.exe', [commandOrPath], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    if (out.status === 0 && out.stdout) {
      const firstLine = out.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && fs.existsSync(l));
      if (firstLine) return firstLine;
    }
  } catch {
    // Ignore and keep bare command
  }
  return commandOrPath;
}

/**
 * Resolves appropriate binary execution path, working directory, and user account.
 * Prefers compatible Bun (>= 1.4.0) when available unless `DNS_WORKER_RUNTIME=node`
 * or multi-worker clustering (`SERVERFULL_WORKERS > 1`) is explicitly configured.
 *
 * @param targetUser - Optional designated user to run the service as (e.g. 'root').
 * @param options - Optional environment/runtime overrides for testing.
 * @returns Service execution parameters.
 */
export function getServiceExecDetails(targetUser?: string, options: ServiceExecOptions = {}): ServiceExecDetails {
  const env = options.env ?? process.env;
  const versions = options.versions ?? (process.versions as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const currentExecPath = options.execPath ?? process.execPath;
  const scriptPath = options.scriptPath ?? (process.argv[1] ? path.resolve(process.argv[1]) : '');
  const hasScript = options.scriptExists ?? Boolean(scriptPath && fs.existsSync(scriptPath));
  const probe = options.probeBinary ?? probeRuntimeBinary;

  const user = targetUser || env.SERVERFULL_SERVICE_USER || env.SUDO_USER || env.USER || 'root';
  const homeDir = user === 'root'
    ? '/root'
    : (env.SUDO_USER && user === env.SUDO_USER)
      ? `/home/${env.SUDO_USER}`
      : (env.HOME || process.cwd());

  const currentBunVersion = versions.bun;
  const isCurrentBun = Boolean(currentBunVersion && isCompatibleBunVersion(currentBunVersion));
  const requestedRuntime = (env.DNS_WORKER_RUNTIME || env.SERVERFULL_RUNTIME || 'auto').toLowerCase().trim();
  const rawWorkers = (env.SERVERFULL_WORKERS || '').toLowerCase().trim();
  const explicitMultiWorker = rawWorkers !== '' && rawWorkers !== '1' && rawWorkers !== '0';

  const forceNode = requestedRuntime === 'node' || (requestedRuntime === 'auto' && explicitMultiWorker);
  const bunProbe = forceNode ? null : (isCurrentBun ? null : probe('bun'));
  const useBun = !forceNode && (isCurrentBun || Boolean(bunProbe?.compatible));

  let resolvedRuntimePath = currentExecPath;
  let execCmd = '';

  if (useBun) {
    const bunCandidate = isCurrentBun ? currentExecPath : (bunProbe?.executable || 'bun');
    if (platform === 'win32') {
      resolvedRuntimePath = isCurrentBun ? currentExecPath : resolveWindowsCommandPath(bunCandidate);
      execCmd = hasScript ? `"${resolvedRuntimePath}" "${scriptPath}"` : 'dns-worker';
    } else if (hasScript) {
      const safeScript = /\s/.test(scriptPath) ? `"${scriptPath}"` : scriptPath;
      const userBunBin = path.posix.join(homeDir, '.bun', 'bin', 'bun');
      const standardBins = new Set(['bun', '/usr/local/bin/bun', '/usr/bin/bun', '/bin/bun', userBunBin]);
      const bunCmd = isCurrentBun || standardBins.has(bunCandidate)
        ? 'bun'
        : (/\s/.test(bunCandidate) ? `"${bunCandidate}"` : bunCandidate);
      resolvedRuntimePath = isCurrentBun ? currentExecPath : bunCandidate;
      execCmd = `${bunCmd} ${safeScript}`;
    } else {
      resolvedRuntimePath = isCurrentBun ? currentExecPath : bunCandidate;
      execCmd = 'dns-worker';
    }
  } else {
    const nodeProbe = isCurrentBun ? probe('node') : null;
    const nodeCandidate = isCurrentBun ? (nodeProbe?.executable || 'node') : currentExecPath;
    if (platform === 'win32') {
      resolvedRuntimePath = isCurrentBun ? resolveWindowsCommandPath(nodeCandidate) : currentExecPath;
      execCmd = hasScript ? `"${resolvedRuntimePath}" --experimental-quic "${scriptPath}"` : 'dns-worker';
    } else if (hasScript) {
      const safeScript = /\s/.test(scriptPath) ? `"${scriptPath}"` : scriptPath;
      resolvedRuntimePath = nodeCandidate;
      // Emit bare `node` so systemd resolves via standard PATH without hardcoding NVM/versioned paths
      execCmd = `node --experimental-quic ${safeScript}`;
    } else {
      resolvedRuntimePath = nodeCandidate;
      execCmd = 'dns-worker';
    }
  }

  return {
    execCmd,
    nodePath: resolvedRuntimePath,
    scriptPath,
    workDir: platform === 'win32' ? process.cwd() : homeDir,
    user
  };
}
