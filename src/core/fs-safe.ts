/**
 * Filesystem primitives that treat every path as hostile input.
 *
 * The rule this module enforces: a path is not evidence of where data lives.
 * `agents/agent_a` can be a junction to `agents/agent_b`; `index.json.tmp` can be
 * a symlink to a private file; a sidecar `.manifest.json` can be a link planted
 * before the packer runs. Every one of those is caught here rather than in each
 * caller, so storage, indexing and the review packer share one policy.
 *
 * Two other guarantees live here as well:
 *   - new directories/files get restrictive modes on POSIX (0700 / 0600);
 *     Windows inherits the parent directory ACL instead, which is documented
 *     in README rather than emulated;
 *   - a failed write removes only the file this call created, verified by
 *     device+inode, so a file that was swapped underneath is never deleted.
 */

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { nodeFsOps } from './fsops.ts';
import type { FsOps, FsOpsV1b } from './fsops.ts';
import { join, resolve } from 'node:path';
import type { BigIntStats } from 'node:fs';
import { SecurityError, UntrustedFileError, ValidationError } from './errors.ts';
import { isInside } from './access-policy.ts';

/** Only the owner may enter a memory directory (POSIX; Windows ignores it). */
export const DIR_MODE = 0o700;
/** Only the owner may read a memory, policy or index file (POSIX). */
export const FILE_MODE = 0o600;

export function realPath(path: string): string {
  return realpathSync.native(path);
}

/** Windows compares paths case-insensitively; POSIX does not. */
export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** A `.`/`..`/separator smuggled into a path component is a bug, not a name. */
export function assertSafeComponent(part: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..') {
    throw new ValidationError(`unsafe path component: ${JSON.stringify(part)}`);
  }
  return part;
}

/**
 * `lstat` that distinguishes "this path does not exist" (ENOENT → null) from
 * "the filesystem could not answer" (EACCES, EIO, ENOTDIR ... → throw).
 *
 * `existsSync` collapses both cases into `false`, which turns an unreadable
 * transaction journal into "no pending transactions" — the exact failure this
 * module exists to prevent.
 */
export function lstatOrNull(path: string, ops: FsOps = nodeFsOps): BigIntStats | null {
  try {
    return ops.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function assertNotLink(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat === null) return;
  if (stat.isSymbolicLink()) {
    throw new SecurityError(`${label} is a symlink or junction: ${path}`);
  }
}

/**
 * Resolve `root/<parts...>` one component at a time, creating missing ones only
 * when `create` is true. Any existing component that is a link, is not a
 * directory, resolves elsewhere, or escapes the root is fatal.
 *
 * Returns `null` when a component is missing and `create` is false.
 */
export function ensureSafeSubdir(
  rootReal: string,
  parts: readonly string[],
  create: boolean,
  ops: FsOpsV1b = nodeFsOps,
): string | null {
  let current = rootReal;

  for (const raw of parts) {
    const part = assertSafeComponent(raw);
    current = join(current, part);

    const existing = lstatOrNull(current, ops);
    if (existing === null) {
      if (!create) return null;
      ops.mkdir(current, DIR_MODE);
      const created = ops.lstat(current);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new SecurityError(`expected a directory after creating ${current}`);
      }
      const createdReal = ops.realpath(current);
      if (!samePath(createdReal, current) || !isInside(rootReal, createdReal)) {
        throw new SecurityError(`${current} resolves to ${createdReal}; refusing an aliased path`);
      }
      continue;
    }

    const stat = existing;
    if (stat.isSymbolicLink()) {
      throw new SecurityError(`refusing to use a linked directory: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new SecurityError(`expected a directory at ${current}`);
    }

    const real = ops.realpath(current);
    if (!samePath(real, current)) {
      throw new SecurityError(`${current} resolves to ${real}; refusing an aliased path`);
    }
    if (!isInside(rootReal, real)) {
      throw new SecurityError(`${current} escapes the memory root ${rootReal}`);
    }
  }

  return current;
}

/** Create a directory that must live under `rootReal`, with restrictive mode. */
export function ensureRootDir(root: string): string {
  if (lstatOrNull(root) === null) mkdirSync(root, { recursive: true, mode: DIR_MODE });
  return realPath(root);
}

export interface FileIdentity {
  /** BigInt: Windows file IDs can exceed Number.MAX_SAFE_INTEGER. */
  dev: bigint;
  ino: bigint;
}

/**
 * Device+inode as exact integers, or null when the file does not exist.
 * Access failures propagate: "cannot look" is not "not there".
 */
export function fileIdentity(path: string, ops: FsOps = nodeFsOps): FileIdentity | null {
  let stat: BigIntStats;
  try {
    stat = ops.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return { dev: stat.dev, ino: stat.ino };
}

/** Exact comparison of two identities. */
export function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Delete `path` only if it is still the exact file described by `identity`.
 * Returns true when our file was removed; false when it had been replaced or
 * could not be removed (the caller must then report a partial commit).
 */
export function removeIfSameFile(
  path: string,
  identity: FileIdentity | null,
  ops: FsOps = nodeFsOps,
): boolean {
  if (identity === null) return false;
  const current = fileIdentity(path, ops);
  if (current === null) return false;
  if (current.dev !== identity.dev || current.ino !== identity.ino) return false;
  try {
    ops.unlink(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write every byte, looping until the kernel reports the buffer is drained.
 *
 * `writeSync` returns the number of bytes actually written and is allowed to
 * write less than asked. Treating one call as complete is how a memory card or
 * an index ends up truncated on a full disk or a network share.
 */
export function writeAll(fd: number, data: string | Uint8Array, ops: FsOps = nodeFsOps): void {
  const buffer =
    typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
  let offset = 0;
  while (offset < buffer.length) {
    const written = ops.write(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw new Error(`write made no progress at offset ${offset} of ${buffer.length}`);
    }
    offset += written;
  }
}

/**
 * Create a file that must not already exist (O_EXCL), write all of it, and
 * remove it again if the write fails — but only if it is still our file.
 * Returns the identity of what it created, so a later rollback can prove it is
 * deleting the same file.
 */
export function writeExclusive(
  path: string,
  data: string | Uint8Array,
  ops: FsOps = nodeFsOps,
): FileIdentity | null {
  return writeExclusiveUsing(path, data, (fd, payload) => writeAll(fd, payload, ops), ops);
}

/** Injection seam for failure tests; not part of the public entry point. */
export function writeExclusiveUsing(
  path: string,
  data: string | Uint8Array,
  write: (fd: number, data: string | Uint8Array) => void,
  ops: FsOps = nodeFsOps,
): FileIdentity | null {
  const fd = ops.openExclusive(path, FILE_MODE);
  const identity = (() => {
    try {
      const stat = ops.fstat(fd);
      return { dev: stat.dev, ino: stat.ino };
    } catch {
      return null;
    }
  })();

  try {
    write(fd, data);
    // Make the bytes durable before anyone can rename this file into place.
    ops.fsync(fd);
    return identity;
  } catch (error) {
    removeIfSameFile(path, identity, ops);
    throw error;
  } finally {
    try {
      ops.close(fd);
    } catch {
      // the write result is what matters; a close failure cannot be undone
    }
  }
}

/** `false` means "already exists"; anything else is rethrown. */
export function tryWriteExclusive(path: string, data: string | Uint8Array): boolean {
  try {
    writeExclusive(path, data);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** Blocking sleep, used only for short retry backoff in a synchronous API. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * `rename` that tolerates a transient sharing violation.
 *
 * On Windows an antivirus or the search indexer can hold the freshly written
 * file for a few milliseconds, which surfaces as EPERM/EBUSY/EAGAIN. Those are
 * retryable; every other error is not.
 */
export function renameWithRetry(
  from: string,
  to: string,
  attempts = 6,
  ops: FsOps = nodeFsOps,
): void {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      ops.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EAGAIN') throw error;
      last = error;
      sleepSync(10 * (attempt + 1));
    }
  }
  throw last;
}

/**
 * Replace `dir/name` without ever writing through a pre-planted file name: the
 * temporary name is random and created with O_EXCL, so a planted `.tmp` link is
 * irrelevant. `rename` replaces the directory entry, not a link target.
 * A failed rename removes the temporary file.
 */
export function writeFileAtomic(
  dir: string,
  name: string,
  data: string | Uint8Array,
  ops: FsOps = nodeFsOps,
): void {
  const temp = join(dir, `.${assertSafeComponent(name)}.${randomBytes(6).toString('hex')}.tmp`);
  writeExclusive(temp, data, ops);
  const identity = fileIdentity(temp, ops);
  try {
    renameWithRetry(temp, join(dir, name), 6, ops);
  } catch (error) {
    removeIfSameFile(temp, identity, ops);
    throw error;
  }
}

/**
 * Read a file through a handle and prove it is the same regular, singly-linked
 * file that `lstat` described. This closes the "check then open by path" window
 * that a path-only re-verification cannot close.
 *
 * Stats are requested with `{ bigint: true }` on both calls: device and inode
 * numbers can exceed Number.MAX_SAFE_INTEGER (Windows file IDs do), and a
 * comparison that has already rounded cannot tell two files apart. Size is
 * compared the same way, so a file that grows or shrinks between the two calls
 * is rejected rather than silently read at the wrong length.
 */
export function readFileVerified(path: string, label = path, ops: FsOps = nodeFsOps): Buffer {
  const before = ops.lstat(path);
  if (before.isSymbolicLink()) {
    throw new UntrustedFileError(`${label} is a symlink: ${path}`);
  }
  if (!before.isFile()) {
    throw new UntrustedFileError(`${label} is not a regular file: ${path}`);
  }
  if (before.nlink > 1n) {
    throw new UntrustedFileError(`${label} has ${before.nlink} hard links: ${path}`);
  }

  const fd = ops.openRead(path);
  try {
    const after = ops.fstat(fd);
    if (
      after.ino !== before.ino ||
      after.dev !== before.dev ||
      after.size !== before.size ||
      after.nlink > 1n
    ) {
      throw new UntrustedFileError(`${label} changed while it was being opened: ${path}`);
    }
    return ops.readAll(fd);
  } finally {
    ops.close(fd);
  }
}


/**
 * Sync a directory entry when the platform supports it.
 *
 * Returns the achieved level so callers can record/report it; unsupported is
 * never reported as dir_sync. A failure on a platform that advertised support
 * propagates and must abort the transaction.
 */
export function syncDirectory(
  ops: FsOpsV1b,
  dir: string,
): 'dir_sync' | 'file_fsync_only' {
  if (ops.durability().dirSync === 'unsupported') return 'file_fsync_only';
  ops.fsyncDir(dir);
  return 'dir_sync';
}
