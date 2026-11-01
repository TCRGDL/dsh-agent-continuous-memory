/**
 * Single-writer lock for one memory root (stage 1a-5).
 *
 * The lock is a plain file at `<root>/.lock`, created with O_EXCL. It records
 * who holds it so a human can decide what to do; it is **never** broken
 * automatically — not by age, not by a dead PID, not because the file looks
 * empty. Automatic breaking is how two writers end up in the same store.
 *
 * Scope is the memory root, not the agent: two agents sharing one root must not
 * write concurrently either.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { LockError, UntrustedFileError, ValidationError } from './errors.ts';
import { fileIdentity, readFileVerified, removeIfSameFile, writeExclusive } from './fs-safe.ts';
import type { FileIdentity } from './fs-safe.ts';
import { DIR_MODE } from './fs-safe.ts';
import { resolveMemoryRoot } from './paths.ts';

export const LOCK_FILE = '.lock';

export interface LockInfo {
  version: 1;
  pid: number;
  host: string;
  /** Random, so a reused PID cannot impersonate the holder. */
  nonce: string;
  acquiredAt: string;
  command?: string;
}

export interface LockStatus {
  held: boolean;
  path: string;
  info?: LockInfo;
  /** True/unknown conservative: an unreadable PID is not treated as dead. */
  pidAlive?: boolean;
  /** Set when the file exists but its content cannot be trusted. */
  problem?: string;
}

export interface AcquireOptions {
  command?: string;
  /** How many times to re-check a lock file that is empty or unreadable. */
  attempts?: number;
  delayMs?: number;
}

function lockPath(root: string): string {
  return join(root, LOCK_FILE);
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseInfo(text: string): LockInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Partial<LockInfo>;
  if (
    candidate.version !== 1 ||
    typeof candidate.pid !== 'number' ||
    typeof candidate.host !== 'string' ||
    typeof candidate.nonce !== 'string' ||
    typeof candidate.acquiredAt !== 'string'
  ) {
    return null;
  }
  return candidate as LockInfo;
}

/** Current lock state, without changing anything. */
export function lockStatus(root?: string): LockStatus {
  const resolved = resolveMemoryRoot(root);
  const path = lockPath(resolved);
  const identity = fileIdentity(path);
  if (identity === null) return { held: false, path };

  let text: string;
  try {
    text = readFileVerified(path, 'lock file').toString('utf8');
  } catch (error) {
    if (error instanceof UntrustedFileError) return { held: true, path, problem: error.message };
    throw error;
  }

  const info = parseInfo(text);
  if (!info) {
    return { held: true, path, problem: 'lock file is empty or not a valid lock record' };
  }
  return { held: true, path, info, pidAlive: isAlive(info.pid) };
}

export class AgentLock {
  readonly root: string;
  readonly path: string;
  readonly info: LockInfo;
  private readonly identity: FileIdentity | null;
  private released = false;

  private constructor(root: string, path: string, info: LockInfo, identity: FileIdentity | null) {
    this.root = root;
    this.path = path;
    this.info = info;
    this.identity = identity;
  }

  static acquire(root?: string, options: AcquireOptions = {}): AgentLock {
    const resolved = resolveMemoryRoot(root);
    mkdirSync(resolved, { recursive: true, mode: DIR_MODE });
    const path = lockPath(resolved);
    const attempts = options.attempts ?? 5;
    const delayMs = options.delayMs ?? 20;

    const info: LockInfo = {
      version: 1,
      pid: process.pid,
      host: hostname(),
      nonce: randomBytes(8).toString('hex'),
      acquiredAt: new Date().toISOString(),
      ...(options.command === undefined ? {} : { command: options.command }),
    };
    const text = `${JSON.stringify(info)}\n`;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const identity = writeExclusive(path, text);
        return new AgentLock(resolved, path, info, identity);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

        const status = lockStatus(resolved);
        if (status.info) {
          throw new LockError(
            `memory root is locked by pid ${status.info.pid} on ${status.info.host} ` +
              `since ${status.info.acquiredAt}` +
              (status.info.command ? ` (command: ${status.info.command})` : ''),
            [
              `lock file: ${path}`,
              'if that process is gone, break the lock explicitly: lock break --force --reason "<why>"',
            ],
          );
        }

        // Empty or unreadable: never delete it. Retry briefly, then fail closed.
        if (attempt < attempts - 1) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        }
      }
    }

    throw new LockError(
      'the lock file exists but is empty or unreadable; refusing to delete it automatically',
      [`lock file: ${path}`, 'inspect it, then use: lock break --force --reason "<why>"'],
    );
  }

  /** Remove the lock only if it is still the exact file we created. */
  release(): boolean {
    if (this.released) return false;
    this.released = true;
    return removeIfSameFile(this.path, this.identity);
  }
}

/**
 * Explicit, human-driven lock recovery. Requires `force` **and** a reason:
 * an unreasoned break is indistinguishable from a bug that silently deletes
 * someone else's lock.
 */
export function breakLock(
  root: string | undefined,
  options: { force?: boolean; reason?: string },
): LockStatus {
  if (options.force !== true) {
    throw new ValidationError('breaking a lock requires --force');
  }
  const reason = options.reason?.trim() ?? '';
  if (reason === '') {
    throw new ValidationError('breaking a lock requires --reason "<why>"');
  }

  const status = lockStatus(root);
  if (!status.held) return status;
  removeIfSameFile(status.path, fileIdentity(status.path));
  return status;
}
