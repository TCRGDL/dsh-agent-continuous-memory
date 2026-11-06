/**
 * Bounded reading for `verify` (stage 1a-6.4).
 *
 * `verifyArchive()` can only reject an oversized buffer after it is already in
 * memory, which is too late for a CLI reading a user-supplied path. This helper
 * checks the opened file's own metadata, refuses anything that is not a plain
 * singly-linked file, allocates exactly the reported size, and then confirms the
 * file did not grow while being read.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { IntegrityError, ValidationError } from '../core/errors.ts';
import { ARCHIVE_LIMITS } from './archive.ts';

const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

export function readArchiveBounded(
  path: string,
  maxBytes: number = ARCHIVE_LIMITS.maxArchiveBytes,
): Buffer {
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isSymbolicLink()) {
      throw new IntegrityError(`archive is a symlink: ${path}`);
    }
    if (!stat.isFile()) {
      throw new ValidationError(`archive is not a regular file: ${path}`);
    }
    if (stat.nlink > 1n) {
      throw new IntegrityError(`archive has ${stat.nlink} hard links: ${path}`);
    }
    if (stat.size > BigInt(maxBytes)) {
      throw new ValidationError(
        `archive is ${stat.size} bytes, above the supported limit of ${maxBytes} bytes`,
      );
    }

    const size = Number(stat.size);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) {
        throw new IntegrityError(`archive ended early while reading: ${path}`);
      }
      offset += read;
    }

    // A file that grew between fstat and the last read must not be silently
    // truncated to the size we happened to allocate.
    const extra = Buffer.alloc(1);
    if (readSync(fd, extra, 0, 1, size) > 0) {
      throw new IntegrityError(`archive changed while being read: ${path}`);
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}
