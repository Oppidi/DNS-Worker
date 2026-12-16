/**
 * @file configCmd.ts
 * @description Subcommand handler for `dns-worker config` (show, path, template, init, sync, edit).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  getDefaultDbPath,
  getDefaultConfigFilePath,
  loadEnvFiles,
  getLoadedEnvFiles,
  getServerfullConfig
} from '../config';
import {
  DEFAULT_ENV_SERVERFULL_TEMPLATE,
  syncMissingEnvFields,
  writeDefaultConfigFile
} from '../defaults';
import {
  formatBanner,
  formatDiagnostic,
  formatKeyValueSection,
  formatTip
} from '../format';

/**
 * Validates that user-supplied configuration file path contains only safe characters.
 *
 * @param input - Path string to inspect.
 * @returns True if path string contains only alphanumeric and safe filesystem characters.
 */
export function isSafeConfigPathArg(input: string): boolean {
  return /^[a-zA-Z0-9._\-\/\\ :]+$/.test(input);
}

/**
 * Splits a `$VISUAL` / `$EDITOR` string into executable and initial arguments without spawning a shell.
 */
export function parseEditorCommand(rawEditor: string): { cmd: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (const ch of rawEditor.trim()) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }

  return {
    cmd: tokens[0] || (process.platform === 'win32' ? 'notepad.exe' : 'vi'),
    args: tokens.slice(1),
  };
}

/**
 * Resolves the user's preferred text editor command and arguments (`$VISUAL`, `$EDITOR`, or OS default).
 */
export function resolveDefaultEditor(): { cmd: string; args: string[] } {
  const configured = (process.env.VISUAL || process.env.EDITOR || '').trim();
  if (configured) {
    return parseEditorCommand(configured);
  }

  if (process.platform === 'win32') {
    return { cmd: 'notepad.exe', args: [] };
  }

  for (const candidate of ['nano', 'vim', 'vi']) {
    try {
      const check = spawnSync('which', [candidate], { stdio: 'ignore' });
      if (check.status === 0) {
        return { cmd: candidate, args: [] };
      }
    } catch {
      // Ignore lookup failures
    }
  }
  return { cmd: 'vi', args: [] };
}

/**
 * Resolves the active Loaded Config File path (ensuring initialization/sync runs first),
 * returning an optional explicit path when supplied on the CLI.
 */
function resolveTargetConfigFile(targetArg?: string): string {
  if (targetArg && !targetArg.startsWith('-')) {
    if (!isSafeConfigPathArg(targetArg)) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Invalid Configuration Path',
        message: 'The provided config path contains unsupported characters.',
        solutions: [
          'Use a normal filesystem path containing letters, numbers, spaces, ".", "_", "-", "/", "\\", or ":" only.',
          'Avoid shell metacharacters and control characters in path arguments.'
        ]
      }));
      process.exit(1);
    }
    return path.resolve(targetArg);
  }

  const loaded = loadEnvFiles();
  return loaded[0] || getDefaultConfigFilePath();
}

/**
 * Handles `dns-worker config` subcommands (show, path, template, init, sync, edit).
 *
 * @param subAction - Subcommand action name.
 * @param targetArg - Optional path or flag argument.
 */
export function handleConfigCommand(subAction: string, targetArg?: string): void {
  if (subAction === 'path') {
    const loaded = loadEnvFiles();
    console.log(loaded[0] || getDefaultConfigFilePath());
    return;
  }

  if (subAction === 'template') {
    process.stdout.write(DEFAULT_ENV_SERVERFULL_TEMPLATE);
    return;
  }

  if (subAction === 'init') {
    const isForce = process.argv.includes('--force') || targetArg === '--force';
    if (targetArg && targetArg !== '--force' && !isSafeConfigPathArg(targetArg)) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Invalid Configuration Path',
        message: 'The provided config path contains unsupported characters.',
        solutions: [
          'Use a normal filesystem path containing letters, numbers, spaces, ".", "_", "-", "/", "\\", or ":" only.',
          'Avoid shell metacharacters and control characters in path arguments.'
        ]
      }));
      process.exit(1);
    }
    const effectivePath = (targetArg && targetArg !== '--force') ? path.resolve(targetArg) : getDefaultConfigFilePath();
    const result = writeDefaultConfigFile(effectivePath, isForce);
    if (result.created) {
      console.log(formatDiagnostic({
        level: 'success',
        title: isForce ? 'Configuration File Overwritten' : 'Configuration File Initialized',
        message: `Successfully wrote default .env configuration template to: ${result.path}`,
        solutions: [
          'Run \'dns-worker config edit\' to customize ports, TLS paths, and DNS settings.',
          "Run 'dns-worker status' to verify loaded configuration."
        ]
      }));
    } else {
      console.log(formatDiagnostic({
        level: 'warning',
        title: 'Configuration File Already Exists (Untouched)',
        message: `An existing configuration file was detected and preserved at: ${result.path}`,
        solutions: [
          'Your existing settings and secrets remain completely intact.',
          'Run \'dns-worker config edit\' to edit the active configuration file.',
          'Run \'dns-worker config sync\' to append any newly added template fields.',
          "To view the full template, run: dns-worker config template",
          "To force overwrite with the latest default template, run: dns-worker config init --force"
        ]
      }));
    }
    return;
  }

  if (subAction === 'sync') {
    const isDryRun = process.argv.includes('--dry-run') || targetArg === '--dry-run';
    const targetPath = resolveTargetConfigFile(targetArg);
    if (path.basename(targetPath) === '.env.serverfull') {
      console.error(formatDiagnostic({
        level: 'warning',
        title: 'Read-Only Package Template Active',
        message: `Currently using fallback template (${targetPath}) because no writable .env configuration file exists yet.`,
        solutions: [
          process.platform === 'win32'
            ? "Run 'dns-worker config init' in an Administrator terminal to create a persistent .env file."
            : "Run 'sudo dns-worker config init' to initialize /etc/dns-worker/.env."
        ]
      }));
      process.exit(1);
    }

    const syncRes = syncMissingEnvFields(targetPath, { dryRun: isDryRun });
    if (!syncRes.exists) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Configuration File Not Found',
        message: `No configuration file exists at: ${syncRes.path}`,
        solutions: ["Run 'dns-worker config init' first to generate the initial .env file."]
      }));
      process.exit(1);
    }
    if (syncRes.skippedReadOnly) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Configuration File Not Writable',
        message: `Permission denied when updating ${syncRes.path}.`,
        solutions: [
          process.platform === 'win32'
            ? "Run 'dns-worker config sync' inside an elevated Administrator terminal."
            : "Run 'sudo dns-worker config sync' to append missing template fields."
        ]
      }));
      process.exit(1);
    }

    if (syncRes.addedKeys.length === 0) {
      console.log(formatDiagnostic({
        level: 'success',
        title: 'Configuration Up To Date',
        message: `All template environment fields are already present in: ${syncRes.path}`
      }));
    } else {
      console.log(formatDiagnostic({
        level: 'success',
        title: isDryRun ? 'Missing Configuration Fields Detected (Dry Run)' : 'Configuration Fields Synchronized',
        message: `${isDryRun ? 'Would append' : 'Appended'} ${syncRes.addedKeys.length} missing field(s) to ${syncRes.path}:\n  ${syncRes.addedKeys.join(', ')}`,
        solutions: isDryRun
          ? ["Run 'dns-worker config sync' without --dry-run to apply additions."]
          : ["Run 'dns-worker config edit' to review or customize the newly added options."]
      }));
    }
    return;
  }

  if (subAction === 'edit') {
    const targetPath = resolveTargetConfigFile(targetArg);
    if (path.basename(targetPath) === '.env.serverfull') {
      console.error(formatDiagnostic({
        level: 'warning',
        title: 'No Persistent Configuration File Active',
        message: `Active source is the fallback package template (${targetPath}), which should not be edited directly.`,
        solutions: [
          process.platform === 'win32'
            ? "Run 'dns-worker config init' in an Administrator terminal, then run 'dns-worker config edit'."
            : "Run 'sudo dns-worker config init && sudo dns-worker config edit' to create and edit /etc/dns-worker/.env."
        ]
      }));
      process.exit(1);
    }

    if (!fs.existsSync(targetPath)) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Configuration File Not Found',
        message: `Target configuration file does not exist: ${targetPath}`,
        solutions: ["Run 'dns-worker config init' first to create it."]
      }));
      process.exit(1);
    }

    try {
      fs.accessSync(targetPath, fs.constants.W_OK);
    } catch {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Configuration File Permission Denied',
        message: `Current user cannot write to ${targetPath}.`,
        solutions: [
          process.platform === 'win32'
            ? "Run 'dns-worker config edit' in an elevated Administrator terminal."
            : "Run 'sudo dns-worker config edit' to open with elevated privileges."
        ]
      }));
      process.exit(1);
    }

    const { cmd, args } = resolveDefaultEditor();
    console.log(`[Config] Opening ${targetPath} with "${cmd}"...`);
    const result = spawnSync(cmd, [...args, targetPath], { stdio: 'inherit' });

    if (result.error) {
      console.error(formatDiagnostic({
        level: 'error',
        title: 'Failed to Launch Editor',
        message: `Could not start editor "${cmd}": ${result.error.message}`,
        solutions: [
          'Set the EDITOR or VISUAL environment variable (e.g. EDITOR=nano or EDITOR=vim) and retry.',
          `Or manually edit: ${targetPath}`
        ]
      }));
      process.exit(1);
    }

    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }

    console.log(formatTip([
      `Finished editing: ${targetPath}`,
      process.platform === 'win32'
        ? "Run 'dns-worker service restart' (if running as a service) or restart the process to apply changes."
        : "Run 'sudo dns-worker service restart' (if running as a systemd service) or restart the process to apply changes."
    ]));
    return;
  }

  // Default: 'show'
  loadEnvFiles();
  const loaded = getLoadedEnvFiles();
  const loadedConfigText = loaded.length > 0 ? loaded.join(', ') : 'None (Using built-in presets & defaults)';

  const { config: resolvedConfig } = getServerfullConfig();
  let loadedDataText: string;
  if (resolvedConfig.databaseService === 'Turso') {
    loadedDataText = resolvedConfig.tursoDatabaseUrl
      ? `Turso (${resolvedConfig.tursoDatabaseUrl})`
      : 'None (Turso configured without URL)';
  } else {
    loadedDataText = fs.existsSync(resolvedConfig.dbPath)
      ? resolvedConfig.dbPath
      : `None (Not initialized yet: ${resolvedConfig.dbPath})`;
  }

  const banner = formatBanner({
    title: 'DNS Worker Configuration Summary',
    borderChar: '=',
    bullet: '• '
  });

  const section = formatKeyValueSection({
    title: '\nActive Configuration Paths:',
    items: [
      { label: 'Default Data Path', value: getDefaultDbPath() },
      { label: 'Loaded Data Files', value: loadedDataText },
      { label: 'Default Config Path', value: getDefaultConfigFilePath() },
      { label: 'Loaded Config Files', value: loadedConfigText }
    ]
  });

  const tip = formatTip([
    "To edit the active configuration file: dns-worker config edit",
    "To append missing template fields: dns-worker config sync",
    "To generate a clean .env template file: dns-worker config init",
    "To print the configuration file path: dns-worker config path",
    "To view the raw template: dns-worker config template"
  ]);

  console.log([banner, section, tip].join('\n'));
}
