import { readFileSync, statSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { IntegrityError, SecurityError, ValidationError } from '../core/errors.ts';
import { lstatOrNull, writeFileAtomic } from '../core/fs-safe.ts';
import { withFileLock } from '../core/file-lock.ts';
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
  /** Run only when the latest successful backup is older than this many hours. */
  ifDueHours?: number;
}

export interface BackupRepoResult {
  file: string;
  bytes: number;
  created_at: string;
  manifest_files: number;
  pruned: string[];
  skipped: boolean;
  reason?: string;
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
interface LatestBackup {
  file: string;
  bytes: number;
  created_at: string;
  files: number;
}

function readLatest(dir: string, prefix: string): LatestBackup | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, `latest-${prefix}.json`), 'utf8')) as Partial<LatestBackup>;
    if (typeof value.file !== 'string' || typeof value.created_at !== 'string') return null;
    if (typeof value.bytes !== 'number' || typeof value.files !== 'number') return null;
    if (lstatOrNull(join(dir, value.file))?.isFile() !== true) return null;
    if (Number.isNaN(Date.parse(value.created_at))) return null;
    return value as LatestBackup;
  } catch {
    return null;
  }
}

function isDue(latest: LatestBackup | null, now: Date, hours: number): boolean {
  if (latest === null) return true;
  if (hours <= 0) return true;
  return now.getTime() - Date.parse(latest.created_at) >= hours * 60 * 60 * 1000;
}

/**
 * Create, verify and optionally prune a repository backup.
 *
 * The new archive is verified before any old archive is removed. A failed
 * backup is deleted and leaves the previous archives untouched. Concurrent
 * runs in one output directory are serialized by a lock file.
 */
export function runRepoBackup(options: BackupRepoOptions): BackupRepoResult {
  if (!Number.isInteger(options.keep ?? 0) || (options.keep ?? 0) < 0) {
    throw new ValidationError('backup keep must be a non-negative integer');
  }
  if (options.ifDueHours !== undefined && (!Number.isInteger(options.ifDueHours) || options.ifDueHours < 0)) {
    throw new ValidationError('ifDueHours must be a non-negative integer');
  }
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

  return withFileLock(join(outDir, '.backup'), () => {
    const now = options.now ?? new Date();
    const prefix = safePrefix(options.prefix ?? basename(loaded.root));
    const latest = readLatest(outDir, prefix);
    if (options.ifDueHours !== undefined && !isDue(latest, now, options.ifDueHours)) {
      return {
        file: join(outDir, latest!.file),
        bytes: latest!.bytes,
        created_at: latest!.created_at,
        manifest_files: latest!.files,
        pruned: [],
        skipped: true,
        reason: `last backup is newer than ${options.ifDueHours} hours`,
      };
    }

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
      skipped: false,
    };
  });
}
