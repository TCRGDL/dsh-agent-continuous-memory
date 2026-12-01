import { statSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { IntegrityError, SecurityError, ValidationError } from '../core/errors.ts';
import { lstatOrNull, writeFileAtomic } from '../core/fs-safe.ts';
import { checkRepo, loadRepo } from './repo.ts';
import { createRepoArchive, verifyRepoArchive } from './archive.ts';

export interface BackupRepoOptions {
  repoRoot: string;
  outDir: string;
  /** Keep the newest N archives; 0 keeps every archive. */
  keep?: number;
  /** Filename prefix; defaults to the repository directory name. */
  prefix?: string;
  now?: Date;
}

export interface BackupRepoResult {
  file: string;
  bytes: number;
  created_at: string;
  manifest_files: number;
  pruned: string[];
}

function stamp(at: Date): string {
  const iso = at.toISOString();
  return iso.slice(0, 19).replace(/[-:]/g, '') + String(at.getUTCMilliseconds()).padStart(3, '0') + 'Z';
}

function safePrefix(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'memory' : cleaned;
}

function assertOutsideRepo(repoRoot: string, outDir: string): string {
  const out = resolve(outDir);
  const root = resolve(repoRoot);
  const lowerOut = out.toLowerCase();
  const lowerRoot = root.toLowerCase();
  if (lowerOut === lowerRoot || lowerOut.startsWith(lowerRoot + sep.toLowerCase())) {
    throw new SecurityError('backup output directory must be outside the memory repository');
  }
  const parent = lstatOrNull(out);
  if (parent?.isSymbolicLink() === true) throw new SecurityError('backup output directory is a symlink');
  if (parent !== null && !parent.isDirectory()) {
    throw new ValidationError('backup output path is not a directory');
  }
  return out;
}

function backupName(prefix: string, at: Date): string {
  return `${prefix}-${stamp(at)}.zip`;
}

function listOwnedBackups(dir: string, prefix: string): string[] {
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{8}T\\d{9}Z(?:\\.\\d+)?\\.zip$`);
  return readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort((left, right) => right.localeCompare(left));
}

/**
 * Create, verify and optionally prune a repository backup.
 *
 * The new archive is verified before any old archive is removed. A failed
 * backup is deleted and leaves the previous archives untouched.
 */
export function runRepoBackup(options: BackupRepoOptions): BackupRepoResult {
  if (!Number.isInteger(options.keep ?? 0) || (options.keep ?? 0) < 0) {
    throw new ValidationError('backup keep must be a non-negative integer');
  }
  if (basename(options.repoRoot) === '') throw new ValidationError('backup requires a repository path');
  const loaded = loadRepo(options.repoRoot);
  const check = checkRepo(loaded.root);
  if (!check.valid) {
    throw new IntegrityError(`refusing to back up an inconsistent repository: ${check.errors.join('; ')}`);
  }

  const outDir = assertOutsideRepo(loaded.root, options.outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  if (lstatOrNull(outDir)?.isSymbolicLink() === true) {
    throw new SecurityError('backup output directory is a symlink');
  }

  const now = options.now ?? new Date();
  const prefix = safePrefix(options.prefix ?? basename(loaded.root));
  const name = backupName(prefix, now);
  const file = join(outDir, name);
  if (lstatOrNull(file) !== null) throw new ValidationError(`backup already exists: ${file}`);

  let manifest;
  try {
    manifest = createRepoArchive('backup', loaded.root, file, now);
    const report = verifyRepoArchive(file);
    if (!report.valid) throw new IntegrityError(`backup verification failed: ${report.errors.join('; ')}`);
  } catch (error) {
    if (lstatOrNull(file) !== null) rmSync(file, { force: true });
    throw error;
  }

  const keep = options.keep ?? 0;
  const pruned: string[] = [];
  if (keep > 0) {
    const owned = listOwnedBackups(outDir, prefix);
    for (const old of owned.slice(keep)) {
      rmSync(join(outDir, old), { force: true });
      pruned.push(old);
    }
  }

  const bytes = statSync(file).size;
  writeFileAtomic(
    outDir,
    `latest-${prefix}.json`,
    JSON.stringify({
      file: name,
      bytes,
      created_at: now.toISOString(),
      source_agent_id: manifest.source_agent_id,
      files: manifest.files.length,
    }, null, 2) + '\n',
  );

  return {
    file,
    bytes,
    created_at: now.toISOString(),
    manifest_files: manifest.files.length,
    pruned,
  };
}
