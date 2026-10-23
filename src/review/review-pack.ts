/**
 * Local review-package builder (plan §4).
 *
 * Contract, in the order the checks run:
 *   1. only explicitly selected files are considered (whitelist, never "zip the project");
 *   2. symlinks / junctions are refused — a link inside the project can point at the
 *      memory root, so lexical containment alone is not evidence of containment;
 *   3. real paths are resolved for project root, memory root, output dir and every
 *      selected file, and each is re-verified immediately before it is read;
 *   4. excluded patterns (.env, keys, memory dirs, .git, node_modules, ...) are hard errors;
 *   5. file contents, REVIEW.md and test_results.txt are all scanned for credential
 *      shapes; a hit aborts before any ZIP is written;
 *   6. sizes are bounded, so a mistake cannot turn into a multi-gigabyte archive;
 *   7. the ZIP is re-opened after writing and its real entry list is verified;
 *   8. nothing is uploaded, ever — this module has no network code at all.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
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

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_REVIEW_BYTES = 64 * 1024;
export const MAX_TEST_RESULTS_BYTES = 256 * 1024;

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

function realPathOf(path: string): string {
  return realpathSync.native(path);
}

/** Windows paths are case-insensitive; POSIX paths are not. */
function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Refuse anything that is a symlink or junction, prove the real target is still
 * where the lexical path claims, and refuse multiply-linked files.
 *
 * The hard-link case matters: `lstat` reports a hard link as a plain regular
 * file, `realpath` returns the same path, and the path is inside the project —
 * yet its content is a file stored outside. `nlink > 1` is the only local tell,
 * so a review package accepts only singly-linked regular files.
 */
function assertNoLink(abs: string, label: string): void {
  const stat = lstatSync(abs);
  if (stat.isSymbolicLink()) {
    throw new SecurityError(`${label} is a symlink or junction; refusing to follow it: ${abs}`);
  }
  if (stat.isFile() && stat.nlink > 1) {
    throw new SecurityError(
      `${label} has ${stat.nlink} hard links; refusing to pack a file that may alias ` +
        `content outside the project: ${abs}`,
    );
  }
  const real = realPathOf(abs);
  if (!samePath(real, abs)) {
    throw new SecurityError(`${label} resolves through a link to ${real}; refusing to pack it`);
  }
}

function assertInside(real: string, rootReal: string, label: string): void {
  if (!isInside(rootReal, real)) {
    throw new SecurityError(`${label} is outside ${rootReal}: ${real}`);
  }
}

interface Collected {
  rel: string;
  abs: string;
}

function collectFiles(
  projectReal: string,
  memoryReal: string,
  include: readonly string[],
): Collected[] {
  const found = new Map<string, string>();

  const walk = (abs: string, explicit: boolean): void => {
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new SecurityError(
        `${explicit ? 'include path' : 'entry'} is a symlink or junction; refusing to follow it: ${abs}`,
      );
    }

    if (stat.isDirectory()) {
      for (const child of readdirSync(abs)) walk(join(abs, child), false);
      return;
    }
    if (!stat.isFile()) return;

    assertNoLink(abs, explicit ? 'include path' : 'entry');
    const real = realPathOf(abs);
    assertInside(real, projectReal, 'file');
    if (isInside(memoryReal, real)) {
      throw new SecurityError(`file resolves inside the memory root: ${real}`);
    }

    const rel = normalizeRelative(relative(projectReal, real));
    const reason = exclusionReason(rel);
    if (reason) {
      if (explicit) {
        throw new SecurityError(
          `${rel} matches the exclusion rule "${reason}"; excluded names cannot be packed, ` +
            'rename the file or move the content',
        );
      }
      return;
    }
    found.set(rel, real);
  };

  for (const raw of include) {
    const rel = normalizeRelative(raw);
    if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new ValidationError(`include path must be relative and must not traverse: ${raw}`);
    }
    const abs = resolve(projectReal, rel);
    if (!existsSync(abs)) throw new ValidationError(`include path does not exist: ${raw}`);
    walk(abs, true);
  }

  if (found.size === 0) throw new ValidationError('no files selected for the review package');
  return [...found.entries()].map(([rel, abs]) => ({ rel, abs })).sort((a, b) => a.rel.localeCompare(b.rel));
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

function assertSize(bytes: number, limit: number, label: string): void {
  if (bytes > limit) {
    throw new ValidationError(`${label} is ${bytes} bytes, above the ${limit}-byte limit`);
  }
}

export function buildReviewPack(input: PackInput): PackResult {
  const projectRoot = resolve(input.projectRoot);
  if (!existsSync(projectRoot)) {
    throw new ValidationError(`project root does not exist: ${projectRoot}`);
  }
  const projectReal = realPathOf(projectRoot);

  const memoryRoot = resolveMemoryRoot(input.memoryRoot);
  const memoryReal = existsSync(memoryRoot) ? realPathOf(memoryRoot) : memoryRoot;
  if (isInside(projectReal, memoryReal)) {
    throw new SecurityError(
      'the memory root is inside the packaging root; move it outside the project',
    );
  }

  const outputDir = resolve(input.outputDir);
  if (isInside(memoryReal, outputDir)) {
    throw new SecurityError('review packages must not be written into the memory root');
  }

  const now = input.now ?? new Date();

  const reviewBytes = Buffer.byteLength(input.reviewMarkdown, 'utf8');
  assertSize(reviewBytes, MAX_REVIEW_BYTES, 'REVIEW.md');
  const testDocRaw = input.testResults?.trim() ? input.testResults.trim() : '（本次未提供测试结果）';
  const testBytes = Buffer.byteLength(testDocRaw, 'utf8');
  assertSize(testBytes, MAX_TEST_RESULTS_BYTES, 'test_results.txt');

  const collected = collectFiles(projectReal, memoryReal, input.include);

  const files: PackFileResult[] = [];
  const contents = new Map<string, Buffer>();
  let totalBytes = 0;

  for (const item of collected) {
    // Re-verify right before reading: a path that passed collection may have
    // been swapped for a link in between.
    assertNoLink(item.abs, item.rel);
    const real = realPathOf(item.abs);
    assertInside(real, projectReal, item.rel);
    if (isInside(memoryReal, real)) {
      throw new SecurityError(`file resolves inside the memory root: ${item.rel}`);
    }

    const data = readFileSync(real);
    assertSize(data.length, MAX_FILE_BYTES, item.rel);
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new ValidationError(`package exceeds the ${MAX_TOTAL_BYTES}-byte total limit`);
    }

    const findings = scanText(data.toString('utf8'));
    files.push({
      path: item.rel,
      bytes: data.length,
      sha256: sha256(data),
      scan: findings.length === 0 ? 'clean' : 'flagged',
      findings,
    });
    contents.set(item.rel, data);
  }

  // REVIEW.md and test_results.txt leave the machine just like source files do,
  // so they go through the same scanner instead of being trusted by construction.
  const reviewFindings = scanText(input.reviewMarkdown);
  const testFindings = scanText(testDocRaw);

  const flagged =
    files.filter((file) => file.scan === 'flagged').length +
    (reviewFindings.length > 0 ? 1 : 0) +
    (testFindings.length > 0 ? 1 : 0);

  if (flagged > 0 && input.allowSensitive !== true) {
    const detail: string[] = [];
    for (const file of files.filter((entry) => entry.scan === 'flagged')) {
      detail.push(`${file.path} [${file.findings.join(', ')}]`);
    }
    if (reviewFindings.length > 0) detail.push(`REVIEW.md [${reviewFindings.join(', ')}]`);
    if (testFindings.length > 0) detail.push(`test_results.txt [${testFindings.join(', ')}]`);
    throw new SecurityError(
      `secret scan failed for ${detail.length} item(s): ${detail.join('; ')}. ` +
        'Remove the content, or pass allowSensitive after a manual review.',
    );
  }

  const manifest = {
    generated_at: now.toISOString(),
    project: basename(projectReal),
    // Deliberately no absolute paths: the manifest is sent to a reviewer and the
    // local machine layout (user name, drive, directory names) is not their business.
    memory_root_excluded: true,
    memory_root_is_outside_project: true,
    note: 'zip_entries 只记录在旁车文件中；本文件在包内。',
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      scan: file.scan,
      findings: file.findings,
    })),
    totals: { files: files.length, bytes: totalBytes, flagged },
  };

  const reviewDoc = [
    '# 代码审查请求',
    '',
    `- 生成时间：${now.toISOString()}`,
    `- 项目：${basename(projectReal)}`,
    `- 文件数：${files.length}`,
    `- 总字节：${totalBytes}`,
    '- 记忆根目录：未打包（已在打包器中排除）',
    '',
    '---',
    '',
    input.reviewMarkdown.trim(),
    '',
  ].join('\n');

  const entries = [
    ...files.map((file) => ({ name: `changed_files/${file.path}`, data: contents.get(file.path)! })),
    { name: 'REVIEW.md', data: Buffer.from(reviewDoc, 'utf8') },
    { name: 'test_results.txt', data: Buffer.from(testDocRaw, 'utf8') },
    { name: 'MANIFEST.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
  ];

  // Only now, with every check passed, does anything touch the output directory.
  // An aborted pack therefore leaves no artifact behind at all.
  mkdirSync(outputDir, { recursive: true });
  const outputReal = realPathOf(outputDir);
  if (isInside(memoryReal, outputReal)) {
    throw new SecurityError('review packages must not be written into the memory root');
  }

  const stamp = stampOf(now);
  const sequence = nextSequence(outputReal, stamp);
  const zipName = `review_package_${stamp}_${String(sequence).padStart(3, '0')}.zip`;
  const zipPath = join(outputReal, zipName);

  writeFileSync(zipPath, createZip(entries, now));

  // Post-write verification against the real archive, not against our intent.
  const zipEntries = listZipEntries(readFileSync(zipPath));
  const expected = entries.map((entry) => entry.name).sort();
  if (
    zipEntries.length !== expected.length ||
    [...zipEntries].sort().join('|') !== expected.join('|')
  ) {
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
