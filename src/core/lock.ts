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
import { nodeFsOps } from './fsops.ts';
import type { FsOps } from './fsops.ts';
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
  /** Filesystem seam; tests inject an fstat failure to exercise fail-closed. */
  fsOps?: FsOps;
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

interface Inspection {
  status: LockStatus;
  /** Identity captured *before* the content was read; used for safe removal. */
  identity: FileIdentity | null;
}

/**
 * Read the lock once, keeping the identity that belongs to the content we saw.
 *
 * The identity is taken first: if the file is replaced between `lstat` and
 * `readFileVerified`, the content may be the new lock's but the identity is the
 * old one, so a later removal by identity cannot delete the new lock.
 */
function inspect(root: string, ops: FsOps = nodeFsOps): Inspection {
  const path = lockPath(root);
  const identity = fileIdentity(path, ops);
  if (identity === null) return { status: { held: false, path }, identity: null };

  let text: string;
  try {
    text = readFileVerified(path, 'lock file', ops).toString('utf8');
  } catch (error) {
    if (error instanceof UntrustedFileError) {
      return { status: { held: true, path, problem: error.message }, identity };
    }
    throw error;
  }

  const info = parseInfo(text);
  if (!info) {
    return {
      status: { held: true, path, problem: 'lock file is empty or not a valid lock record' },
      identity,
    };
  }
  return { status: { held: true, path, info, pidAlive: isAlive(info.pid) }, identity };
}

/** Current lock state, without changing anything. */
export function lockStatus(root?: string, ops: FsOps = nodeFsOps): LockStatus {
  return inspect(resolveMemoryRoot(root), ops).status;
}

export class AgentLock {
  readonly root: string;
  readonly path: string;
  readonly info: LockInfo;
  private readonly identity: FileIdentity | null;
  private readonly ops: FsOps;
  private released = false;

  private constructor(
    root: string,
    path: string,
    info: LockInfo,
    identity: FileIdentity | null,
    ops: FsOps,
  ) {
    this.root = root;
    this.path = path;
    this.info = info;
    this.identity = identity;
    this.ops = ops;
  }

  static acquire(root?: string, options: AcquireOptions = {}): AgentLock {
    const resolved = resolveMemoryRoot(root);
    mkdirSync(resolved, { recursive: true, mode: DIR_MODE });
    const path = lockPath(resolved);
    const attempts = options.attempts ?? 5;
    const delayMs = options.delayMs ?? 20;
    const ops = options.fsOps ?? nodeFsOps;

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
        const identity = writeExclusive(path, text, ops);
        if (identity === null) {
          // The file may exist now, but we cannot prove we own it. Returning a
          // handle whose release() is guaranteed to fail would let a command run
          // under a lock nobody can confirm; fail closed and keep the file.
          throw new LockError(
            'the lock file was created but its identity could not be verified; refusing to continue',
            [
              `lock file: ${path}`,
              'inspect it and remove it manually only after confirming no other writer is active',
            ],
          );
        }
        return new AgentLock(resolved, path, info, identity, ops);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

        const status = lockStatus(resolved, ops);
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
    // The inode may have been reused by a replacement lock. Only remove when
    // the file still carries this handle's nonce; otherwise the new lock stays.
    const current = inspect(this.root, this.ops);
    if (!current.status.held || current.status.info?.nonce !== this.info.nonce) return false;
    return removeIfSameFile(this.path, this.identity, this.ops);
  }

  /**
   * Prove at a call boundary that this handle still is the root lock.
   *
   * A library function that must run "under the lock" cannot trust a boolean or
   * a bare object: the handle could belong to another root, could already be
   * released, or the lock file could have been broken and re-acquired by
   * someone else. All three are rejected here.
   */
  assertHeldFor(root: string): void {
    const resolved = resolveMemoryRoot(root);
    const same =
      process.platform === 'win32'
        ? this.root.toLowerCase() === resolved.toLowerCase()
        : this.root === resolved;
    if (!same) {
      throw new LockError(
        `the provided lock belongs to ${this.root}, not to the requested root ${resolved}`,
      );
    }
    if (this.released) {
      throw new LockError('the provided lock has already been released');
    }
    const before = fileIdentity(this.path, this.ops);
    if (
      before === null ||
      this.identity === null ||
      before.dev !== this.identity.dev ||
      before.ino !== this.identity.ino
    ) {
      throw new LockError(
        'the lock file changed since it was acquired; the caller no longer holds this root',
        [`lock file: ${this.path}`],
      );
    }
    // Linux may reuse the inode immediately after a delete. dev/ino alone is
    // therefore not proof of ownership: the recorded nonce must still match.
    let text: string;
    try {
      text = readFileVerified(this.path, 'lock file', this.ops).toString('utf8');
    } catch (error) {
      throw new LockError(
        `the lock file cannot be re-read: ${error instanceof Error ? error.message : String(error)}`,
        [`lock file: ${this.path}`],
      );
    }
    const info = parseInfo(text);
    if (info === null || info.nonce !== this.info.nonce) {
      throw new LockError(
        'the lock file was replaced by a different holder (nonce mismatch); the caller no longer holds this root',
        [`lock file: ${this.path}`],
      );
    }
    const after = fileIdentity(this.path, this.ops);
    if (
      after === null ||
      after.dev !== before.dev ||
      after.ino !== before.ino
    ) {
      throw new LockError(
        'the lock file changed while it was being verified; the caller no longer holds this root',
        [`lock file: ${this.path}`],
      );
    }
  }
}

/**
 * Explicit, human-driven lock recovery. Requires `force` **and** a reason:
 * an unreasoned break is indistinguishable from a bug that silently deletes
 * someone else's lock.
 *
 * `expectedNonce` is the nonce the operator saw in `lock status`. When given,
 * the break only applies to that exact lock: if the holder changed in between,
 * the current lock is left alone and `LockError` reports the change.
 */
export function breakLock(
  root: string | undefined,
  options: { force?: boolean; reason?: string; expectedNonce?: string },
): LockStatus {
  if (options.force !== true) {
    throw new ValidationError('breaking a lock requires --force');
  }
  const reason = options.reason?.trim() ?? '';
  if (reason === '') {
    throw new ValidationError('breaking a lock requires --reason "<why>"');
  }

  const { status, identity } = inspect(resolveMemoryRoot(root));
  if (!status.held) return status;

  if (options.expectedNonce !== undefined) {
    const current = status.info?.nonce;
    if (current !== options.expectedNonce) {
      throw new LockError(
        'lock changed since it was inspected; the current lock was left untouched',
        [
          `expected nonce: ${options.expectedNonce}`,
          `current nonce:  ${current ?? '(unreadable lock file)'}`,
          're-run "lock status" and decide again; a new holder may have acquired it',
        ],
      );
    }
  }

  if (!removeIfSameFile(status.path, identity)) {
    throw new LockError('lock changed since it was inspected; the current lock was left untouched', [
      `lock file: ${status.path}`,
      're-run "lock status" and decide again; a new holder may have acquired it',
    ]);
  }
  return status;
}
