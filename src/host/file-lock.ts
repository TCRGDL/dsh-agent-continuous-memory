import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { LockError, SecurityError } from '../core/errors.ts';
import { fileIdentity, lstatOrNull, removeIfSameFile, writeExclusive } from '../core/fs-safe.ts';
import { mkdirSync } from 'node:fs';

interface LockOwner {
  version: 1;
  pid: number;
  host: string;
  nonce: string;
  acquired_at: string;
}

interface LockOptions {
  attempts?: number;
  delayMs?: number;
  staleMs?: number;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ownerOf(path: string): LockOwner | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>;
    if (
      raw.version !== 1 ||
      typeof raw.pid !== 'number' ||
      typeof raw.host !== 'string' ||
      typeof raw.nonce !== 'string' ||
      typeof raw.acquired_at !== 'string'
    ) {
      return null;
    }
    return raw as LockOwner;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Cross-process lock for host-side binding files.
 *
 * This is not a repository lock: it only serializes the read-modify-write of
 * the preset/session binding JSON. A crashed owner is reclaimed only when its
 * PID is gone and the lock is older than `staleMs`; an unreadable live-looking
 * lock fails closed.
 */
export function withHostFileLock<T>(target: string, fn: () => T, options: LockOptions = {}): T {
  const attempts = options.attempts ?? 200;
  const delayMs = options.delayMs ?? 25;
  const staleMs = options.staleMs ?? 30_000;
  const lockPath = `${target}.lock`;
  const parent = dirname(target);
  const parentStat = lstatOrNull(parent);
  if (parentStat === null) mkdirSync(parent, { recursive: true, mode: 0o700 });
  else if (parentStat.isSymbolicLink()) {
    throw new SecurityError(`refusing a linked binding directory: ${parent}`);
  } else if (!parentStat.isDirectory()) {
    throw new SecurityError(`binding parent is not a directory: ${parent}`);
  }

  const owner: LockOwner = {
    version: 1,
    pid: process.pid,
    host: hostname(),
    nonce: randomBytes(8).toString('hex'),
    acquired_at: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const identity = writeExclusive(lockPath, JSON.stringify(owner) + '\n');
      if (identity === null) {
        throw new LockError('binding lock was created but its identity is unverifiable', [lockPath]);
      }
      try {
        return fn();
      } finally {
        removeIfSameFile(lockPath, identity);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const current = ownerOf(lockPath);
      const currentIdentity = fileIdentity(lockPath);
      if (
        current !== null &&
        current.host === hostname() &&
        current.pid !== process.pid &&
        !pidAlive(current.pid) &&
        Date.now() - Date.parse(current.acquired_at) > staleMs &&
        currentIdentity !== null
      ) {
        removeIfSameFile(lockPath, currentIdentity);
        continue;
      }
      if (attempt < attempts - 1) sleep(delayMs);
    }
  }

  throw new LockError(
    `binding file is locked: ${target}`,
    [`lock file: ${lockPath}`, 'retry after the other process finishes; do not delete a live lock'],
  );
}
