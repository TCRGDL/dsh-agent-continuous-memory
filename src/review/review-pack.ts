/**
 * Local review-package builder (plan §4).
 *
 * Contract, in the order the checks run:
 *   1. only explicitly selected files are considered (whitelist, never "zip the project");
 *   2. symlinks / junctions / hard links are refused, and real paths are re-checked
 *      immediately before each read, through a file handle;
 *   3. excluded patterns are pruned during traversal and are hard errors when
 *      explicitly selected;
 *   4. file contents, relative paths, REVIEW.md and test_results.txt are all scanned;
 *   5. sizes are bounded;
 *   6. the output path is proven safe *before* any directory is created, and every
 *      output file is created exclusively — a planted `.manifest.json` link must
 *      not be able to redirect a write into the memory root;
 *   7. the ZIP is re-opened and its real entry list is verified; if the sidecar
 *      cannot be written safely, the ZIP is removed rather than left half-done;
 *   8. nothing is uploaded, ever — this module has no network code.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { SecurityError, ValidationError } from '../core/errors.ts';
import { isInside } from '../core/access-policy.ts';
import { resolveMemoryRoot } from '../core/paths.ts';
import {
  fileIdentity,
  readFileVerified,
  removeIfSameFile,
  samePath,
  tryWriteExclusive,
  writeExclusive,
} from '../core/fs-safe.ts';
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
  sensitiveAllowlist?: SensitiveAllowlist;
  now?: Date;
}

/**
 * Per-path permission to ship a flagged file. Not a blanket switch: it names
 * exactly which findings were reviewed by hand and why.
 */
export interface SensitiveAllowlist {
  /** Relative file paths, plus `REVIEW.md` / `test_results.txt` if flagged. */
  paths: string[];
  reason: string;
}

export interface PackFileResult {
  path: string;
  bytes: number;
  sha256: string;
  /**
   * `no_pattern_match` never means "safe": the scanner is a set of regexes.
   * The old `clean` wording implied a guarantee the tool cannot give.
   */
  scan: 'no_pattern_match' | 'flagged';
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
export const MAX_ENTRIES = 2000;
export const MAX_DEPTH = 24;

/** Default deny list. Explicitly not claimed to be sufficient on its own. */
export const EXCLUDE_RULES: readonly ExcludeRule[] = [
  { reason: 'env file', pattern: /(^|\/)\.env(\..*)?$/i },
  { reason: 'key material', pattern: /\.(pem|key|p12|pfx|kdbx|secret)$/i },
  { reason: 'vcs internals', pattern: /(^|\/)\.git(\/|$)/i },
  { reason: 'dependencies', pattern: /(^|\/)node_modules(\/|$)/ },
  { reason: 'memory directory', pattern: /(^|\/)(memories?|inbox|outbox|user_data|conversations)(\/|$)/i },
  { reason: 'memory directory', pattern: /(^|\/)AgentMemory(\/|$)/i },
  { reason: 'quarantine', pattern: /(^|\/)quarantine(\/|$)/i },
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

/**
 * Refuse anything that is a symlink or junction, prove the real target is still
 * where the lexical path claims, and refuse multiply-linked files.
 *
 * The hard-link case matters: `lstat` reports a hard link as a plain regular
 * file, `realpath` returns the same path, and the path is inside the project —
 * yet its content is a file stored outside. `nlink > 1` is the only local tell.
 */
function assertNotLinked(abs: string, label: string): void {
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
  let visited = 0;

  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new ValidationError(`directory nesting exceeds ${MAX_DEPTH} at ${rel}`);
    visited += 1;
    if (visited > MAX_ENTRIES) throw new ValidationError(`more than ${MAX_ENTRIES} entries; narrow --include`);

    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new SecurityError(`entry is a symlink or junction; refusing to follow it: ${abs}`);
    }

    if (stat.isDirectory()) {
      for (const child of readdirSync(abs)) {
        const childRel = normalizeRelative(rel === '' ? child : `${rel}/${child}`);
        // Prune before descending: `--include .` must not walk .git or node_modules.
        if (exclusionReason(childRel) !== null) continue;
        walk(join(abs, child), childRel, depth + 1);
      }
      return;
    }
    if (!stat.isFile()) return;

    assertNotLinked(abs, rel);
    const real = realPathOf(abs);
    assertInside(real, projectReal, 'file');
    if (isInside(memoryReal, real)) {
      throw new SecurityError(`file resolves inside the memory root: ${real}`);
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

    const reason = exclusionReason(rel);
    if (reason) {
      throw new SecurityError(
        `${rel} matches the exclusion rule "${reason}"; excluded names cannot be packed, ` +
          'rename the file or move the content',
      );
    }
    walk(abs, rel, 0);
  }

  if (found.size === 0) throw new ValidationError('no files selected for the review package');
  return [...found.entries()]
    .map(([rel, abs]) => ({ rel, abs }))
    .sort((left, right) => left.rel.localeCompare(right.rel));
}

function packageName(stamp: string, sequence: number): string {
  return `review_package_${stamp}_${String(sequence).padStart(3, '0')}.zip`;
}

function nextSequence(outputDir: string, stamp: string): number {
  const names = existsSync(outputDir) ? readdirSync(outputDir) : [];
  const used = names
    .map((name) => new RegExp(`^review_package_${stamp}_(\\d+)\\.zip$`).exec(name))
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

/** Walk up to the nearest existing ancestor; callers decide what to do with it. */
function nearestExisting(path: string): string {
  let current = resolve(path);
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * Prove the output location is safe *before* creating anything. A `mkdir -p`
 * through a junction into the memory root would otherwise create directories
 * inside the user's memory before the later check has a chance to fail.
 */
function assertSafeOutputPath(outputDir: string, memoryReal: string): void {
  const ancestor = nearestExisting(outputDir);
  const stat = lstatSync(ancestor);
  if (stat.isSymbolicLink()) {
    throw new SecurityError(`output path passes through a link: ${ancestor}`);
  }
  const real = realPathOf(ancestor);
  if (!samePath(real, ancestor)) {
    throw new SecurityError(`output path passes through an alias: ${ancestor} -> ${real}`);
  }
  if (isInside(memoryReal, real)) {
    throw new SecurityError('review packages must not be written into the memory root');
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
  assertSafeOutputPath(outputDir, memoryReal);

  const now = input.now ?? new Date();

  const reviewBytes = Buffer.byteLength(input.reviewMarkdown, 'utf8');
  assertSize(reviewBytes, MAX_REVIEW_BYTES, 'REVIEW.md');
  const testDocRaw = input.testResults?.trim() ? input.testResults.trim() : '（本次未提供测试结果）';
  assertSize(Buffer.byteLength(testDocRaw, 'utf8'), MAX_TEST_RESULTS_BYTES, 'test_results.txt');

  const collected = collectFiles(projectReal, memoryReal, input.include);

  const files: PackFileResult[] = [];
  const contents = new Map<string, Buffer>();
  let totalBytes = 0;

  for (const item of collected) {
    // Re-verify the path, then read through a handle so the bytes provably come
    // from the file that was checked (fstat on the open descriptor).
    assertNotLinked(item.abs, item.rel);
    const real = realPathOf(item.abs);
    assertInside(real, projectReal, item.rel);

    const data = readFileVerified(real, item.rel);
    assertSize(data.length, MAX_FILE_BYTES, item.rel);
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new ValidationError(`package exceeds the ${MAX_TOTAL_BYTES}-byte total limit`);
    }

    // Paths end up in the ZIP and the manifest, so they are scanned too.
    const findings = [...new Set([...scanText(data.toString('utf8')), ...scanText(item.rel)])];
    files.push({
      path: item.rel,
      bytes: data.length,
      sha256: sha256(data),
      scan: findings.length === 0 ? 'no_pattern_match' : 'flagged',
      findings,
    });
    contents.set(item.rel, data);
  }

  const reviewFindings = scanText(input.reviewMarkdown);
  const testFindings = scanText(testDocRaw);

  const flaggedItems: { path: string; findings: string[] }[] = [
    ...files.filter((file) => file.scan === 'flagged').map((file) => ({
      path: file.path,
      findings: file.findings,
    })),
    ...(reviewFindings.length > 0 ? [{ path: 'REVIEW.md', findings: reviewFindings }] : []),
    ...(testFindings.length > 0 ? [{ path: 'test_results.txt', findings: testFindings }] : []),
  ];
  const flagged = flaggedItems.length;

  const allowlist = input.sensitiveAllowlist;
  if (allowlist) {
    if (typeof allowlist.reason !== 'string' || allowlist.reason.trim() === '') {
      throw new ValidationError('sensitiveAllowlist requires a non-empty reason');
    }
    if (!Array.isArray(allowlist.paths) || allowlist.paths.length === 0) {
      throw new ValidationError('sensitiveAllowlist requires at least one path');
    }
  }

  if (flagged > 0) {
    const notAllowed = allowlist
      ? flaggedItems.filter((item) => !allowlist.paths.includes(item.path))
      : flaggedItems;
    if (notAllowed.length > 0) {
      const detail = notAllowed.map((item) => `${item.path} [${item.findings.join(', ')}]`).join('; ');
      throw new SecurityError(
        `secret scan failed for ${notAllowed.length} item(s): ${detail}. ` +
          'Remove the content, or allowlist exactly those paths with a reason after a manual review.',
      );
    }
  }

  const manifest = {
    generated_at: now.toISOString(),
    project: basename(projectReal),
    // No absolute paths: the manifest is sent to a reviewer, and the local
    // machine layout (user name, drive, directory names) is not their business.
    memory_root_excluded: true,
    memory_root_is_outside_project: true,
    ...(allowlist && flagged > 0
      ? {
          sensitive_allowlisted: flaggedItems.map((item) => ({
            path: item.path,
            findings: item.findings,
            reason: allowlist.reason,
          })),
        }
      : {}),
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

  // Create only after every check has passed, and never over an existing file.
  mkdirSync(outputDir, { recursive: true });
  const outputReal = realPathOf(outputDir);
  if (isInside(memoryReal, outputReal)) {
    throw new SecurityError('review packages must not be written into the memory root');
  }

  const stamp = stampOf(now);
  let sequence = nextSequence(outputReal, stamp);
  let zipPath = '';
  const zipBuffer = createZip(entries, now);

  for (let attempt = 0; attempt < 1000 && zipPath === ''; attempt += 1) {
    const candidate = join(outputReal, packageName(stamp, sequence));
    const sidecar = candidate.replace(/\.zip$/, '.manifest.json');
    // A pre-planted sidecar is a collision too: never write next to it.
    if (existsSync(sidecar) || existsSync(candidate)) {
      sequence += 1;
      continue;
    }
    try {
      // Exclusive create + full write; a failed write removes only this file.
      writeExclusive(candidate, zipBuffer);
      zipPath = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      sequence += 1;
    }
  }
  if (zipPath === '') throw new SecurityError('could not allocate a free package name');

  const zipIdentity = fileIdentity(zipPath);

  try {
    // Post-write verification against the real archive, not against our intent.
    const zipEntries = listZipEntries(readFileVerified(zipPath, 'package'));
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
    const written = tryWriteExclusive(
      sidecarPath,
      `${JSON.stringify(
        { ...manifest, zip: basename(zipPath), zip_entries: zipEntries, verified_at: new Date().toISOString() },
        null,
        2,
      )}\n`,
    );
    if (!written) {
      throw new SecurityError(
        `refusing to overwrite an existing manifest: ${sidecarPath}; nothing was kept`,
      );
    }

    return { zipPath, sidecarPath, files, zipEntries, totalBytes };
  } catch (error) {
    // No half-packages: remove the ZIP only if it is still the file we wrote.
    removeIfSameFile(zipPath, zipIdentity);
    throw error;
  }
}
