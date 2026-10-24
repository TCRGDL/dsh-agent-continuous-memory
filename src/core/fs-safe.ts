/**
 * Filesystem primitives that treat every path as hostile input.
 *
 * The rule this module enforces: a path is not evidence of where data lives.
 * `agents/agent_a` can be a junction to `agents/agent_b`; `index.json.tmp` can be
 * a symlink to a private file; a sidecar `.manifest.json` can be a link planted
 * before the packer runs. Every one of those is caught here rather than in each
 * caller, so storage, indexing and the review packer share one policy.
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
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { SecurityError, ValidationError } from './errors.ts';
import { isInside } from './access-policy.ts';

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

export function assertNotLink(path: string, label: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) {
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
): string | null {
  let current = rootReal;

  for (const raw of parts) {
    const part = assertSafeComponent(raw);
    current = join(current, part);

    if (!existsSync(current)) {
      if (!create) return null;
      mkdirSync(current);
      continue;
    }

    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new SecurityError(`refusing to use a linked directory: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new SecurityError(`expected a directory at ${current}`);
    }

    const real = realPath(current);
    if (!samePath(real, current)) {
      throw new SecurityError(`${current} resolves to ${real}; refusing an aliased path`);
    }
    if (!isInside(rootReal, real)) {
      throw new SecurityError(`${current} escapes the memory root ${rootReal}`);
    }
  }

  return current;
}

/**
 * Errors that mean "the filesystem could not answer", not "this file is bad".
 * A scan that swallows these produces a *partial* index, and a partial index
 * makes readable memories look deleted.
 */
const FATAL_IO_CODES = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ENOSPC',
  'EROFS',
  'EAGAIN',
  'ETIMEDOUT',
]);

export function isFatalIoError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && FATAL_IO_CODES.has(code);
}

/** Create a file that must not already exist. Follows no links (O_EXCL). */
export function writeExclusive(path: string, data: string | Uint8Array): void {
  const fd = openSync(path, 'wx');
  try {
    writeAll(fd, data);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write every byte, looping until the kernel reports the buffer is drained.
 *
 * `writeSync` returns the number of bytes actually written and is allowed to
 * write less than asked. Treating one call as complete is how a memory card or
 * an index ends up truncated on a full disk or a network share.
 */
export function writeAll(fd: number, data: string | Uint8Array): void {
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw new Error(`write made no progress at offset ${offset} of ${buffer.length}`);
    }
    offset += written;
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

/**
 * Replace `dir/name` without ever writing through a pre-planted file name: the
 * temporary name is random and created with O_EXCL, so a planted `.tmp` link is
 * irrelevant. `rename` replaces the directory entry, not a link target.
 */
export function writeFileAtomic(dir: string, name: string, data: string): void {
  const temp = join(dir, `.${assertSafeComponent(name)}.${randomBytes(6).toString('hex')}.tmp`);
  writeExclusive(temp, data);
  renameSync(temp, join(dir, name));
}

/**
 * Read a file through a handle and prove it is the same regular, singly-linked
 * file that `lstat` described. This closes the "check then open by path" window
 * that a path-only re-verification cannot close.
 */
export function readFileVerified(path: string, label = path): Buffer {  const before = lstatSync(path);
  if (before.isSymbolicLink()) {
    throw new SecurityError(`${label} is a symlink: ${path}`);
  }
  if (!before.isFile()) {
    throw new SecurityError(`${label} is not a regular file: ${path}`);
  }
  if (before.nlink > 1) {
    throw new SecurityError(`${label} has ${before.nlink} hard links: ${path}`);
  }

  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const after = fstatSync(fd);
    if (
      after.ino !== before.ino ||
      after.dev !== before.dev ||
      after.size !== before.size ||
      after.nlink > 1
    ) {
      throw new SecurityError(`${label} changed while it was being opened: ${path}`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
