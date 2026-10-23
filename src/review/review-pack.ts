/**
 * Local review-package builder (plan §4).
 *
 * Contract, in the order the checks run:
 *   1. only explicitly selected files are considered (whitelist, never "zip the project");
 *   2. the memory root must live outside the packaging root, and is refused if inside;
 *   3. excluded patterns (.env, keys, memory dirs, .git, node_modules, ...) are hard errors;
 *   4. every included file is scanned for credential shapes and the pack aborts on a hit;
 *   5. the ZIP is re-opened after writing and its real entry list is verified;
 *   6. nothing is uploaded, ever — this module has no network code at all.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { SecurityError, ValidationError } from '../core/errors.ts';
import { isInside } from '../core/access-policy.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import { sha256 } from '../core/hash.ts';
import { createZip, listZipEntries } from './zip.ts';

export interface PackInput {
  projectRoot: string;
  outputDir: string;
  /** Files or directories, relative to projectRoot (or absolute inside it). */
  include: string[];
  /** Contents of REVIEW.md: what the reviewer should focus on. */
  reviewMarkdown: string;
  /** Actual test output. Kept verbatim. */
  testResults?: string;
  memoryRoot?: string;
  /** Escape hatch for a deliberate, manually reviewed hit (e.g. a test fixture). */
  allowSensitive?: boolean;
  now?: Date;
}

export interface PackFileResult {
  path: string;
  bytes: number;
  sha256: string;
  scan: 'clean' | 'flagged';
  findings: string[];
}

export interface PackResult {
  zipPath: string;
  sidecarPath: string;
  files: PackFileResult[];
  zipEntries: string[];
  totalBytes: number;
}

export interface ExcludeRule {
  reason: string;
  pattern: RegExp;
}

/** Default deny list. Explicitly not claimed to be sufficient on its own. */
export const EXCLUDE_RULES: readonly ExcludeRule[] = [
  { reason: 'env file', pattern: /(^|\/)\.env(\..*)?$/i },
  { reason: 'key material', pattern: /\.(pem|key|p12|pfx|kdbx|secret)$/i },
  { reason: 'vcs internals', pattern: /(^|\/)\.git(\/|$)/ },
  { reason: 'dependencies', pattern: /(^|\/)node_modules(\/|$)/ },
  { reason: 'memory directory', pattern: /(^|\/)(memories?|inbox|outbox|user_data|conversations)(\/|$)/i },
  { reason: 'memory directory', pattern: /(^|\/)AgentMemory(\/|$)/ },
  { reason: 'private directory', pattern: /(^|\/)(private|secrets)(\/|$)/i },
  { reason: 'credential-like name', pattern: /(^|\/)[^/]*(token|credential|passwd|password|cookie)[^/]*$/i },
  { reason: 'review output', pattern: /(^|\/)(review_outbox|\.artifacts)(\/|$)/ },
  { reason: 'archive', pattern: /\.zip$/i },
];

export const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'model-api-key', pattern: /\b(sk|sk-ant|sk-proj)-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'private-key-block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'hardcoded-secret', pattern: /(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["'][^"'\s]{12,}["']/i },
  { name: 'cookie-header', pattern: /cookie\s*:\s*\S{20,}/i },
];

export function exclusionReason(relPath: string): string | null {
  for (const rule of EXCLUDE_RULES) {
    if (rule.pattern.test(relPath)) return rule.reason;
  }
  return null;
}

export function scanText(text: string): string[] {
  const findings: string[] = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) findings.push(name);
  }
  return findings;
}

function normalizeRelative(input: string): string {
  return input.replace(/\\/g, '/').replace(/^\.\//, '');
}

function collectFiles(
  projectRoot: string,
  include: readonly string[],
  allowSensitive: boolean,
): string[] {
  const found = new Set<string>();

  const walk = (abs: string, explicit: boolean): void => {
    const info = statSync(abs);
    if (info.isDirectory()) {
      for (const child of readdirSync(abs)) walk(join(abs, child), false);
      return;
    }
    if (!info.isFile()) return;
    const rel = normalizeRelative(relative(projectRoot, abs));
    const reason = exclusionReason(rel);
    if (reason) {
      if (explicit && !allowSensitive) {
        throw new SecurityError(
          `${rel} matches the exclusion rule "${reason}"; rename it, or pass allowSensitive ` +
            'after reviewing the file by hand',
        );
      }
      return;
    }
    found.add(rel);
  };

  for (const raw of include) {
    const rel = normalizeRelative(raw);
    if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new ValidationError(`include path must be relative and must not traverse: ${raw}`);
    }
    const abs = resolve(projectRoot, rel);
    if (!isInside(projectRoot, abs)) {
      throw new SecurityError(`include path escapes the project root: ${raw}`);
    }
    if (!existsSync(abs)) throw new ValidationError(`include path does not exist: ${raw}`);
    walk(abs, true);
  }

  if (found.size === 0) throw new ValidationError('no files selected for the review package');
  return [...found].sort();
}

function nextSequence(outputDir: string, stamp: string): number {
  const names = existsSync(outputDir) ? readdirSync(outputDir) : [];
  const used = names
    .map((name) => new RegExp(`^review_package_${stamp}_(\\d{3})\\.zip$`).exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]));
  return used.length === 0 ? 1 : Math.max(...used) + 1;
}

function stampOf(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
}

export function buildReviewPack(input: PackInput): PackResult {
  const projectRoot = resolve(input.projectRoot);
  if (!existsSync(projectRoot)) {
    throw new ValidationError(`project root does not exist: ${projectRoot}`);
  }

  const memoryRoot = resolveMemoryRoot(input.memoryRoot);
  if (isInside(projectRoot, memoryRoot)) {
    throw new SecurityError(
      `memory root (${memoryRoot}) must live outside the packaging root (${projectRoot})`,
    );
  }

  const outputDir = resolve(input.outputDir);
  if (isInside(memoryRoot, outputDir)) {
    throw new SecurityError('review packages must not be written into the memory root');
  }

  const now = input.now ?? new Date();
  const relPaths = collectFiles(projectRoot, input.include, input.allowSensitive === true);

  const files: PackFileResult[] = [];
  const contents = new Map<string, Buffer>();

  for (const rel of relPaths) {
    const abs = join(projectRoot, rel);
    if (isInside(memoryRoot, abs)) {
      throw new SecurityError(`file is inside the memory root and cannot be packed: ${rel}`);
    }
    const data = readFileSync(abs);
    const findings = scanText(data.toString('utf8'));
    files.push({
      path: rel,
      bytes: data.length,
      sha256: sha256(data),
      scan: findings.length === 0 ? 'clean' : 'flagged',
      findings,
    });
    contents.set(rel, data);
  }

  const flagged = files.filter((file) => file.scan === 'flagged');
  if (flagged.length > 0 && input.allowSensitive !== true) {
    const detail = flagged.map((file) => `${file.path} [${file.findings.join(', ')}]`).join('; ');
    throw new SecurityError(
      `secret scan failed for ${flagged.length} file(s): ${detail}. ` +
        'Remove the content, or pass allowSensitive after a manual review.',
    );
  }

  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);

  const manifest = {
    generated_at: now.toISOString(),
    project: basename(projectRoot),
    memory_root: memoryRoot,
    note: 'zip_entries 只记录在旁车文件中；本文件在包内。',
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      scan: file.scan,
      findings: file.findings,
    })),
    totals: { files: files.length, bytes: totalBytes, flagged: flagged.length },
  };

  const reviewDoc = [
    '# 代码审查请求',
    '',
    `- 生成时间：${now.toISOString()}`,
    `- 项目：${basename(projectRoot)}`,
    `- 文件数：${files.length}`,
    `- 总字节：${totalBytes}`,
    '- 记忆根目录：未打包（已在打包器中排除）',
    '',
    '---',
    '',
    input.reviewMarkdown.trim(),
    '',
  ].join('\n');

  const testDoc = input.testResults?.trim()
    ? input.testResults.trim()
    : '（本次未提供测试结果）';

  const entries = [
    ...files.map((file) => ({ name: `changed_files/${file.path}`, data: contents.get(file.path)! })),
    { name: 'REVIEW.md', data: Buffer.from(reviewDoc, 'utf8') },
    { name: 'test_results.txt', data: Buffer.from(testDoc, 'utf8') },
    { name: 'MANIFEST.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
  ];

  mkdirSync(outputDir, { recursive: true });
  const stamp = stampOf(now);
  const sequence = nextSequence(outputDir, stamp);
  const zipName = `review_package_${stamp}_${String(sequence).padStart(3, '0')}.zip`;
  const zipPath = join(outputDir, zipName);

  writeFileSync(zipPath, createZip(entries, now));

  // Post-write verification against the real archive, not against our intent.
  const zipEntries = listZipEntries(readFileSync(zipPath));
  const expected = entries.map((entry) => entry.name).sort();
  if (zipEntries.length !== expected.length || [...zipEntries].sort().join('|') !== expected.join('|')) {
    throw new SecurityError('zip entry list does not match the intended file list');
  }
  for (const entry of zipEntries) {
    const reason = exclusionReason(entry.replace(/^changed_files\//, ''));
    if (reason) {
      throw new SecurityError(`excluded file leaked into the package: ${entry} (${reason})`);
    }
  }

  const sidecarPath = zipPath.replace(/\.zip$/, '.manifest.json');
  writeFileSync(
    sidecarPath,
    `${JSON.stringify(
      { ...manifest, zip: zipName, zip_entries: zipEntries, verified_at: new Date().toISOString() },
      null,
      2,
    )}\n`,
    { encoding: 'utf8' },
  );

  return { zipPath, sidecarPath, files, zipEntries, totalBytes };
}
