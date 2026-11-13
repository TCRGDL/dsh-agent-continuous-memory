/**
 * Narrow, verified in-place update for an existing v1 card.
 *
 * This is deliberately *not* a general FsOps layer (that is stage 1b). It is the
 * smallest primitive that lets `archive()` / `unarchive()` change one field
 * without ever truncating the original file:
 *
 *   - write the new card to a unique temporary name in the same directory,
 *     created with O_EXCL and mode 0600;
 *   - read it back and compare the bytes we intended to write;
 *   - re-check the target's BigInt `dev+ino` against the identity captured when
 *     the card was read;
 *   - atomically rename the temporary file over the target, retrying the
 *     transient Windows sharing violation.
 *
 * If anything fails, the original file is left untouched and the temporary file
 * is removed only when it is still the file we created.
 */

import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { UntrustedFileError, ValidationError } from '../core/errors.ts';
import {
  fileIdentity,
  readFileVerified,
  removeIfSameFile,
  renameWithRetry,
  writeExclusive,
  type FileIdentity,
} from '../core/fs-safe.ts';
import { serializeMemory } from './frontmatter.ts';
import type { MemoryRecord, MemoryStatus, StoredMeta } from '../core/memory-types.ts';

export function writeCardStatus(
  record: MemoryRecord,
  nextStatus: MemoryStatus,
  expected: FileIdentity,
): void {
  if (record.meta.schemaVersion === 0) {
    throw new ValidationError(
      `card ${record.meta.id} is a legacy card; legacy cards are read-only and cannot change status`,
    );
  }

  const meta: StoredMeta = { ...record.meta, status: nextStatus };
  const text = serializeMemory(meta, record.body);

  const dir = dirname(record.filePath);
  const temp = join(dir, `.${basename(record.filePath)}.${randomBytes(6).toString('hex')}.tmp`);
  const written = writeExclusive(temp, text);

  try {
    const current = fileIdentity(record.filePath);
    if (
      current === null ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino
    ) {
      throw new UntrustedFileError(
        `${record.meta.id} changed after it was read; refusing to overwrite it`,
      );
    }

    const readBack = readFileVerified(temp, 'temporary card');
    if (readBack.toString('utf8') !== text) {
      throw new UntrustedFileError(
        `${record.meta.id}: temporary card did not read back byte for byte`,
      );
    }

    renameWithRetry(temp, record.filePath);
  } catch (error) {
    removeIfSameFile(temp, written);
    throw error;
  }
}
