/**
 * @file start-serverfull.ts
 * @description Launches DNS Worker Serverfull build preferring Bun (>= 1.4.0) when available,
 * and falling back to Node.js with QUIC + V8 optimization flags when Bun is unavailable,
 * outdated, multi-worker clustering is enabled, or `--runtime node` is explicitly requested.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MIN_BUN_MAJOR = 1;
const MIN_BUN_MINOR = 4;

interface BunProbeMatch {
  executable: string;
  version: string;
}

/**
 * Checks whether a Bun semver string meets the minimum requirement (>= 1.4.0 for node:sqlite).
 *
 * @param versionStr - Raw output from `bun --version`.
 * @returns True if version is >= 1.4.0.
 */
function isCompatibleBunVersion(versionStr: string): boolean {
  const cleaned = String(versionStr || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const parts = cleaned.split('.');
  const major = Number(parts[0]);
  const minor = Number(parts[1] ?? '0');
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > MIN_BUN_MAJOR || (major === MIN_BUN_MAJOR && minor >= MIN_BUN_MINOR);
}

/**
 * Extracts a CLI flag value supporting both `--flag val` and `--flag=val` forms.
 *
 * @param args - Argument list.
 * @param longName - Long flag name (e.g. `--runtime`).
 * @param shortName - Optional short flag alias (e.g. `-w`).
 * @returns Flag string value if present.
 */
function getFlagValue(args: string[], longName: string, shortName?: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === longName || (shortName && arg === shortName)) {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) return next;
    }
    if (arg.startsWith(`${longName}=`)) {
      return arg.slice(longName.length + 1);
    }
  }
  return undefined;
}

/**
 * Returns candidate `bun` executable names/paths, checking `PATH` first and standard
 * installation directories afterwards (useful under `sudo` or fresh shells).
 *
 * @returns Ordered candidate executable list.
 */
function getBunCandidates(): string[] {
  const exeName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates: string[] = ['bun'];
  const extraPaths: string[] = [];

  if (process.env.BUN_INSTALL) {
    extraPaths.push(path.join(process.env.BUN_INSTALL, 'bin', exeName));
  }
  const sudoUser = process.env.SUDO_USER;
  if (process.platform !== 'win32' && sudoUser && /^[a-zA-Z0-9._-]+$/.test(sudoUser)) {
    extraPaths.push(path.join('/home', sudoUser, '.bun', 'bin', 'bun'));
  }
  extraPaths.push(path.join(os.homedir(), '.bun', 'bin', exeName));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    extraPaths.push(path.join(process.env.LOCALAPPDATA, 'bun', 'bin', 'bun.exe'));
  } else if (process.platform !== 'win32') {
    extraPaths.push('/usr/local/bin/bun', '/opt/homebrew/bin/bun');
  }

  for (const p of extraPaths) {
    if (p && !candidates.includes(p) && fs.existsSync(p)) {
      candidates.push(p);
    }
  }
  return candidates;
}

/**
 * Probes the host environment for a compatible Bun executable.
 *
 * @returns Resolved Bun executable metadata, or null if absent/outdated.
 */
function probeBunBinary(): BunProbeMatch | null {
  for (const candidate of getBunCandidates()) {
    try {
      const res = spawnSync(candidate, ['--version'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (res.status === 0 && res.stdout) {
        const version = res.stdout.trim().replace(/^v/i, '');
        if (isCompatibleBunVersion(version)) {
          return { executable: candidate, version };
        }
      }
    } catch {
      // Candidate not executable
    }
  }
  return null;
}

/**
 * Entry point for launching `dist/serverfull.mjs` with Bun-first selection and Node.js fallback.
 */
function main(): void {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(scriptDir, '..');
  const entryPath = path.join(projectRoot, 'dist', 'serverfull.mjs');
  const args = process.argv.slice(2);

  const requestedRuntime = (
    getFlagValue(args, '--runtime') ||
    process.env.DNS_WORKER_RUNTIME ||
    process.env.SERVERFULL_RUNTIME ||
    'auto'
  ).toLowerCase().trim();

  const rawWorkers = (
    getFlagValue(args, '--workers', '-w') ||
    process.env.SERVERFULL_WORKERS ||
    ''
  ).toLowerCase().trim();
  const explicitMultiWorker = rawWorkers !== '' && rawWorkers !== '1' && rawWorkers !== '0';

  const forceNode = requestedRuntime === 'node' || (requestedRuntime === 'auto' && explicitMultiWorker);
  const bunProbe = forceNode ? null : probeBunBinary();

  let execBin = process.execPath;
  let spawnArgs: string[] = [
    '--experimental-quic',
    '--enable-source-maps',
    '--max-semi-space-size=64',
    '--turbo-fast-api-calls',
    entryPath,
    ...args,
  ];
  const childEnv: NodeJS.ProcessEnv = { ...process.env };

  if (bunProbe) {
    execBin = bunProbe.executable;
    spawnArgs = [entryPath, ...args];
    if (requestedRuntime === 'auto' || requestedRuntime === '') {
      console.info(`[Runtime] Auto-selected Bun v${bunProbe.version} (use --runtime node to force Node.js).`);
    }
  } else {
    childEnv.DNS_WORKER_SWITCHED_RUNTIME = '1';
  }

  const child = spawn(execBin, spawnArgs, {
    stdio: 'inherit',
    env: childEnv,
  });

  const forwardSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of forwardSignals) {
    process.on(sig, () => {
      try {
        if (!child.killed) child.kill(sig);
      } catch {
        // Ignore if child already exited
      }
    });
  }

  child.on('error', (err: Error) => {
    console.error(`[Serverfull Launcher] Failed to launch ${execBin}: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    if (signal) process.exit(128);
    else process.exit(code ?? 0);
  });
}

main();
