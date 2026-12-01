/**
 * @file defaults.ts
 * @description Single-source-of-truth persistent Serverfull `.env` template loader and file initializer.
 * Reads `.env.serverfull` from the package root rather than duplicating template strings in source code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

let cachedEnvTemplate: string | null = null;

/**
 * Resolves the canonical `.env.serverfull` template file path from the package root or CWD.
 * Kept self-contained without importing `./paths` to avoid module initialization cycles.
 */
export function resolveServerfullEnvTemplatePath(): string {
  const candidates: string[] = [];
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.join(currentDir, '.env.serverfull'),
      path.resolve(currentDir, '..', '.env.serverfull'),
      path.resolve(currentDir, '../..', '.env.serverfull')
    );
  } catch {
    // Fallback to CWD when import.meta.url is unavailable
  }
  candidates.push(path.join(process.cwd(), '.env.serverfull'));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate paths
    }
  }
  return candidates[0];
}

/**
 * Loads and caches the canonical `.env.serverfull` configuration template.
 *
 * @throws Error if `.env.serverfull` cannot be located at package root or working directory.
 */
export function getDefaultEnvServerfullTemplate(): string {
  if (cachedEnvTemplate !== null) {
    return cachedEnvTemplate;
  }
  const templatePath = resolveServerfullEnvTemplatePath();
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Canonical configuration template ".env.serverfull" was not found (checked: ${templatePath})`);
  }
  cachedEnvTemplate = fs.readFileSync(templatePath, 'utf-8');
  return cachedEnvTemplate;
}

/**
 * Canonical `.env.serverfull` configuration template loaded from disk (single source of truth).
 */
export const DEFAULT_ENV_SERVERFULL_TEMPLATE: string = getDefaultEnvServerfullTemplate();

export interface EnvTemplateBlock {
  key: string;
  commentedOut: boolean;
  rawBlock: string;
}

export interface EnvSyncOptions {
  dryRun?: boolean;
  templateContent?: string;
}

export interface EnvSyncResult {
  path: string;
  exists: boolean;
  addedKeys: string[];
  skippedReadOnly?: boolean;
  dryRun?: boolean;
}

const ACTIVE_ENV_KEY_REGEX = /^([A-Z][A-Za-z0-9_]*)=/;
const COMMENTED_ENV_KEY_REGEX = /^#\s*([A-Z][A-Za-z0-9_]*)=/;
const SECTION_BANNER_LINE_REGEX = /^#\s*[=-]{4,}\s*$/;

/**
 * Checks whether a trimmed `.env` assignment line begins a multi-line `"""..."""` value block
 * that remains open onto subsequent lines.
 */
function opensMultilineBlock(assignmentLine: string, isCommented: boolean): boolean {
  const withoutHash = isCommented ? assignmentLine.replace(/^#\s*/, '') : assignmentLine;
  const eqIdx = withoutHash.indexOf('=');
  if (eqIdx === -1) return false;
  const rhs = withoutHash.slice(eqIdx + 1).trimStart();
  if (!rhs.startsWith('"""')) return false;
  return rhs.slice(3).indexOf('"""') === -1;
}

/**
 * Parses `.env.serverfull` template text into discrete per-variable configuration blocks.
 * Each block preserves explanatory comment lines directly above the active or commented `KEY=...`
 * assignment as well as multi-line `"""..."""` payloads, while discarding section banners.
 */
export function parseEnvTemplateBlocks(content: string): EnvTemplateBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: EnvTemplateBlock[] = [];
  let pendingComments: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      pendingComments = [];
      continue;
    }

    if (SECTION_BANNER_LINE_REGEX.test(trimmed)) {
      pendingComments = [];
      continue;
    }

    const commentedMatch = COMMENTED_ENV_KEY_REGEX.exec(trimmed);
    const activeMatch = !commentedMatch ? ACTIVE_ENV_KEY_REGEX.exec(trimmed) : null;
    const match = commentedMatch || activeMatch;

    if (!match) {
      if (trimmed.startsWith('#')) {
        pendingComments.push(line);
      }
      continue;
    }

    const key = match[1];
    const commentedOut = Boolean(commentedMatch);
    const blockLines = [...pendingComments, line];
    pendingComments = [];

    if (opensMultilineBlock(trimmed, commentedOut)) {
      while (i + 1 < lines.length) {
        i++;
        const nextLine = lines[i];
        blockLines.push(nextLine);
        if (nextLine.includes('"""')) {
          break;
        }
      }
    }

    blocks.push({
      key,
      commentedOut,
      rawBlock: blockLines.join('\n'),
    });
  }

  return blocks;
}

/**
 * Extracts all environment variable names defined or explicitly commented out (`# KEY=...`)
 * in an existing `.env` file, skipping lines inside multi-line `"""..."""` blocks.
 */
export function extractDefinedEnvKeys(content: string): Set<string> {
  const keys = new Set<string>();
  const lines = content.split(/\r?\n/);
  let inMultiline = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (inMultiline) {
      if (trimmed.includes('"""')) {
        inMultiline = false;
      }
      continue;
    }

    if (!trimmed) continue;

    const commentedMatch = COMMENTED_ENV_KEY_REGEX.exec(trimmed);
    const activeMatch = !commentedMatch ? ACTIVE_ENV_KEY_REGEX.exec(trimmed) : null;
    const match = commentedMatch || activeMatch;
    if (!match) continue;

    keys.add(match[1]);
    if (opensMultilineBlock(trimmed, Boolean(commentedMatch))) {
      inMultiline = true;
    }
  }

  return keys;
}

/**
 * Appends configuration blocks from `.env.serverfull` that are missing (neither active nor
 * `# KEY=` commented) in `targetPath`, preserving all existing settings and comments untouched.
 */
export function syncMissingEnvFields(targetPath: string, options: EnvSyncOptions = {}): EnvSyncResult {
  if (!fs.existsSync(targetPath)) {
    return { path: targetPath, exists: false, addedKeys: [] };
  }

  let existingContent: string;
  try {
    existingContent = fs.readFileSync(targetPath, 'utf-8');
  } catch {
    return { path: targetPath, exists: true, addedKeys: [], skippedReadOnly: true };
  }

  const templateContent = options.templateContent ?? getDefaultEnvServerfullTemplate();
  const templateBlocks = parseEnvTemplateBlocks(templateContent);
  const existingKeys = extractDefinedEnvKeys(existingContent);

  const seenNewKeys = new Set<string>();
  const missingBlocks: EnvTemplateBlock[] = [];
  for (const block of templateBlocks) {
    if (!existingKeys.has(block.key) && !seenNewKeys.has(block.key)) {
      seenNewKeys.add(block.key);
      missingBlocks.push(block);
    }
  }

  if (missingBlocks.length === 0) {
    return { path: targetPath, exists: true, addedKeys: [] };
  }

  const addedKeys = missingBlocks.map((b) => b.key);
  if (options.dryRun) {
    return { path: targetPath, exists: true, addedKeys, dryRun: true };
  }

  const separator = existingContent.length === 0
    ? ''
    : existingContent.endsWith('\n\n')
      ? ''
      : existingContent.endsWith('\n')
        ? '\n'
        : '\n\n';
  const sectionHeader = '# --- Auto-synced missing configuration fields from .env.serverfull ---\n';
  const appendedText = `${separator}${sectionHeader}${missingBlocks.map((b) => b.rawBlock).join('\n\n')}\n`;

  try {
    fs.writeFileSync(targetPath, existingContent + appendedText, { encoding: 'utf-8', mode: 0o600 });
    if (process.platform === 'linux' && process.env.SUDO_USER && process.env.SUDO_USER !== 'root') {
      const sudoUser = process.env.SUDO_USER.trim();
      if (/^[a-zA-Z0-9._-]+$/.test(sudoUser)) {
        try {
          execFileSync('chown', [sudoUser, targetPath]);
        } catch {}
      }
    }
    return { path: targetPath, exists: true, addedKeys };
  } catch {
    return { path: targetPath, exists: true, addedKeys: [], skippedReadOnly: true };
  }
}

/**
 * Initializes or seeds a persistent configuration file from the canonical `.env.serverfull` template.
 *
 * @param targetPath - Absolute or relative file path to write.
 * @param force - If true, overwrite existing file.
 * @returns Object indicating whether the file was created and its path.
 */
export function writeDefaultConfigFile(targetPath: string, force: boolean = false): { created: boolean; path: string } {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  }

  if (fs.existsSync(targetPath) && !force) {
    return { created: false, path: targetPath };
  }

  const content = getDefaultEnvServerfullTemplate();
  fs.writeFileSync(targetPath, content, { encoding: 'utf-8', mode: 0o644 });
  if (process.platform === 'linux' && process.env.SUDO_USER && process.env.SUDO_USER !== 'root') {
    const sudoUser = process.env.SUDO_USER.trim();
    if (/^[a-zA-Z0-9._-]+$/.test(sudoUser)) {
      try {
        execFileSync('chown', [sudoUser, targetPath]);
      } catch {}
    }
  }
  return { created: true, path: targetPath };
}
